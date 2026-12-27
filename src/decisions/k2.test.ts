// Core decision K2 (accepted 2026-10-22, krobi: "alle soweit ok"): one status list for all programs — every download
// shows the same status whatever the program: queued, downloading, waiting, paused, checking, postprocessing, seeding,
// completed, failed; a Blockly script works the same for every program.
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import { STATUSES, type ProgramEntry, type Status } from "../lib/core/model";
import { findProgram } from "../lib/programs/registry";
import { type ProgramType } from "../lib/programs/catalog";
import * as aria2 from "../lib/programs/aria2/map";
import * as deluge from "../lib/programs/deluge/map";
import * as downloadstation from "../lib/programs/downloadstation/map";
import * as flood from "../lib/programs/flood/map";
import * as freebox from "../lib/programs/freebox/map";
import * as hadouken from "../lib/programs/hadouken/map";
import * as jdownloader from "../lib/programs/jdownloader/map";
import * as nzbget from "../lib/programs/nzbget/map";
import * as nzbvortex from "../lib/programs/nzbvortex/map";
import * as pyload from "../lib/programs/pyload/map";
import * as qbittorrent from "../lib/programs/qbittorrent/map";
import * as rqbit from "../lib/programs/rqbit/map";
import * as rtorrent from "../lib/programs/rtorrent/map";
import * as sabnzbd from "../lib/programs/sabnzbd/map";
import * as transmission from "../lib/programs/transmission/map";
import * as tribler from "../lib/programs/tribler/map";
import * as utorrent from "../lib/programs/utorrent/map";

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

// adapter-core's I18n needs a running adapter; a text is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

type Row = Record<string, unknown>;
/** What the program behind the clients below answers. */
const program = vi.hoisted(() => ({
  /** Its downloads, one row each, in its own words — SABnzbd and NZBGet list the ones with `past` in their history. */
  rows: [] as Record<string, unknown>[],
  /** Its own pause of the whole program holds. */
  held: false,
}));

// Each program's client is replaced by one that answers as the program's API does — the driver is the real one.
const jd = vi.hoisted(
  () =>
    class {
      call(path: string): Promise<unknown> {
        const state = program.held ? "STOPPED_STATE" : "RUNNING";
        const own = { enabled: true, bytesTotal: 100, bytesLoaded: 25, speed: 10 };
        switch (path) {
          case "/jd/version":
            return Promise.resolve(50000);
          case "/toolbar/getStatus":
            return Promise.resolve({ state, speed: 0, limit: false });
          case "/downloadcontroller/getCurrentState":
            return Promise.resolve(state);
          case "/downloadsV2/queryLinks":
            return Promise.resolve(program.rows.map(r => ({ ...own, ...r, packageUUID: r.uuid })));
          case "/downloadsV2/queryPackages":
            return Promise.resolve(program.rows.map(r => ({ ...own, ...r })));
        }
        // its event channel stays silent
        return path.startsWith("/events/") ? new Promise(() => undefined) : Promise.resolve(true);
      }
      close(): void {}
    },
);
vi.mock("../lib/programs/jdownloader/client", async original => ({
  ...(await original<object>()),
  JdLocalTransport: jd,
}));
vi.mock("../lib/programs/jdownloader/cloud", async original => ({
  ...(await original<object>()),
  JdCloudTransport: jd,
}));
vi.mock("../lib/programs/qbittorrent/client", () => ({
  QbClient: class {
    needsLogin = false;
    get(path: string): Promise<{ text: string; json: () => unknown }> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.name, r]));
      const all = { full_update: true, rid: 1, torrents, server_state: { session_state: program.held } };
      return Promise.resolve(
        path === "app/version" ? { text: "v5.3.1", json: () => ({}) } : { text: "", json: () => all },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/transmission/client", () => ({
  TrClient: class {
    call(method: string): Promise<Record<string, unknown>> {
      const session = { version: "4.1.5 (abc)", az_version: "5.7.6.0", download_dir: "" };
      return Promise.resolve(
        method === "torrent_get" ? { torrents: program.rows } : method === "session_get" ? session : {},
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/deluge/client", () => ({
  DlClient: class {
    readonly version = "2.2.0";
    call(method: string): Promise<unknown> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.name, r]));
      return Promise.resolve(
        method === "web.update_ui"
          ? { connected: true, stats: {}, torrents }
          : method === "core.is_session_paused"
            ? program.held
            : {},
      );
    }
    reset(): void {}
    close(): void {}
  },
}));
vi.mock("../lib/programs/sabnzbd/client", () => ({
  SabClient: class {
    readonly apiKey = "key";
    call({ mode }: Record<string, string>): Promise<Record<string, unknown>> {
      const slots = program.rows.filter(r => (r.past === true) === (mode === "history"));
      return Promise.resolve(
        mode === "queue"
          ? { queue: { version: "5.2.0", paused: program.held, slots } }
          : mode === "history"
            ? { history: { slots, last_history_update: 1 } }
            : { status: true },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/nzbget/client", () => ({
  NzbClient: class {
    call(method: string): Promise<unknown> {
      const answers: Record<string, unknown> = {
        version: "26.3",
        status: { DownloadPaused: program.held, DownloadRate: 0 },
        listgroups: program.rows.filter(r => r.past !== true),
        history: program.rows.filter(r => r.past === true),
      };
      return Promise.resolve(answers[method] ?? true);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/pyload/client", () => ({
  PyClient: class {
    get(fn: string): Promise<unknown> {
      const answers: Record<string, unknown> = {
        get_server_version: "0.5.0b3.dev102",
        status_server: { pause: program.held, speed: 0 },
        get_queue_data: program.rows.map(r => ({ pid: r.fid, name: r.name, links: [r] })),
        status_downloads: [],
      };
      return Promise.resolve(answers[fn] ?? 0);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/aria2/client", () => ({
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
  AriaClient: class {
    multicall(): Promise<unknown[]> {
      const waits = (r: Record<string, unknown>): boolean => r.status === "waiting" || r.status === "paused";
      const ended = (r: Record<string, unknown>): boolean => r.status === "complete" || r.status === "error";
      const active = program.rows.filter(r => !waits(r) && !ended(r));
      const lists = [active, program.rows.filter(waits), program.rows.filter(ended)];
      return Promise.resolve([{ version: "1.37.0" }, ...lists, {}, {}]);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/rqbit/client", () => ({
  RqClient: class {
    get(path: string): Promise<unknown> {
      const rates = { download_speed: { mbps: 0 }, upload_speed: { mbps: 0 } };
      const torrents = program.rows.map(({ info_hash, name, ...stats }) => ({ info_hash, name, stats }));
      return Promise.resolve(path === "/" ? { version: "9.1.0" } : path === "/stats" ? rates : { torrents });
    }
    getIfServed(): Promise<unknown> {
      return Promise.resolve(undefined);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/rtorrent/client", () => ({
  RtClient: class {
    call(method: string): Promise<unknown> {
      return Promise.resolve(method === "system.client_version" ? "0.16.31" : 0);
    }
    multicall(): Promise<unknown[]> {
      // the driver's columns: hash, name, state, is_open, is_active, complete, hashing, is_hash_checking, size, done,
      // down, up, uploaded, ratio, …, message
      const rows = program.rows.map(r => [
        ...[r.hash, r.name, r.state ?? 0, r.open ?? 1, r.active ?? 0, r.complete ?? 0, r.hashing ?? 0, r.checks ?? 0],
        ...[100, 25, r.down ?? 0, 0, 0, 0, 0, r.message ?? "", "", 0, 0, ""],
      ]);
      return Promise.resolve([0, 0, 0, 0, rows]);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/tribler/client", () => ({
  TblClient: class {
    send(_method: string, path: string): Promise<unknown> {
      return Promise.resolve(
        path === "/api/versioning/versions/current"
          ? { version: "8.4.3" }
          : path === "/api/settings"
            ? { settings: {} }
            : { downloads: program.rows },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/flood/client", () => ({
  FloodClient: class {
    version(): Promise<string | null> {
      return Promise.resolve("4.20.1");
    }
    send(_method: string, path: string): Promise<unknown> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.hash, r]));
      const limits = { throttleGlobalDownSpeed: -1, throttleGlobalUpSpeed: -1 };
      const settings = { ...limits, networkMaxOpenFiles: -1, piecesMemoryMax: -1 };
      return Promise.resolve(path === "/client/settings" ? settings : { torrents });
    }
    close(): void {}
  },
}));
/** The columns µTorrent and Hadouken list a torrent with: hash, status bits, name, size, progress, …, download rate. */
const columns = vi.hoisted(() => (r: Record<string, unknown>) => [
  r.hash,
  r.bits,
  r.name,
  100,
  r.progress ?? 250,
  0,
  0,
  0,
  0,
  r.down ?? 0,
  0,
  "",
]);
vi.mock("../lib/programs/utorrent/client", () => ({
  UtClient: class {
    tryCall(): Promise<Record<string, unknown>> {
      return Promise.resolve({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
    }
    call(query: string): Promise<Record<string, unknown>> {
      return Promise.resolve(
        query === "list=1" ? { build: 46348, torrents: program.rows.map(columns) } : { settings: [] },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/hadouken/client", () => ({
  HkClient: class {
    call(method: string): Promise<unknown> {
      const answers: Record<string, unknown> = {
        "core.getSystemInfo": { versions: { hadouken: "5.2.0" } },
        "webui.getSettings": { settings: [] },
        "webui.getProperties": { props: [{ auto_managed: true }] },
        "webui.list": { torrents: program.rows.map(columns) },
      };
      return Promise.resolve(answers[method] ?? null);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/downloadstation/client", async original => ({
  ...(await original<object>()),
  DsClient: class {
    call(api: string, method: string): Promise<unknown> {
      return Promise.resolve(
        api !== "SYNO.DownloadStation.Info"
          ? { tasks: program.rows }
          : method === "getinfo"
            ? { version_string: "4.1.2-5012", is_manager: true }
            : { bt_max_upload: 0 },
      );
    }
    reset(): void {}
    close(): void {}
  },
}));
vi.mock("../lib/programs/nzbvortex/client", () => ({
  NvClient: class {
    get(resource: string): Promise<Record<string, unknown>> {
      const answers: Record<string, Record<string, unknown>> = {
        "app/appversion": { appversion: "3.5.0" },
        speedlimit: { speedlimit_enabled: false },
        nzb: { nzbs: program.rows },
      };
      return Promise.resolve(answers[resource] ?? { result: "ok" });
    }
    reset(): void {}
    close(): void {}
  },
}));
vi.mock("../lib/programs/freebox/client", () => ({
  FbxClient: class {
    apiVersion(): Promise<Record<string, unknown>> {
      return Promise.resolve({ api_version: "16.0" });
    }
    call(_method: string, resource: string): Promise<unknown> {
      const config = { throttling: { normal: { rx_rate: 0, tx_rate: 0 } } };
      return Promise.resolve(resource === "downloads/config/" ? config : program.rows);
    }
    reset(): void {}
    close(): void {}
  },
}));

/** What stands in every row of a program beside its status: how it names the download. */
const NAMED: Readonly<Record<ProgramType, (n: number) => Row>> = {
  jdownloader: n => ({ uuid: n, name: String(n) }),
  "jdownloader-cloud": n => ({ uuid: n, name: String(n) }),
  qbittorrent: n => ({ name: String(n) }),
  transmission: n => ({ hash_string: String(n), name: String(n) }),
  deluge: n => ({ name: String(n) }),
  sabnzbd: n => ({ nzo_id: String(n), filename: String(n), name: String(n) }),
  nzbget: n => ({ NZBID: n, NZBName: String(n), Name: String(n), Kind: "NZB" }),
  aria2: n => ({ gid: String(n), bittorrent: { info: { name: String(n) } } }),
  pyload: n => ({ fid: n, name: String(n) }),
  rqbit: n => ({ info_hash: String(n), name: String(n) }),
  rtorrent: n => ({ hash: String(n), name: String(n) }),
  tribler: n => ({ infohash: String(n), name: String(n) }),
  flood: n => ({ hash: String(n), name: String(n), tags: [] }),
  vuze: n => ({ hash_string: String(n), name: String(n) }),
  utorrent: n => ({ hash: String(n), name: String(n) }),
  hadouken: n => ({ hash: String(n), name: String(n) }),
  downloadstation: n => ({ id: String(n), title: String(n), type: "bt" }),
  nzbvortex: n => ({ id: n, uiTitle: String(n) }),
  freebox: n => ({ id: n, name: String(n), type: "bt" }),
};

/** The object and state store of an instance, in memory — this guard's own copy (a guard imports no test code). */
class Memory implements ManagerAdapter {
  readonly namespace = "dl-manager.0";
  readonly objects = new Map<string, ioBroker.Object>();
  readonly states = new Map<string, ioBroker.StateValue>();
  /** Every log line, `<level>: <text>`. */
  readonly lines: string[] = [];
  readonly log = {
    debug: (m: string): void => void this.lines.push(`debug: ${m}`),
    info: (m: string): void => void this.lines.push(`info: ${m}`),
    warn: (m: string): void => void this.lines.push(`warn: ${m}`),
  };
  private full(id: string): string {
    return id.startsWith(`${this.namespace}.`) ? id : `${this.namespace}.${id}`;
  }
  extendObject(id: string, obj: ioBroker.PartialObject): Promise<void> {
    const old = (this.objects.get(this.full(id)) ?? {}) as Record<string, unknown>;
    const patch = structuredClone(obj) as Record<string, unknown>;
    this.objects.set(this.full(id), {
      ...old,
      ...patch,
      common: { ...(old.common as object), ...(patch.common as object) },
      native: { ...(old.native as object), ...(patch.native as object) },
    } as unknown as ioBroker.Object);
    return Promise.resolve();
  }
  removeObject(id: string): Promise<void> {
    const full = this.full(id);
    for (const key of [...this.objects.keys()].filter(k => k === full || k.startsWith(`${full}.`))) {
      this.objects.delete(key);
      this.states.delete(key);
    }
    return Promise.resolve();
  }
  knownObject(id: string): unknown {
    return this.objects.get(this.full(id));
  }
  getForeignObjects(pattern: string, type: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>> {
    const start = pattern.replace(/\*$/, "");
    return Promise.resolve(
      structuredClone(
        Object.fromEntries([...this.objects].filter(([id, o]) => id.startsWith(start) && o.type === type)),
      ),
    );
  }
  knownValue(id: string): ioBroker.StateValue | undefined {
    return this.states.get(this.full(id));
  }
  setState(id: string, state: ioBroker.SettableState): Promise<void> {
    this.states.set(this.full(id), state.val ?? null);
    return Promise.resolve();
  }
  setStateChanged(id: string, state: ioBroker.SettableState): Promise<void> {
    return this.setState(id, state);
  }
  getForeignObjectAsync(id: string): Promise<ioBroker.Object | null> {
    return Promise.resolve(structuredClone(this.objects.get(id) ?? null));
  }
  setForeignObject(id: string, obj: ioBroker.SettableObject): Promise<void> {
    this.objects.set(id, structuredClone(obj) as ioBroker.Object);
    return Promise.resolve();
  }
}

/** The instance's program manager on the in-memory store. */
interface Instance {
  a: Memory;
  manager: ProgramManager;
  /** The next polls, run by hand ({@link pollAgain}). */
  planned: (() => void)[];
  /** Every problem reported to the user, title and action. */
  problems: string[];
}

/**
 * @param find the registry lookup
 * @param opts the settings of the instance that are not the usual ones
 * @returns the instance, nothing started yet
 */
function instance(find: (type: string) => ProgramEntry | undefined, opts: Partial<ManagerOptions> = {}): Instance {
  const a = new Memory();
  const planned: (() => void)[] = [];
  const problems: string[] = [];
  const manager = new ProgramManager(
    {
      adapter: a,
      timers: { setTimeout: (fn: () => void) => void planned.push(fn), clearTimeout: () => undefined },
      find,
      problems: { report: (_key, title, action) => void problems.push(`${title} ${action}`), forget: () => undefined },
      moveDevice: () => Promise.resolve(),
    },
    { intervalMs: 10_000, scope: "all", limit: 0, ...opts },
  );
  return { a, manager, planned, problems };
}

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

/** One download as the object tree shows it. */
interface Shown {
  status: ioBroker.StateValue | undefined;
  error: ioBroker.StateValue;
}

/**
 * Asks a program once, through its own driver.
 *
 * @param type the program
 * @param rows the raw status of each download, in the program's own words
 * @param held whether the program's own pause holds
 * @returns each download as the object tree shows it, in the order of `rows`, and the adapter's log
 */
async function asked(
  type: ProgramType,
  rows: readonly Row[],
  held = false,
): Promise<{ shown: Shown[]; log: string[] }> {
  program.rows = rows.map((r, i) => ({ ...NAMED[type](i + 1), ...r }));
  program.held = held;
  const { a, manager } = instance(findProgram);
  const account = { username: "me@example.com", device: "Cellar", deviceId: "aaaa1111" };
  await manager.start([{ id: "p", type, name: "P", host: "192.0.2.1", password: "pw", apiKey: "key", ...account }]);
  await settle();
  need(a.states.get("dl-manager.0.p.online") === true, `${type} did not answer: ${a.lines.join(" | ")}`);
  const shown = rows.map((_r, i) => {
    const at = [...a.objects].find(([, o]) => o.type === "channel" && o.common.name === String(i + 1))?.[0];
    need(at, `${type} shows no download ${i + 1}`);
    // a program that tells no error text has no datapoint for one
    return { status: a.states.get(`${at}.status`), error: a.states.get(`${at}.error`) ?? "" };
  });
  return { shown, log: a.lines };
}

/** What a download can be doing where the list's own word says it — and that word, whatever the program. */
const NAMED_BY_THE_LIST = {
  "loads, bytes come in": "downloading",
  "its files are checked": "checking",
  "waits for its turn": "queued",
  "the user stopped it": "paused",
  "it is unpacked or repaired": "postprocessing",
  "it is given to others": "seeding",
  "it is finished": "completed",
  "it failed": "failed",
} as const satisfies Record<string, Status>;
/** What a download can be doing besides: which word it shows is not decided here, only that it is one for all programs. */
const THE_SAME = [
  "loads, nothing comes in",
  "the program's own pause holds it",
  "it was loading when the program's own pause came",
  "it is stopped and everything is loaded",
  "its files are moved",
] as const;
type Situation = keyof typeof NAMED_BY_THE_LIST | (typeof THE_SAME)[number];
/** The situations of a program whose own pause holds. */
const HELD: ReadonlySet<Situation> = new Set<Situation>([
  "the program's own pause holds it",
  "it was loading when the program's own pause came",
]);

const JD_ROWS: Record<Situation, Row | null> = {
  "loads, bytes come in": { running: true, advancedStatus: { PluginProgress: { id: "DOWNLOAD" } } },
  "loads, nothing comes in": { running: true, advancedStatus: { PluginProgress: { id: "WAIT" } } },
  "its files are checked": { running: true, advancedStatus: { PluginProgress: { id: "HASH" } } },
  "waits for its turn": {},
  "the user stopped it": { enabled: false },
  "the program's own pause holds it": {},
  "it was loading when the program's own pause came": null,
  "it is unpacked or repaired": { running: true, advancedStatus: { PluginProgress: { id: "EXTRACTION" } } },
  "its files are moved": null,
  "it is given to others": null,
  "it is stopped and everything is loaded": null,
  "it is finished": { finished: true, advancedStatus: { FinalLinkState: { id: "FINISHED" } } },
  "it failed": { advancedStatus: { FinalLinkState: { id: "FAILED" } } },
};
const TR_ROWS: Record<Situation, Row | null> = {
  "loads, bytes come in": { status: 4, rate_download: 10, left_until_done: 75, metadata_percent_complete: 1 },
  "loads, nothing comes in": { status: 4, rate_download: 0, left_until_done: 75, metadata_percent_complete: 1 },
  "its files are checked": { status: 2, left_until_done: 75, metadata_percent_complete: 1 },
  "waits for its turn": { status: 3, left_until_done: 75, metadata_percent_complete: 1 },
  "the user stopped it": { status: 0, left_until_done: 75, metadata_percent_complete: 1 },
  "the program's own pause holds it": null,
  "it was loading when the program's own pause came": null,
  "it is unpacked or repaired": null,
  "its files are moved": null,
  "it is given to others": { status: 6, left_until_done: 0, percent_done: 1, metadata_percent_complete: 1 },
  "it is stopped and everything is loaded": {
    status: 0,
    left_until_done: 0,
    percent_done: 1,
    metadata_percent_complete: 1,
  },
  "it is finished": null,
  "it failed": { status: 0, error: 3, error_string: "Disk full", left_until_done: 75, metadata_percent_complete: 1 },
};
/** How every program reports a download in each situation — null where the program has no such download. */
const RAW: Readonly<Record<ProgramType, Readonly<Record<Situation, Row | null>>>> = {
  jdownloader: JD_ROWS,
  "jdownloader-cloud": JD_ROWS,
  qbittorrent: {
    "loads, bytes come in": { state: "downloading" },
    "loads, nothing comes in": { state: "stalledDL" },
    "its files are checked": { state: "checkingDL" },
    "waits for its turn": { state: "queuedDL" },
    "the user stopped it": { state: "stoppedDL" },
    "the program's own pause holds it": { state: "stalledDL" },
    "it was loading when the program's own pause came": { state: "downloading" },
    "it is unpacked or repaired": null,
    "its files are moved": { state: "moving" },
    "it is given to others": { state: "uploading" },
    "it is stopped and everything is loaded": { state: "stoppedUP" },
    "it is finished": null,
    "it failed": { state: "error" },
  },
  transmission: TR_ROWS,
  deluge: {
    "loads, bytes come in": { state: "Downloading", total_wanted: 100, total_done: 25, download_payload_rate: 10 },
    "loads, nothing comes in": { state: "Downloading", total_wanted: 100, total_done: 25, download_payload_rate: 0 },
    "its files are checked": { state: "Checking" },
    "waits for its turn": { state: "Queued" },
    "the user stopped it": { state: "Paused", progress: 25 },
    "the program's own pause holds it": { state: "Paused", progress: 25 },
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": { state: "Moving" },
    "it is given to others": { state: "Seeding", progress: 100 },
    "it is stopped and everything is loaded": { state: "Paused", progress: 100, total_wanted: 100, total_done: 100 },
    "it is finished": null,
    "it failed": { state: "Error" },
  },
  sabnzbd: {
    "loads, bytes come in": { status: "Downloading" },
    "loads, nothing comes in": { status: "Propagating" },
    "its files are checked": { status: "Checking" },
    "waits for its turn": { status: "Queued" },
    "the user stopped it": { status: "Paused" },
    "the program's own pause holds it": { status: "Queued" },
    // a job that waits under the user's pause is `Queued` (api.py `build_queue`)
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": { status: "Extracting", past: true, loaded: true },
    "its files are moved": { status: "Moving", past: true, loaded: true },
    "it is given to others": null,
    "it is stopped and everything is loaded": null,
    "it is finished": { status: "Completed", past: true },
    "it failed": { status: "Failed", past: true },
  },
  nzbget: {
    "loads, bytes come in": { Status: "DOWNLOADING" },
    "loads, nothing comes in": null,
    "its files are checked": null,
    "waits for its turn": { Status: "QUEUED" },
    "the user stopped it": { Status: "PAUSED" },
    "the program's own pause holds it": { Status: "QUEUED" },
    "it was loading when the program's own pause came": { Status: "DOWNLOADING" },
    "it is unpacked or repaired": { Status: "UNPACKING" },
    "its files are moved": { Status: "MOVING" },
    "it is given to others": null,
    "it is stopped and everything is loaded": null,
    "it is finished": { Status: "SUCCESS/ALL", past: true },
    "it failed": { Status: "FAILURE/PAR", past: true },
  },
  aria2: {
    "loads, bytes come in": { status: "active", totalLength: "100", completedLength: "25", downloadSpeed: "10" },
    "loads, nothing comes in": { status: "active", totalLength: "100", completedLength: "25", downloadSpeed: "0" },
    "its files are checked": { status: "active", totalLength: "100", verifiedLength: "1024" },
    "waits for its turn": { status: "waiting", totalLength: "100", completedLength: "25" },
    "the user stopped it": { status: "paused", totalLength: "100", completedLength: "25" },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": null,
    "it is given to others": { status: "active", totalLength: "100", completedLength: "100", seeder: "true" },
    "it is stopped and everything is loaded": {
      status: "paused",
      totalLength: "100",
      completedLength: "100",
      seeder: "true",
    },
    "it is finished": { status: "complete", totalLength: "100", completedLength: "100" },
    "it failed": { status: "error", errorMessage: "Disk full" },
  },
  pyload: {
    "loads, bytes come in": { status: 12 },
    "loads, nothing comes in": { status: 5 },
    "its files are checked": null,
    "waits for its turn": { status: 3 },
    "the user stopped it": { status: 9 },
    "the program's own pause holds it": { status: 3 },
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": { status: 13 },
    "its files are moved": null,
    "it is given to others": null,
    "it is stopped and everything is loaded": null,
    "it is finished": { status: 0 },
    "it failed": { status: 8 },
  },
  rqbit: {
    "loads, bytes come in": { state: "live", finished: false, live: { download_speed: { mbps: 1 } } },
    "loads, nothing comes in": { state: "live", finished: false, live: { download_speed: { mbps: 0 } } },
    "its files are checked": { state: "initializing", finished: false },
    "waits for its turn": null,
    "the user stopped it": { state: "paused", finished: false },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": null,
    "it is given to others": { state: "live", finished: true, live: { download_speed: { mbps: 0 } } },
    "it is stopped and everything is loaded": { state: "paused", finished: true },
    "it is finished": null,
    "it failed": { state: "error", finished: false, error: "Disk full" },
  },
  rtorrent: {
    "loads, bytes come in": { state: 1, active: 1, down: 10 },
    "loads, nothing comes in": { state: 1, active: 1, down: 0 },
    "its files are checked": { state: 1, active: 0, checks: 1 },
    "waits for its turn": null,
    "the user stopped it": { state: 0 },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": null,
    "it is given to others": { state: 1, active: 1, complete: 1 },
    "it is stopped and everything is loaded": { state: 0, complete: 1 },
    "it is finished": null,
    "it failed": { state: 0, message: "Disk full" },
  },
  tribler: {
    "loads, bytes come in": { status: "DOWNLOADING", progress: 0.25, speed_down: 10 },
    "loads, nothing comes in": { status: "DOWNLOADING", progress: 0.25, speed_down: 0 },
    "its files are checked": { status: "HASHCHECKING" },
    "waits for its turn": { status: "QUEUED", progress: 0.25 },
    "the user stopped it": { status: "STOPPED", progress: 0.25 },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": { status: "MOVING" },
    "it is given to others": { status: "SEEDING", progress: 1 },
    "it is stopped and everything is loaded": { status: "STOPPED", progress: 1 },
    "it is finished": null,
    "it failed": { status: "STOPPED_ON_ERROR" },
  },
  flood: {
    "loads, bytes come in": { status: ["downloading"], sizeBytes: 100, bytesDone: 25, downRate: 10 },
    "loads, nothing comes in": { status: ["downloading", "inactive"], sizeBytes: 100, bytesDone: 25, downRate: 0 },
    "its files are checked": { status: ["checking"] },
    "waits for its turn": null,
    "the user stopped it": { status: ["stopped"], sizeBytes: 100, bytesDone: 25 },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": null,
    "it is given to others": { status: ["seeding", "complete"], sizeBytes: 100, bytesDone: 100, percentComplete: 100 },
    "it is stopped and everything is loaded": {
      status: ["stopped", "complete"],
      sizeBytes: 100,
      bytesDone: 100,
      percentComplete: 100,
    },
    "it is finished": null,
    "it failed": { status: ["error"], message: "Disk full" },
  },
  vuze: TR_ROWS,
  utorrent: {
    "loads, bytes come in": { bits: 129, down: 10 },
    "loads, nothing comes in": { bits: 129, down: 0 },
    "its files are checked": { bits: 130 },
    "waits for its turn": { bits: 192 },
    "the user stopped it": { bits: 128 },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": null,
    "it is given to others": { bits: 129, progress: 1000 },
    "it is stopped and everything is loaded": { bits: 128, progress: 1000 },
    "it is finished": null,
    "it failed": { bits: 144 },
  },
  hadouken: {
    "loads, bytes come in": { bits: 129, down: 10 },
    "loads, nothing comes in": { bits: 129, down: 0 },
    "its files are checked": { bits: 131 },
    "waits for its turn": { bits: 192 },
    "the user stopped it": { bits: 160 },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": null,
    "its files are moved": null,
    "it is given to others": { bits: 129, progress: 1000 },
    "it is stopped and everything is loaded": { bits: 160, progress: 1000 },
    "it is finished": null,
    "it failed": { bits: 176 },
  },
  downloadstation: {
    "loads, bytes come in": { status: "downloading", size: 100, additional: { transfer: { speed_download: 10 } } },
    "loads, nothing comes in": { status: "downloading", size: 100, additional: { transfer: { speed_download: 0 } } },
    "its files are checked": { status: "hash_checking", size: 100 },
    "waits for its turn": { status: "waiting", size: 100 },
    "the user stopped it": { status: "paused", size: 100, additional: { transfer: { size_downloaded: 25 } } },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": { status: "extracting", size: 100 },
    "its files are moved": null,
    "it is given to others": { status: "seeding", size: 100 },
    "it is stopped and everything is loaded": {
      status: "paused",
      size: 100,
      additional: { transfer: { size_downloaded: 100 } },
    },
    "it is finished": { status: "finished", size: 100 },
    "it failed": { status: "error", size: 100 },
  },
  nzbvortex: {
    "loads, bytes come in": { state: 1, isPaused: false },
    // state 5 waits for a password, not for bytes — no other program knows such a wait
    "loads, nothing comes in": null,
    "its files are checked": null,
    "waits for its turn": { state: 0, isPaused: false },
    "the user stopped it": { state: 1, isPaused: true },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": { state: 14, isPaused: false },
    "its files are moved": { state: 18, isPaused: false },
    "it is given to others": null,
    "it is stopped and everything is loaded": null,
    "it is finished": { state: 20, isPaused: false },
    "it failed": { state: 22, isPaused: false },
  },
  freebox: {
    "loads, bytes come in": { status: "downloading", size: 100, rx_pct: 2500, rx_rate: 10 },
    "loads, nothing comes in": { status: "downloading", size: 100, rx_pct: 2500, rx_rate: 0 },
    "its files are checked": { status: "checking", size: 100 },
    "waits for its turn": { status: "queued", size: 100 },
    "the user stopped it": { status: "stopped", size: 100, rx_pct: 2500 },
    "the program's own pause holds it": null,
    "it was loading when the program's own pause came": null,
    "it is unpacked or repaired": { status: "extracting", size: 100 },
    "its files are moved": null,
    "it is given to others": { status: "seeding", size: 100, rx_pct: 10_000 },
    "it is stopped and everything is loaded": { status: "stopped", size: 100, rx_pct: 10_000 },
    "it is finished": { status: "done", size: 100, rx_pct: 10_000 },
    "it failed": { status: "error", size: 100, error: "disk_full" },
  },
};
const TYPES = Object.keys(RAW) as ProgramType[];

type Mapper = (raw: string | number, debug: (msg: string) => void) => Status;

/** The raw statuses each program reports — what this guard hands each program's status mapping. */
const RAWS = {
  aria2: ["active", "active:seed", "active:0", "waiting", "paused", "complete", "error"],
  deluge: [
    "Downloading",
    "Downloading:idle",
    "Seeding",
    "Paused",
    "Paused:done",
    "Queued",
    "Checking",
    "Allocating",
    "Moving",
    "Error",
  ],
  downloadstation: [
    "waiting",
    "downloading",
    "paused",
    "paused:done",
    "finishing",
    "finished",
    "hash_checking",
    "seeding",
    "filehosting_waiting",
    "extracting",
    "error",
  ],
  flood: ["checking", "moving", "error", "stopped", "stopped:done", "seeding", "downloading", "downloading:inactive"],
  freebox: [
    "stopped",
    "stopping",
    "queued",
    "starting",
    "downloading",
    "checking",
    "checking:nzb",
    "repairing",
    "extracting",
    "seeding",
    "done",
    "error",
    "retry",
  ],
  hadouken: [
    "Status_Error",
    "Status_Checking",
    "Status_Paused",
    "Status_Paused:done",
    "Status_Up",
    "Status_Down",
    "Status_Queued_Up",
    "Status_Queued_Down",
  ],
  jdownloader: [
    "FinalLinkState:FINISHED",
    "FinalLinkState:FINISHED_MIRROR",
    "FinalLinkState:FINISHED_SHA256",
    "FinalLinkState:FAILED",
    "FinalLinkState:FAILED_CRC32",
    "FinalLinkState:OFFLINE",
    "FinalLinkState:PLUGIN_DEFECT",
    "ExtractionStatus:RUNNING",
    "ExtractionStatus:ERROR_PW",
    "ExtractionStatus:ERROR_CRC",
    "ExtractionStatus:SUCCESSFUL",
    "PluginProgress:DOWNLOAD",
    "PluginProgress:WAIT",
    "PluginProgress:CAPTCHA",
    "PluginProgress:HASH",
    "PluginProgress:EXTRACTION",
    "enabled:false",
    "skipped:true",
    "ConditionalSkipReason:WaitingSkipReason",
    "none",
    "status-text-only:Fertig",
  ],
  nzbget: [
    "q:QUEUED",
    "q:PAUSED",
    "q:DOWNLOADING",
    "q:FETCHING",
    "q:DOWNLOADING:globalPause",
    "q:PP_QUEUED",
    "q:LOADING_PARS",
    "q:VERIFYING_SOURCES",
    "q:REPAIRING",
    "q:VERIFYING_REPAIRED",
    "q:RENAMING",
    "q:UNPACKING",
    "q:MOVING",
    "q:POST_UNPACK_RENAMING",
    "q:POST_DOWNLOAD_RENAMING",
    "q:EXECUTING_SCRIPT",
    "q:PP_FINISHED",
    "q:QS_QUEUED",
    "q:QS_EXECUTING",
    "h:SUCCESS/ALL",
    "h:SUCCESS/UNPACK",
    "h:SUCCESS/PAR",
    "h:SUCCESS/HEALTH",
    "h:SUCCESS/GOOD",
    "h:SUCCESS/MARK",
    "h:WARNING/SCRIPT",
    "h:WARNING/SPACE",
    "h:WARNING/PASSWORD",
    "h:WARNING/DAMAGED",
    "h:WARNING/REPAIRABLE",
    "h:WARNING/HEALTH",
    "h:WARNING/SKIPPED",
    "h:FAILURE/PAR",
    "h:FAILURE/UNPACK",
    "h:FAILURE/MOVE",
    "h:FAILURE/SCAN",
    "h:FAILURE/BAD",
    "h:FAILURE/HEALTH",
    "h:FAILURE/FETCH",
    "h:FAILURE/INTERNAL_ERROR",
  ],
  nzbvortex: [
    "0", // Waiting
    "1", // Downloading
    "2", // Waiting for save
    "3", // Saving
    "4", // Saved
    "5", // Password request
    "6", // Queued for processing
    "7", // User wait for processing
    "8", // Checking
    "9", // Repairing
    "10", // Joining
    "11", // Wait for further processing
    "12", // Joining
    "13", // Wait for uncompress
    "14", // Uncompressing
    "15", // Wait for cleanup
    "16", // Cleaning up
    "17", // Cleaned up
    "18", // Moving to completed
    "19", // Move completed
    "20", // Done
    "21", // Uncompress failed
    "22", // Check failed, data corrupt
    "23", // Move failed
    "24", // Badly encoded download (uuencoded)
    "paused",
  ],
  pyload: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
  qbittorrent: [
    "downloading",
    "forcedDL",
    "metaDL",
    "forcedMetaDL",
    "checkingDL",
    "checkingUP",
    "checkingResumeData",
    "allocating",
    "stalledDL",
    "queuedDL",
    "stoppedDL",
    "pausedDL",
    "uploading",
    "stalledUP",
    "forcedUP",
    "queuedUP",
    "stoppedUP",
    "pausedUP",
    "moving",
    "error",
    "missingFiles",
    "unknown",
  ],
  rqbit: [
    "initializing:left",
    "initializing:done",
    "live:left",
    "live:stalled",
    "live:done",
    "paused:left",
    "paused:done",
    "error:left",
    "error:done",
  ],
  rtorrent: [
    "checking",
    "hashing",
    "active:left",
    "active:stalled",
    "active:done",
    "paused:left",
    "paused:done",
    "stopped:left",
    "stopped:done",
    "stopped:error",
    "closed:left",
    "closed:done",
    "closed:error",
  ],
  sabnzbd: [
    "q:Downloading",
    "q:Fetching",
    "q:Grabbing",
    "q:Propagating",
    "q:Checking",
    "q:Queued",
    "q:Paused",
    "h:Queued",
    "h:QuickCheck",
    "h:Verifying",
    "h:Repairing",
    "h:Fetching",
    "h:Extracting",
    "h:Moving",
    "h:Running",
    "h:Completed",
    "h:Failed",
    "q:Idle",
  ],
  transmission: [
    "0:0:left",
    "0:0:done",
    "1:0:left",
    "2:0:left",
    "3:0:left",
    "4:0:left",
    "4:0:stalled",
    "5:0:done",
    "6:0:done",
    "4:1:left",
    "4:2:left",
    "6:2:done",
    "0:2:left",
    "4:3:left",
    "0:3:done",
  ],
  tribler: [
    "ALLOCATING_DISKSPACE",
    "WAITING_FOR_HASHCHECK",
    "HASHCHECKING",
    "METADATA",
    "DOWNLOADING",
    "DOWNLOADING:idle",
    "SEEDING",
    "STOPPED",
    "STOPPED:done",
    "STOPPED_ON_ERROR",
    "LOADING",
    "CIRCUITS",
    "EXIT_NODES",
    "MOVING",
    "QUEUED",
    "QUEUED:done",
  ],
  utorrent: [
    "Status_Paused",
    "Status_Paused:done",
    "Status_Up",
    "Status_Down",
    "Status_Checking",
    "Status_Error",
    "Status_Queued_Up",
    "Status_Queued_Down",
    "Status_Completed",
    "Status_Incomplete",
  ],
} as const satisfies Record<string, readonly (string | number)[]>;

/** Every program of the catalog with its status mapping and its raw statuses — a type without one fails the type check. */
const PROGRAMS: Record<ProgramType, { raws: readonly (string | number)[]; map: Mapper }> = {
  jdownloader: { raws: RAWS.jdownloader, map: jdownloader.mapJdStatus },
  "jdownloader-cloud": { raws: RAWS.jdownloader, map: jdownloader.mapJdStatus },
  qbittorrent: { raws: RAWS.qbittorrent, map: qbittorrent.mapQbState },
  transmission: { raws: RAWS.transmission, map: transmission.mapTrStatus },
  deluge: { raws: RAWS.deluge, map: deluge.mapDlStatus },
  sabnzbd: { raws: RAWS.sabnzbd, map: sabnzbd.mapSabStatus },
  nzbget: { raws: RAWS.nzbget, map: nzbget.mapNzbStatus },
  aria2: { raws: RAWS.aria2, map: aria2.mapAriaStatus },
  pyload: { raws: RAWS.pyload, map: pyload.mapPyStatus },
  rqbit: { raws: RAWS.rqbit, map: rqbit.mapRqStatus },
  rtorrent: { raws: RAWS.rtorrent, map: rtorrent.mapRtStatus },
  tribler: { raws: RAWS.tribler, map: tribler.mapTblStatus },
  flood: { raws: RAWS.flood, map: flood.mapFloodStatus },
  vuze: { raws: RAWS.transmission, map: transmission.mapTrStatus },
  utorrent: { raws: RAWS.utorrent, map: utorrent.mapUtStatus },
  hadouken: { raws: RAWS.hadouken, map: hadouken.mapHkStatus },
  downloadstation: { raws: RAWS.downloadstation, map: downloadstation.mapDsStatus },
  nzbvortex: { raws: RAWS.nzbvortex, map: nzbvortex.mapNvStatus },
  freebox: { raws: RAWS.freebox, map: freebox.mapFbxStatus },
};

describe("K2 one status list for all programs", () => {
  it("is the one list of nine statuses", () => {
    expect([...STATUSES].sort()).toEqual(
      [
        "queued",
        "downloading",
        "waiting",
        "paused",
        "checking",
        "postprocessing",
        "seeding",
        "completed",
        "failed",
      ].sort(),
    );
  });

  it("maps every raw status of every program onto that list", () => {
    for (const type of TYPES) {
      const { raws, map } = PROGRAMS[type];
      need(raws.length > 0, `no raw status of ${type}`);
      for (const raw of raws) {
        expect(STATUSES, `${type} ${raw}`).toContain(map(raw, () => undefined));
      }
    }
  });

  for (const [situation, status] of Object.entries(NAMED_BY_THE_LIST) as [Situation, Status][]) {
    it(`shows ${status} at every program for a download when ${situation}`, async () => {
      for (const type of TYPES) {
        const raw = RAW[type][situation];
        if (raw === null) {
          continue;
        }
        const { shown } = await asked(type, [raw]);
        expect(shown[0].status, type).toBe(status);
      }
    });
  }

  for (const situation of THE_SAME) {
    it(`shows the same status at every program for a download when ${situation}`, async () => {
      const types = TYPES.filter(type => RAW[type][situation] !== null);
      need(types.length > 1, `fewer than two programs know a download when ${situation}`);
      const statuses = new Map<ProgramType, ioBroker.StateValue | undefined>();
      for (const type of types) {
        const { shown } = await asked(type, [RAW[type][situation] ?? {}], HELD.has(situation));
        statuses.set(type, shown[0].status);
        expect(shown[0].status, `${type}, as at ${types[0]}`).toBe(statuses.get(types[0]));
      }
    });
  }
});
