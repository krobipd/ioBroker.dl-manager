// Core decision D-14 (accepted 2026-11-19 18:54): the adapter supports only download programs — programs that load
// downloads themselves. What only hands downloads on to other software and loads nothing itself, a program of its own or
// a setting of other software, it does not support: it cannot be chosen in the admin and gets no device. krobi
// 2026-11-17 08:32, on Blackhole being only a folder for Sonarr and Radarr and Pneumatic handing every download to
// SABnzbd: "yes right, because they sit as it were only between pieces of software and are no downloaders themselves" ·
// 08:41: "dl-manager can remember this behaviour directly for further cases of this kind" · 2026-11-19 18:44: "only
// downloaders are supported, no pseudo programs that do something. so if blackhole really only forwards to sonarr, then
// it is sonarr and there is no blackhole for anything".
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter } from "../lib/core/manager";
import { pickProgramForm, storedType } from "../lib/dm-forms";
import { CATALOG, type ProgramType } from "../lib/programs/catalog";
import { findProgram } from "../lib/programs/registry";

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
// nothing else answers: a program without a stand-in here loads nothing
vi.mock("../lib/core/http", async original => {
  const real = await original<{ HttpClient: new (...args: unknown[]) => object }>();
  class HttpClient extends real.HttpClient {
    request(): Promise<never> {
      return Promise.reject(new Error("no network in a guard"));
    }
  }
  return { ...real, HttpClient };
});

/** The object and state store of an instance, in memory — this guard's own copy (a guard imports no test code). */
class Memory implements ManagerAdapter {
  readonly namespace = "dl-manager.0";
  readonly objects = new Map<string, ioBroker.Object>();
  readonly states = new Map<string, ioBroker.StateValue>();
  readonly log = { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined };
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

// The programs while they load: each class answers as its program's client does, with one download, and carries the
// name of the software it stands for. Whoever tells how much of the download it has is the one that loads it.

const SIZE = 1_000_000_000;
const RATE = 2_000_000;
/** The software that told of its download while the type under test ran. */
const loadedBy = new Set<string>();
const answer = <T>(v: T): Promise<T> => Promise.resolve(v);

/** What every stand-in has beside its program's answers. */
abstract class Client {
  /** The software this class stands for, named as the adapter names the program. */
  protected abstract readonly software: string;

  /** @returns the bytes this software has loaded of its download */
  protected loaded(): number {
    loadedBy.add(this.software);
    return SIZE / 8;
  }

  reset(): void {}
  close(): void {}
}

/** JDownloader, over either transport. */
class JdTransport extends Client {
  protected readonly software = "jdownloader";

  call(path: string): Promise<unknown> {
    const running = { enabled: true, running: true };
    const answers: Record<string, unknown> = {
      "/jd/version": 50000,
      "/toolbar/getStatus": { state: "RUNNING", speed: RATE, limit: false },
      "/downloadcontroller/getCurrentState": "RUNNING",
      "/downloadsV2/queryLinks": [
        { uuid: 2, packageUUID: 1, name: "1", ...running, advancedStatus: { PluginProgress: { id: "DOWNLOAD" } } },
      ],
      "/downloadsV2/queryPackages": [
        { uuid: 1, name: "1", ...running, bytesTotal: SIZE, bytesLoaded: this.loaded(), speed: RATE },
      ],
    };
    // its event channel stays silent
    return path.startsWith("/events/") ? new Promise(() => undefined) : answer(answers[path] ?? true);
  }
}

/** qBittorrent. */
class QbClient extends Client {
  protected readonly software = "qbittorrent";
  needsLogin = false;

  get(): Promise<{ text: string; json: () => unknown }> {
    const torrents = { 1: { name: "1", state: "downloading", size: SIZE, completed: this.loaded(), dlspeed: RATE } };
    return answer({ text: "v5.3.1", json: () => ({ full_update: true, rid: 1, torrents, server_state: {} }) });
  }
}

/** Transmission — and Vuze, whose Web Remote speaks Transmission's protocol; only the type Vuze reaches a Vuze. */
class TrClient extends Client {
  protected readonly software: string;

  constructor(cfg: unknown) {
    super();
    this.software = (cfg as { type: string }).type === "vuze" ? "vuze" : "transmission";
  }

  call(method: string): Promise<Record<string, unknown>> {
    const bytes = { size_when_done: SIZE, left_until_done: SIZE - this.loaded(), rate_download: RATE };
    const progress = { percent_done: this.loaded() / SIZE, metadata_percent_complete: 1 };
    const torrent = { hash_string: "1", name: "1", status: 4, error: 0, error_string: "", ...bytes, ...progress };
    const session = { version: "4.1.5 (abc)", az_version: "5.7.6.0", download_dir: "" };
    return answer(method === "torrent_get" ? { torrents: [torrent] } : session);
  }
}

/** Deluge. */
class DlClient extends Client {
  protected readonly software = "deluge";
  readonly version = "2.2.0";

  call(method: string): Promise<unknown> {
    const bytes = { total_wanted: SIZE, total_done: this.loaded(), download_payload_rate: RATE };
    const torrent = {
      name: "1",
      state: "Downloading",
      progress: (100 * this.loaded()) / SIZE,
      message: "OK",
      ...bytes,
    };
    return answer(
      method === "web.update_ui"
        ? { connected: true, stats: {}, torrents: { 1: torrent } }
        : method === "core.get_config_values"
          ? { max_download_speed: -1, max_upload_speed: -1 }
          : false,
    );
  }
}

/** SABnzbd. */
class SabClient extends Client {
  protected readonly software = "sabnzbd";
  readonly apiKey = "key";

  call({ mode }: Record<string, string>): Promise<Record<string, unknown>> {
    const mib = (v: number): string => String(v / 1024 / 1024);
    const slot = {
      nzo_id: "1",
      filename: "1",
      status: "Downloading",
      mb: mib(SIZE),
      mbleft: mib(SIZE - this.loaded()),
    };
    return answer(
      mode === "queue"
        ? { queue: { version: "5.2.0", paused: false, slots: [slot] } }
        : { history: { slots: [], last_history_update: 1 } },
    );
  }
}

/** NZBGet. */
class NzbClient extends Client {
  protected readonly software = "nzbget";

  call(method: string): Promise<unknown> {
    const hi = { FileSizeHi: 0, RemainingSizeHi: 0, PausedSizeHi: 0 };
    const bytes = { ...hi, FileSizeLo: SIZE, RemainingSizeLo: SIZE - this.loaded(), PausedSizeLo: 0 };
    const answers: Record<string, unknown> = {
      version: "26.3",
      status: { DownloadPaused: false, DownloadRate: RATE },
      listgroups: [{ NZBID: 1, NZBName: "1", Status: "DOWNLOADING", ...bytes }],
      history: [],
    };
    return answer(answers[method] ?? true);
  }
}

/** pyLoad. */
class PyClient extends Client {
  protected readonly software = "pyload";

  get(fn: string): Promise<unknown> {
    const answers: Record<string, unknown> = {
      get_server_version: "0.5.0b3.dev102",
      status_server: { pause: false, speed: RATE },
      get_queue_data: [{ pid: 1, name: "1", links: [{ fid: 2, status: 12, size: SIZE, error: "" }] }],
      status_downloads: [{ fid: 2, bleft: SIZE - this.loaded(), speed: RATE }],
    };
    return answer(answers[fn] ?? 1);
  }
}

/** aria2. */
class AriaClient extends Client {
  protected readonly software = "aria2";

  multicall(): Promise<unknown[]> {
    const bytes = { totalLength: String(SIZE), completedLength: String(this.loaded()), downloadSpeed: String(RATE) };
    const active = [{ gid: "1", status: "active", bittorrent: { info: { name: "1" } }, ...bytes }];
    return answer([{ version: "1.37.0" }, active, [], [], {}, {}]);
  }
}

/** rqbit. */
class RqClient extends Client {
  protected readonly software = "rqbit";

  get(path: string): Promise<unknown> {
    const live = { download_speed: { mbps: RATE / 1024 / 1024 }, upload_speed: { mbps: 0 } };
    const stats = {
      state: "live",
      finished: false,
      total_bytes: SIZE,
      progress_bytes: this.loaded(),
      error: null,
      live,
    };
    return answer(
      path === "/"
        ? { version: "9.1.0" }
        : path === "/stats"
          ? live
          : { torrents: [{ info_hash: "1", name: "1", stats }] },
    );
  }

  getIfServed(): Promise<unknown> {
    return answer({ download_bps: null, upload_bps: null });
  }
}

/** rTorrent. */
class RtClient extends Client {
  protected readonly software = "rtorrent";

  call(method: string): Promise<unknown> {
    return answer(method === "system.client_version" ? "0.16.31" : 0);
  }

  multicall(): Promise<unknown[]> {
    const row = ["1", "1", 1, 1, 1, 0, 0, 0, SIZE, this.loaded(), RATE, 0, 0, 0, 0, "", "", 0, 0, ""];
    return answer([0, 0, 0, 0, [row]]);
  }
}

/** Tribler. */
class TblClient extends Client {
  protected readonly software = "tribler";

  send(_method: string, path: string): Promise<unknown> {
    const bytes = { progress: this.loaded() / SIZE, size: SIZE, speed_down: RATE };
    const answers: Record<string, unknown> = {
      "/api/versioning/versions/current": { version: "8.4.3" },
      "/api/settings": { settings: {} },
    };
    const downloads = [{ infohash: "1", name: "1", status: "DOWNLOADING", error: "", ...bytes }];
    return answer(answers[path] ?? { downloads });
  }
}

/**
 * @param loaded the bytes the software has loaded
 * @returns the row µTorrent and Hadouken list the download with
 */
function webUiRow(loaded: number): unknown[] {
  const row: unknown[] = Array.from({ length: 30 }, () => 0);
  row.splice(0, 5, "1", 129, "1", SIZE, (1000 * loaded) / SIZE);
  row[9] = RATE;
  row[18] = SIZE - loaded;
  return row;
}

/** µTorrent. */
class UtClient extends Client {
  protected readonly software = "utorrent";

  tryCall(): Promise<Record<string, unknown>> {
    return answer({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
  }

  call(query: string): Promise<Record<string, unknown>> {
    return answer(query === "list=1" ? { build: 46348, torrents: [webUiRow(this.loaded())] } : { settings: [] });
  }
}

/** Hadouken. */
class HkClient extends Client {
  protected readonly software = "hadouken";

  call(method: string): Promise<unknown> {
    const answers: Record<string, unknown> = {
      "core.getSystemInfo": { versions: { hadouken: "5.2.0" } },
      "webui.getSettings": { settings: [] },
      "webui.getProperties": { props: [{ auto_managed: true }] },
    };
    return answer(answers[method] ?? { torrents: [webUiRow(this.loaded())] });
  }
}

/** Download Station. */
class DsClient extends Client {
  protected readonly software = "downloadstation";

  call(api: string, method: string): Promise<unknown> {
    if (api === "SYNO.DownloadStation.Info") {
      return answer(method === "getinfo" ? { version_string: "4.1.2-5012", is_manager: true } : { bt_max_upload: 0 });
    }
    const additional = { transfer: { size_downloaded: this.loaded(), speed_download: RATE } };
    return answer({ tasks: [{ id: "1", title: "1", type: "bt", size: SIZE, status: "downloading", additional }] });
  }
}

/** NZBVortex. */
class NvClient extends Client {
  protected readonly software = "nzbvortex";

  get(resource: string): Promise<Record<string, unknown>> {
    const bytes = { totalDownloadSize: SIZE, downloadedSize: this.loaded(), transferedSpeed: RATE };
    const answers: Record<string, Record<string, unknown>> = {
      "app/appversion": { appversion: "3.5.0" },
      speedlimit: { speedlimit_enabled: false },
    };
    return answer(answers[resource] ?? { nzbs: [{ id: 1, uiTitle: "1", state: 1, isPaused: false, ...bytes }] });
  }
}

/** The Freebox. */
class FbxClient extends Client {
  protected readonly software = "freebox";

  apiVersion(): Promise<Record<string, unknown>> {
    return answer({ api_version: "16.0" });
  }

  call(_method: string, resource: string): Promise<unknown> {
    const bytes = { size: SIZE, rx_pct: (10_000 * this.loaded()) / SIZE, rx_bytes: this.loaded(), rx_rate: RATE };
    return answer(
      resource === "downloads/config/"
        ? { throttling: { normal: { rx_rate: 0, tx_rate: 0 } } }
        : [{ id: 1, name: "1", type: "bt", status: "downloading", error: "none", ...bytes }],
    );
  }
}

for (const [name, client] of Object.entries({
  ...{ JdTransport, QbClient, TrClient, DlClient, SabClient, NzbClient, AriaClient, PyClient, RqClient },
  ...{ RtClient, TblClient, UtClient, HkClient, DsClient, NvClient, FbxClient },
})) {
  clients.set(name, client);
}

/** What only hands downloads on, a program of its own or a setting, as a stored file could name it. */
const HANDS_ON = ["flood", "pneumatic", "blackhole", "a-program-that-hands-on", "a-setting-that-hands-on"];

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

/** What one type did in the adapter. */
interface Run {
  /** The devices in the tree. */
  devices: string[];
  /** The software that loaded. */
  loadedBy: string[];
  /** Whether that is the program the user chose, and nothing else. */
  itself: boolean;
}

/**
 * Sets a type up in the adapter's manager and asks it twice.
 *
 * @param type the type
 * @returns what it did
 */
async function run(type: string): Promise<Run> {
  const a = new Memory();
  const planned: (() => void)[] = [];
  loadedBy.clear();
  const manager = new ProgramManager(
    {
      adapter: a,
      timers: { setTimeout: (fn: () => void) => void planned.push(fn), clearTimeout: () => undefined },
      // the adapter's own lookup decides what is a program; how it is signed in to is not what this guard checks
      find: t => {
        const entry = findProgram(t);
        return entry && { ...entry, needs: [] };
      },
      problems: { report: () => undefined, forget: () => undefined },
      moveDevice: () => Promise.resolve(),
    },
    { intervalMs: 10_000, scope: "all", limit: 0 },
  );
  await manager.start([{ id: `${type}-nas`, type, name: type, host: "nas" }]);
  await settle();
  // the first query may come only after the first interval
  for (const poll of planned.splice(0)) {
    poll();
  }
  await settle();
  const devices = [...a.objects].filter(([, o]) => o.type === "device").map(([id]) => id);
  const software = [...loadedBy];
  return { devices, loadedBy: software, itself: software.length === 1 && software[0] === softwareOf(type) };
}

/**
 * @param type a type
 * @returns the software the user chose with it — a program reached through its maker's account is the same program
 */
function softwareOf(type: string): string {
  return type.replace(/-cloud$/, "");
}

/** @returns every program type a choice in the admin stores */
function offered(): string[] {
  const pick = pickProgramForm(() => undefined) as unknown as {
    items: { type: { options: { value: ProgramType }[] } };
  };
  const types = pick.items.type.options.flatMap(({ value }) =>
    (["local", "cloud"] as const).map(mode => storedType(value, { mode })),
  );
  return [...new Set(types)];
}

describe("D-14 only download programs, nothing that only hands downloads on", { timeout: 60_000 }, () => {
  it("offers in the admin only programs that load the downloads themselves", async () => {
    const types = offered();
    need(types.length > 0, "the admin offers no program");
    for (const type of types) {
      expect((await run(type)).loadedBy, `the software that loads when the user chooses ${type}`).toEqual([
        softwareOf(type),
      ]);
    }
  });

  it("gives no device to what only hands downloads on", async () => {
    const ran = new Map<string, Run>();
    for (const type of [...CATALOG.map(p => p.type), ...HANDS_ON]) {
      ran.set(type, await run(type));
    }
    need(
      [...ran.values()].some(r => r.itself && r.devices.length > 0),
      "no program loads and has a device",
    );
    const handOn = [...ran].filter(([, r]) => !r.itself);
    expect(Object.fromEntries(handOn.map(([type, r]) => [type, r.devices]))).toEqual(
      Object.fromEntries(handOn.map(([type]) => [type, []])),
    );
  });
});
