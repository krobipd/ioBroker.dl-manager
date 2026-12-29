// Core decision D-13 (accepted 2026-11-19 18:54): every decision of the dl-manager holds for every download program
// the adapter drives, today and in future, with the same result for the user. Where a program behaves differently, the
// adapter adapts only its handling of this program until the result is the same; what cannot be reached there that way,
// it does not offer at this program. A decision, exception or question of its own for a single program does not exist;
// what the user is to choose himself becomes a setting in the admin that offers every program the same choice.
// krobi 2026-11-19 17:38: "you are showing me this now? I am confused, the same decisions hold for every downloader,
// why should I make a decision of its own for one downloader only? what is the general decision for all downloaders" ·
// 2026-10-22 22:24, on K8 (a new link in a paused program): "k8 is a specific answer, … if at all, such a decision is
// better placed in the admin, where the user can set this behaviour".
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Capability, ProgramEntry } from "../lib/core/model";
import type { ProgramStore } from "../lib/core/store";
import { CATALOG, programInfo } from "../lib/programs/catalog";
import { findProgram } from "../lib/programs/registry";
import * as mainModule from "../main";

/**
 * A precondition of this guard — it throws when the guard cannot run, it asserts nothing of the rule.
 *
 * @param ok what has to hold for the guard to run
 * @param what what is missing otherwise
 */
function need(ok: unknown, what: string): asserts ok {
  if (!ok) {
    throw new Error(`the guard cannot run: ${what}`);
  }
}

/** The instance's data folder. */
const folder = vi.hoisted(() => ({ at: "" }));
afterAll(() => rmSync(folder.at, { recursive: true, force: true }));
// The adapter base without js-controller is the fleet's FakeAdapter; a text is not what this guard checks.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("../lib/adapter-fake.js");
  return {
    Adapter: class extends FakeAdapter {},
    getAbsoluteInstanceDataDir: () => folder.at,
    I18n: {
      init: () => Promise.resolve(),
      getTranslatedObject: (key: string) => ({ en: key }),
      translate: (key: string) => key,
    },
  };
});

/** The stand-in clients below, filled in once their classes exist — a mock stands above every class of the file. */
const clients = vi.hoisted(() => new Map<string, new (...args: unknown[]) => object>());
const standIn = vi.hoisted(() => (name: string): new (...args: unknown[]) => object => {
  return class {
    constructor(...args: unknown[]) {
      return new (clients.get(name)!)(...args);
    }
  };
});
/** The module as it is, with the stand-in in place of its client. */
const mocked = vi.hoisted(
  () =>
    (name: string, client = name) =>
    async (original: () => Promise<unknown>): Promise<object> => ({
      ...((await original()) as object),
      [name]: standIn(client),
    }),
);
vi.mock("../lib/programs/jdownloader/client", mocked("JdLocalTransport", "JdTransport"));
vi.mock("../lib/programs/jdownloader/cloud", mocked("JdCloudTransport", "JdTransport"));
vi.mock("../lib/programs/qbittorrent/client", mocked("QbClient"));
vi.mock("../lib/programs/transmission/client", mocked("TrClient"));
vi.mock("../lib/programs/deluge/client", mocked("DlClient"));
vi.mock("../lib/programs/sabnzbd/client", mocked("SabClient"));
vi.mock("../lib/programs/nzbget/client", mocked("NzbClient"));
vi.mock("../lib/programs/aria2/client", async original => ({
  ...(await original<object>()),
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
  AriaClient: standIn("AriaClient"),
}));
vi.mock("../lib/programs/pyload/client", mocked("PyClient"));
vi.mock("../lib/programs/rqbit/client", mocked("RqClient"));
vi.mock("../lib/programs/rtorrent/client", mocked("RtClient"));
vi.mock("../lib/programs/tribler/client", mocked("TblClient"));
vi.mock("../lib/programs/utorrent/client", mocked("UtClient"));
vi.mock("../lib/programs/hadouken/client", mocked("HkClient"));
vi.mock("../lib/programs/downloadstation/client", mocked("DsClient"));
vi.mock("../lib/programs/nzbvortex/client", mocked("NvClient"));
vi.mock("../lib/programs/freebox/client", mocked("FbxClient"));

/** What this guard uses of the running adapter: its tree in memory, its settings, events and timers, its program store. */
interface Instance {
  namespace: string;
  objects: Map<string, ioBroker.Object>;
  states: Map<string, { val: ioBroker.StateValue }>;
  config: Settings;
  programs: ProgramStore;
  emit(event: string, ...args: unknown[]): Promise<void>;
  runTimers(): number;
}
/** The settings of the instance, by their key. */
type Settings = Record<string, unknown>;
const { DownloadManagerAdapter } = mainModule as unknown as {
  DownloadManagerAdapter: new (options: object, find: (type: string) => ProgramEntry | undefined) => Instance;
};
const read = (file: string): unknown => JSON.parse(readFileSync(join(process.cwd(), file), "utf8"));
/** The settings of a new instance. */
const { native } = read("io-package.json") as { native: Settings };

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

/** @param of an instance whose programs are asked once more */
async function pollAgain(of: Instance): Promise<void> {
  of.runTimers();
  await settle();
}

// The programs, for their speed limits (`d13-use.test.ts` operates them otherwise): each class answers as its program's
// client does, without a download, and keeps the limits the way its program does.

const answer = <T>(v: T): Promise<T> => Promise.resolve(v);

/**
 * What holds in a program, as far as it has it: the limits in bytes per second, null = none, whether its second set of
 * limits is on, and that set.
 */
interface Holds {
  down?: number | null;
  up?: number | null;
  alt?: boolean;
  altDown?: number;
  altUp?: number;
}
type Way = "down" | "up";

/** The stand-in the adapter talks to. */
let running: { holds(): Holds } | undefined;

/** The second set of limits a program starts with, in bytes per second. */
const SECOND = 5_000_000;

/** What every stand-in has beside its program's answers. */
class Client {
  /** The limits in the program's own unit, as the adapter set them. */
  protected readonly own: Record<Way, number> = { down: this.none, up: this.none };
  protected alt = false;
  /** What the program can limit. */
  protected readonly ways: readonly Way[] = ["down", "up"];

  constructor() {
    running = this;
  }

  /** The program's word for no limit. */
  protected get none(): number {
    return 0;
  }

  /** Bytes in the unit of its limits. */
  protected get unit(): number {
    return 1;
  }

  /** @returns what holds in the program */
  holds(): Holds {
    const of = (way: Way): number | null => (this.own[way] === this.none ? null : this.own[way] * this.unit);
    return Object.fromEntries(this.ways.map(way => [way, of(way)]));
  }

  reset(): void {}
  close(): void {}
}
/** JDownloader, over either transport. */
class JdTransport extends Client {
  private on = false;

  override holds(): Holds {
    return { down: this.on ? this.own.down : null };
  }

  call(path: string, params: unknown[] = []): Promise<unknown> {
    switch (path) {
      case "/jd/version":
        return answer(50000);
      case "/toolbar/getStatus":
        return answer({ state: "RUNNING", speed: 0, limit: this.on, limitspeed: this.own.down });
      case "/downloadcontroller/getCurrentState":
        return answer("RUNNING");
      case "/downloadsV2/queryLinks":
      case "/downloadsV2/queryPackages":
        return answer([]);
      case "/config/set":
        // a second transport carries only its events
        running = this;
        if (params[2] === "DownloadSpeedLimit") {
          this.own.down = params[3] as number;
        } else if (params[2] === "DownloadSpeedLimitEnabled") {
          this.on = params[3] === true;
        }
    }
    // its event channel stays silent
    return path.startsWith("/events/") ? new Promise(() => undefined) : answer(true);
  }
}

/** qBittorrent: bytes per second. */
class QbClient extends Client {
  needsLogin = false;
  private readonly second = { alt_dl_limit: SECOND, alt_up_limit: SECOND };

  override holds(): Holds {
    return { ...super.holds(), alt: this.alt, altDown: this.second.alt_dl_limit, altUp: this.second.alt_up_limit };
  }

  get(path: string): Promise<{ text: string; json: () => unknown }> {
    const limits = { dl_rate_limit: this.own.down, up_rate_limit: this.own.up, use_alt_speed_limits: this.alt };
    const all = { full_update: true, rid: 1, torrents: {}, server_state: { session_state: false, ...limits } };
    return answer({ text: path === "app/version" ? "v5.3.1" : "", json: () => all });
  }

  post(method: string, params: Record<string, string> = {}): Promise<string> {
    if (method === "transfer/setDownloadLimit" || method === "transfer/setUploadLimit") {
      this.own[method === "transfer/setDownloadLimit" ? "down" : "up"] = Number(params.limit);
    } else if (method === "transfer/setSpeedLimitsMode") {
      this.alt = params.mode === "1";
    } else if (method === "app/setPreferences") {
      Object.assign(this.second, JSON.parse(params.json));
    }
    return answer("");
  }
}

/** Transmission, whose kB is 1000 bytes, and Vuze, whose is 1024 and which does not say so. */
class TrClient extends Client {
  private readonly on = { down: false, up: false };
  private readonly second = { alt_speed_down: SECOND / 1000, alt_speed_up: SECOND / 1000 };
  private readonly vuze: boolean;

  constructor(cfg: unknown) {
    super();
    this.vuze = (cfg as { type: string }).type === "vuze";
  }

  override holds(): Holds {
    const of = (way: Way): number | null => (this.on[way] ? this.own[way] * (this.vuze ? 1024 : 1000) : null);
    const { alt_speed_down, alt_speed_up } = this.second;
    const second = { alt: this.alt, altDown: alt_speed_down * 1000, altUp: alt_speed_up * 1000 };
    return { down: of("down"), up: of("up"), ...(this.vuze ? {} : second) };
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (method === "session_set") {
      for (const way of ["down", "up"] as const) {
        this.own[way] = (params[`speed_limit_${way}`] as number | undefined) ?? this.own[way];
        this.on[way] = (params[`speed_limit_${way}_enabled`] as boolean | undefined) ?? this.on[way];
      }
      this.alt = (params.alt_speed_enabled as boolean | undefined) ?? this.alt;
      this.second.alt_speed_down = (params.alt_speed_down as number | undefined) ?? this.second.alt_speed_down;
      this.second.alt_speed_up = (params.alt_speed_up as number | undefined) ?? this.second.alt_speed_up;
    }
    if (method !== "session_get") {
      return answer(method === "torrent_get" ? { torrents: [] } : {});
    }
    return answer({
      ...(this.vuze ? { az_version: "5.7.6.0" } : { units: { speed_bytes: 1000 } }),
      ...{ version: "4.1.5 (abc)", download_dir: "", alt_speed_enabled: this.alt },
      ...{ speed_limit_down: this.own.down, speed_limit_down_enabled: this.on.down },
      ...{ speed_limit_up: this.own.up, speed_limit_up_enabled: this.on.up },
    });
  }
}

/** Deluge: KiB per second, -1 = none — with 0 nothing is loaded any more. */
class DlClient extends Client {
  readonly version = "2.2.0";
  protected override get none(): number {
    return -1;
  }
  protected override get unit(): number {
    return 1024;
  }

  call(method: string, params: unknown[] = []): Promise<unknown> {
    switch (method) {
      case "web.update_ui":
        return answer({ connected: true, stats: {}, torrents: {} });
      case "core.get_config_values":
        return answer({ max_download_speed: this.own.down, max_upload_speed: this.own.up });
      case "core.is_session_paused":
        return answer(false);
      case "core.set_config": {
        const set = params[0] as { max_download_speed?: number; max_upload_speed?: number };
        this.own.down = set.max_download_speed ?? this.own.down;
        this.own.up = set.max_upload_speed ?? this.own.up;
      }
    }
    return answer(null);
  }
}

/** SABnzbd: a number with its unit; a bare one is a percentage of the line — here 100 MB per second. */
class SabClient extends Client {
  protected override readonly ways = ["down"] as const;
  readonly apiKey = "key";

  call({ mode, name, value }: Record<string, string>): Promise<Record<string, unknown>> {
    if (mode === "config" && name === "speedlimit") {
      const units: Readonly<Record<string, number>> = { K: 1024, M: 1024 ** 2 };
      this.own.down = parseFloat(value) * (units[value.slice(-1)] ?? 1_000_000);
    }
    if (mode === "history") {
      return answer({ history: { slots: [], last_history_update: 1 } });
    }
    return answer({ queue: { version: "5.2.0", paused: false, slots: [], speedlimit_abs: String(this.own.down) } });
  }
}

/** NZBGet: set in KiB, told in bytes per second. */
class NzbClient extends Client {
  protected override readonly ways = ["down"] as const;
  protected override get unit(): number {
    return 1024;
  }

  call(method: string, params: unknown[] = []): Promise<unknown> {
    switch (method) {
      case "version":
        return answer("26.3");
      case "status":
        return answer({ DownloadPaused: false, DownloadRate: 0, DownloadLimit: this.own.down * 1024 });
      case "listgroups":
      case "history":
        return answer([]);
      case "rate":
        this.own.down = params[0] as number;
    }
    return answer(true);
  }
}

/** pyLoad: KiB per second, and a switch beside it. */
class PyClient extends Client {
  private readonly config: Record<string, unknown> = { max_speed: -1, limit_speed: false };

  override holds(): Holds {
    return { down: this.config.limit_speed ? (this.config.max_speed as number) * 1024 : null };
  }

  get(fn: string, params: { option?: string } = {}): Promise<unknown> {
    switch (fn) {
      case "get_server_version":
        return answer("0.5.0b3.dev102");
      case "status_server":
        return answer({ pause: false, speed: 0 });
      case "get_queue_data":
      case "status_downloads":
        return answer([]);
      case "get_config_value":
        return answer(this.config[params.option ?? ""]);
    }
    return answer(1);
  }

  post(fn: string, params: { option?: string; value?: unknown } = {}): Promise<unknown> {
    if (fn === "set_config_value") {
      this.config[params.option ?? ""] = params.value;
    }
    return answer(null);
  }
}

/** aria2: bytes per second, as text. */
class AriaClient extends Client {
  multicall(): Promise<unknown[]> {
    const [down, up] = [String(this.own.down), String(this.own.up)];
    const options = { "max-overall-download-limit": down, "max-overall-upload-limit": up };
    return answer([{ version: "1.37.0" }, [], [], [], {}, options]);
  }

  call(method: string, params: Record<string, string>[]): Promise<unknown> {
    if (method === "aria2.changeGlobalOption") {
      this.own.down = Number(params[0]["max-overall-download-limit"] ?? this.own.down);
      this.own.up = Number(params[0]["max-overall-upload-limit"] ?? this.own.up);
    }
    return answer(method === "aria2.getSessionInfo" ? { sessionId: "one run" } : "OK");
  }
}

/** rqbit: bytes per second, null = none, both at once. */
class RqClient extends Client {
  private limits = { download_bps: null as number | null, upload_bps: null as number | null };

  override holds(): Holds {
    return { down: this.limits.download_bps, up: this.limits.upload_bps };
  }

  get(path: string): Promise<unknown> {
    return answer(
      path === "/"
        ? { version: "9.1.0" }
        : path === "/stats"
          ? { download_speed: { mbps: 0 }, upload_speed: { mbps: 0 } }
          : { torrents: [] },
    );
  }

  getIfServed(): Promise<unknown> {
    return answer(this.limits);
  }

  post(_path: string, { json }: { json: RqClient["limits"] }): Promise<unknown> {
    this.limits = json;
    return answer({});
  }
}

/** rTorrent: bytes per second. */
class RtClient extends Client {
  call(method: string, _target: string, value = 0): Promise<unknown> {
    const way = /^throttle\.global_(down|up)\.max_rate\.set$/.exec(method)?.[1] as Way | undefined;
    if (way) {
      this.own[way] = value;
    }
    return answer(method === "system.client_version" ? "0.16.31" : 0);
  }

  multicall(): Promise<unknown[]> {
    return answer([0, 0, this.own.down, this.own.up, []]);
  }
}

/** Tribler: bytes per second. */
class TblClient extends Client {
  send(
    method: string,
    path: string,
    json?: { libtorrent: { max_download_rate: number; max_upload_rate: number } },
  ): Promise<unknown> {
    if (path === "/api/versioning/versions/current") {
      return answer({ version: "8.4.3" });
    }
    if (method === "POST" && json) {
      this.own.down = json.libtorrent.max_download_rate;
      this.own.up = json.libtorrent.max_upload_rate;
    }
    const libtorrent = { max_download_rate: this.own.down, max_upload_rate: this.own.up };
    return answer(path === "/api/settings" ? { settings: { libtorrent } } : { downloads: [] });
  }
}

/** The settings µTorrent and Hadouken name alike. */
const WAYS: Readonly<Record<string, Way>> = { max_dl_rate: "down", max_ul_rate: "up" };

/** µTorrent: KiB per second. */
class UtClient extends Client {
  protected override get unit(): number {
    return 1024;
  }

  tryCall(): Promise<Record<string, unknown>> {
    return answer({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
  }

  call(query: string): Promise<Record<string, unknown>> {
    const [, name, value] = /^action=setsetting&s=(\w+)&v=(.*)$/.exec(query) ?? [];
    if (name in WAYS) {
      this.own[WAYS[name]] = Number(value);
    }
    const settings = Object.entries(WAYS).map(([s, way]) => [s, 0, String(this.own[way])]);
    return answer(query === "list=1" ? { build: 46348, torrents: [] } : { settings });
  }
}

/** Hadouken: libtorrent's bytes per second. */
class HkClient extends Client {
  call(method: string, params: unknown[] = []): Promise<unknown> {
    switch (method) {
      case "core.getSystemInfo":
        return answer({ versions: { hadouken: "5.2.0" } });
      case "webui.getSettings":
        return answer({ settings: Object.entries(WAYS).map(([s, way]) => [s, 0, String(this.own[way])]) });
      case "webui.setSettings":
        for (const [name, value] of Object.entries(params[0] as Record<string, number>)) {
          this.own[WAYS[name]] = value;
        }
    }
    return answer({ torrents: [] });
  }
}

/** Download Station: KiB per second, one upload limit for BitTorrent. */
class DsClient extends Client {
  protected override readonly ways = ["up"] as const;
  protected override get unit(): number {
    return 1024;
  }

  call(api: string, method: string, params: Record<string, string> = {}): Promise<unknown> {
    if (api !== "SYNO.DownloadStation.Info") {
      return answer({ tasks: [] });
    }
    if (method === "setserverconfig") {
      this.own.up = Number(params.bt_max_upload);
    }
    const info = { version_string: "4.1.2-5012", is_manager: true };
    return answer(method === "getinfo" ? info : { bt_max_upload: this.own.up });
  }
}

/** NZBVortex: KiB per second, and a switch beside it. */
class NvClient extends Client {
  protected override readonly ways = ["down"] as const;
  protected override get unit(): number {
    return 1024;
  }

  get(resource: string, params: { speed?: string } = {}): Promise<Record<string, unknown>> {
    if (resource === "app/appversion") {
      return answer({ appversion: "3.5.0" });
    }
    if (resource.startsWith("speedlimit/")) {
      this.own.down = resource.endsWith("enable") ? Number(params.speed) : 0;
    }
    return answer({ nzbs: [], speedlimit_enabled: this.own.down > 0, speedlimit: this.own.down });
  }
}

/** The Freebox: bytes per second. */
class FbxClient extends Client {
  apiVersion(): Promise<Record<string, unknown>> {
    return answer({ api_version: "16.0" });
  }

  call(
    method: string,
    resource: string,
    body?: { json?: { throttling: { normal: { rx_rate: number; tx_rate: number } } } },
  ): Promise<unknown> {
    if (method === "PUT" && body?.json) {
      const { rx_rate, tx_rate } = body.json.throttling.normal;
      Object.assign(this.own, { down: rx_rate, up: tx_rate });
    }
    const normal = { rx_rate: this.own.down, tx_rate: this.own.up };
    return answer(resource === "downloads/config/" ? { throttling: { normal } } : []);
  }
}

for (const [name, client] of Object.entries({
  ...{ JdTransport, QbClient, TrClient, DlClient, SabClient, NzbClient, AriaClient, PyClient, RqClient },
  ...{ RtClient, TblClient, UtClient, HkClient, DsClient, NvClient, FbxClient },
})) {
  clients.set(name, client);
}

/** A program of tomorrow: no catalog, no registry and no core file knows it, only the lookup handed to the adapter. */
class Tomorrow extends Client {
  override holds(): Holds {
    return { ...super.holds(), alt: this.alt };
  }

  readonly driver = {
    type: "tomorrow",
    capabilities: new Set<Capability>(["speedLimit", "uploadLimit", "altSpeed"]),
    extras: [],
    poll: () => {
      const limits = { speedLimitBps: this.own.down, uploadLimitBps: this.own.up, altSpeed: this.alt };
      const status = { version: "1", paused: false, downloadBps: 0, ...limits };
      return answer({ status, items: [], complete: true });
    },
    command: (cmd: Parameters<ReturnType<ProgramEntry["create"]>["command"]>[0]) => {
      if (cmd.kind === "setAltSpeed") {
        this.alt = cmd.on;
      } else if (cmd.kind === "setSpeedLimit" || cmd.kind === "setUploadLimit") {
        this.own[cmd.kind === "setSpeedLimit" ? "down" : "up"] = cmd.bps;
      }
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  };
}
const INVENTED: ProgramEntry = { type: "tomorrow", needs: [], create: () => new Tomorrow().driver };

/** Every program of the catalog and the one of tomorrow. */
const TYPES: readonly string[] = [...CATALOG.map(p => p.type), INVENTED.type];

/** One program under the adapter's manager. */
interface Program {
  /** The adapter it runs in. */
  a: Instance;
  /** The program's device. */
  device: string;
}

/**
 * Starts the adapter with one program, its own driver behind it.
 *
 * @param type the program
 * @param settings the instance's settings that are not a new instance's
 * @returns the program
 */
async function open(type: string, settings: Settings = {}): Promise<Program> {
  const a = new DownloadManagerAdapter({}, t => {
    const entry = t === INVENTED.type ? INVENTED : findProgram(t);
    // how a program is signed in to is not what this guard checks
    return entry && { ...entry, needs: [] };
  });
  folder.at ||= mkdtempSync(join(tmpdir(), "dl-manager-d13-"));
  a.config = { ...structuredClone(native), ...settings };
  running = undefined;
  const row = { id: `${type}-nas`, type, name: type, host: "nas", port: 1000 };
  await a.programs.write([{ ...row, idScheme: 3 }]);
  await a.emit("ready");
  await settle();
  // the first query may come only after the first interval
  await pollAgain(a);
  if (Object.keys(settings).length === 0) {
    need(running, `${type} was not started`);
    need(a.states.get(`${a.namespace}.${row.id}.online`)?.val === true, `${type} does not answer`);
  }
  return { a, device: `${a.namespace}.${row.id}` };
}

/**
 * The user writes a datapoint; the program is asked once more after it, as the next poll does.
 *
 * @param p a program
 * @param id the datapoint
 * @param value the value
 */
async function write(p: Program, id: string, value: ioBroker.StateValue): Promise<void> {
  await p.a.emit("stateChange", id, { val: value, ack: false });
  await settle();
  await pollAgain(p.a);
}

/** Holds what one program shows against the first one that offers the same — never against a value of this guard. */
class Same {
  private readonly first = new Map<string, { name: string; value: unknown }>();
  private compared = 0;

  /**
   * @param name the program
   * @param what what is compared
   * @param value what this program shows there
   */
  check(name: string, what: string, value: unknown): void {
    const known = this.first.get(what);
    if (known) {
      this.compared++;
      expect(value, `${name}: ${what}, as at ${known.name}`).toEqual(known.value);
    } else {
      this.first.set(what, { name, value });
    }
  }

  /** One program alone would be compared with nothing. */
  end(): void {
    need(this.compared > 0, "no two programs were compared");
  }
}

/** A field of the settings page. */
interface Item {
  type: string;
  items?: Record<string, Item>;
  options?: { value: unknown }[];
  min?: number;
  max?: number;
}

/** The values core decision D-06 names for a setting — they stand also when the settings page does not offer them. */
const NAMED: Readonly<Record<string, readonly unknown[]>> = { treeScope: ["all", "withoutCompleted", "unfinished"] };

/** The fields of a settings page that store no value. */
const SHOWS_ONLY: ReadonlySet<string> = new Set([
  ...["panel", "tabs", "header", "divider", "staticText", "staticLink", "staticImage", "staticInfo", "infoBox"],
  ...["deviceManager", "sendTo", "state", "qrCode"],
]);

/**
 * @param key the setting
 * @param now the value of a new instance
 * @param item the setting's field on the settings page, if it has one
 * @returns the other values the user can give it
 */
function otherValues(key: string, now: unknown, item: Item | undefined): unknown[] {
  const choices = [...(NAMED[key] ?? []), ...(item?.options ?? []).map(o => o.value)];
  if (choices.length) {
    return [...new Set(choices)].filter(v => v !== now);
  }
  if (typeof now === "number" || item?.type === "number") {
    const [min, max] = [item?.min ?? 0, item?.max ?? 1000];
    return [min, min + 1, max].filter(v => v !== now);
  }
  if (typeof now === "string" || item?.type === "text") {
    return [`1${typeof now === "string" ? now : ""}`];
  }
  return item === undefined || item.type === "checkbox" ? [now !== true] : [];
}

/**
 * @param items the fields of a page or a panel
 * @returns every field with its key, also those in a panel of their own
 */
const fieldsOf = (items: Record<string, Item>): [string, Item][] =>
  Object.entries(items).flatMap(([key, item]) => [[key, item], ...(item.items ? fieldsOf(item.items) : [])]);

/** A datapoint that sets a limit, what is written one after the other, and where it holds in the program. */
interface Deed {
  id: string;
  values: readonly ioBroker.StateValue[];
  at: keyof Holds;
}
const DEEDS: readonly Deed[] = [
  // whole numbers in every unit a program counts in: 1000 and 20,000 KiB, 1024 and 20,480 kB
  { id: "speedLimit", values: [1.024, 20.48, 0], at: "down" },
  { id: "uploadLimit", values: [1.024, 20.48, 0], at: "up" },
  { id: "altSpeed", values: [true, false], at: "alt" },
];
/** Stands for the value of a datapoint that has none — that it is there counts. */
const NO_VALUE = "no value yet";
/** What comes of one step at a program. */
interface Result {
  /** What was written. */
  step: string;
  /** What the user sees: each value below the program, by its datapoint. */
  seen: Record<string, unknown>;
  /** What holds in the program. */
  holds: Holds;
}

/**
 * @param p a program
 * @param step what was written
 * @returns what came of it
 */
function look(p: Program, step: string): Result {
  const seen: Result["seen"] = {};
  for (const [id, o] of p.a.objects) {
    if (o.type === "state" && id.startsWith(`${p.device}.`)) {
      const state = p.a.states.get(id);
      seen[id.slice(p.device.length + 1)] = state ? state.val : NO_VALUE;
    }
  }
  return { step, seen, holds: running?.holds() ?? {} };
}
const known = new Map<string, Result[] | undefined>();

/**
 * @param type a program
 * @param deed what the user does there
 * @param settings the instance's settings that are not a new instance's
 * @returns what comes of it after every step, undefined where the program does not offer it
 */
async function done(type: string, deed: Deed, settings: Settings = {}): Promise<Result[] | undefined> {
  const key = JSON.stringify([type, deed.id, settings]);
  if (!known.has(key)) {
    const p = await open(type, settings);
    const id = `${p.device}.${deed.id}`;
    const results = p.a.objects.has(id) ? [look(p, "before")] : undefined;
    for (const value of results ? deed.values : []) {
      await write(p, id, value);
      results?.push(look(p, `${deed.id} ${String(value)}`));
    }
    known.set(key, results);
  }
  return known.get(key);
}

/**
 * Holds every value written against the other programs: what holds in the program and what the user sees.
 *
 * @param same the programs before
 * @param type the program
 * @param deed what was done
 * @param results what came of it
 */
function compare(same: Same, type: string, deed: Deed, results: readonly Result[]): void {
  for (const { step, seen, holds } of results.slice(1)) {
    same.check(type, `${step}: what holds in the program`, holds[deed.at]);
    same.check(type, `${step}: what the user sees`, seen[deed.id]);
  }
}

/** Stands among what a program has for the deed itself — changed when it offers it only without or only with the setting. */
const OFFERED = "the deed is offered";
/** What a setting does at one program in one deed. */
interface Effect {
  name: string;
  /** The product: JDownloader is one program, whichever way it is reached. */
  product: string;
  /** What it has without or with the setting. */
  has: ReadonlySet<string>;
  /** What of it the setting changes. */
  changed: ReadonlySet<string>;
  /** What of that at least two programs have. */
  common: string[];
}

/**
 * @param results what came of a deed
 * @returns each thing the user sees or that holds in the program, by its step
 */
const things = (results: readonly Result[] = []): Map<string, unknown> =>
  new Map(
    results.flatMap(({ step, seen, holds }) =>
      Object.entries({ ...seen, ...holds }).map(([at, value]) => [`${step}: ${at}`, value]),
    ),
  );

/**
 * @param key a setting
 * @param value another value than a new instance has
 * @param deed what the user does
 * @returns what the setting does at every program that offers the deed without or with it
 */
async function effects(key: string, value: unknown, deed: Deed): Promise<Effect[]> {
  const all: Effect[] = [];
  for (const type of TYPES) {
    const before = await done(type, deed);
    const after = await done(type, deed, { [key]: value });
    if (before || after) {
      const [was, is] = [things(before), things(after)];
      const has = new Set([OFFERED, ...was.keys(), ...is.keys()]);
      const turns = !before || !after;
      const differs = (at: string): boolean =>
        at === OFFERED ? turns : !turns && !(was.has(at) && is.has(at) && isDeepStrictEqual(was.get(at), is.get(at)));
      const changed = new Set([...has].filter(differs));
      const product = programInfo(type)?.label ?? type;
      all.push({ name: type, product, has, changed, common: [] });
    }
  }
  for (const e of all) {
    const others = all.filter(o => o.product !== e.product);
    e.common = [...e.changed].filter(at => others.some(o => o.has.has(at)));
  }
  return all;
}

describe("D-13 a speed limit has the same result at every program", { timeout: 60_000 }, () => {
  it.each(DEEDS)("lets the same limit hold in every program that offers $id, and shows it alike", async deed => {
    const same = new Same();
    for (const type of TYPES) {
      compare(same, type, deed, (await done(type, deed)) ?? []);
    }
    same.end();
  });

  // One case per value and deed: each starts the adapter many times, and a case beyond its time limit runs on and
  // disturbs the next ones.
  const page = new Map(fieldsOf((read("admin/jsonConfig.json") as { items: Record<string, Item> }).items));
  const settings = [...new Set([...Object.keys(native), ...page.keys(), "addResumes"])].flatMap(key => {
    const others = otherValues(key, native[key], page.get(key));
    const type = page.get(key)?.type;
    need(others.length || key.startsWith("_") || (type && SHOWS_ONLY.has(type)), `no other value known for ${key}`);
    return others.map(value => ({ key, value }));
  });
  it.each(settings.flatMap(s => DEEDS.map(deed => ({ ...s, deed }))))(
    "the setting $key works at every program that has what it changes: $value, $deed.id",
    async ({ key, value, deed }) => {
      const same = new Same();
      for (const type of TYPES) {
        const [before, after] = [await done(type, deed), await done(type, deed, { [key]: value })];
        // what a program cannot do as the setting says it does not offer
        if (before && after) {
          compare(same, type, deed, after);
        }
      }
      const all = await effects(key, value, deed);
      for (const at of new Set(all.flatMap(e => e.common))) {
        for (const e of all.filter(o => at !== OFFERED && !o.changed.has(OFFERED) && o.has.has(at))) {
          expect(e.changed.has(at), `${key} changes at ${e.name}: ${at}`).toBe(true);
        }
      }
      // where one program offers the deed no more, or only now, the setting does something at every other one too
      for (const e of all.some(o => o.common.includes(OFFERED)) ? all : []) {
        expect(e.common, `${key} changes something at ${e.name}`).not.toEqual([]);
      }
    },
  );
});
