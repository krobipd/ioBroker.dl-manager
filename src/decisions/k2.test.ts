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
/** The columns µTorrent and Hadouken list a torrent with: hash, status bits, name, size, progress, …, download rate. */
const columns = vi.hoisted(() => (r: Record<string, unknown>) => [
  r.hash,
  r.bits,
  r.name,
  r.size ?? 100,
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
  /** The next polls, none of them run. */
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

/**
 * Asks a program once, through its own driver.
 *
 * @param type the program
 * @param row its one download, in the program's own words
 * @param held whether the program's own pause holds
 * @returns the status the object tree shows for the download
 */
async function asked(type: ProgramType, row: Row, held: boolean): Promise<ioBroker.StateValue | undefined> {
  program.rows = [{ ...NAMED[type](1), ...row }];
  program.held = held;
  const { a, manager } = instance(findProgram);
  const account = { username: "me@example.com", device: "Cellar", deviceId: "aaaa1111" };
  await manager.start([{ id: "p", type, name: "P", host: "192.0.2.1", password: "pw", apiKey: "key", ...account }]);
  await settle();
  need(a.states.get("dl-manager.0.p.online") === true, `${type} did not answer: ${a.lines.join(" | ")}`);
  const status = [...a.states.keys()].filter(id => /^dl-manager\.0\.p\..+\.status$/.test(id));
  need(status.length === 1, `${type} shows ${status.length} downloads instead of one`);
  return a.states.get(status[0]);
}

/** The words of the list. */
const NINE = [
  "queued",
  "downloading",
  "waiting",
  "paused",
  "checking",
  "postprocessing",
  "seeding",
  "completed",
  "failed",
] as const satisfies readonly Status[];
/** What a download can be doing where the list's own word says it — and that word, whatever the program. */
const NAMED_BY_THE_LIST = {
  "loads, bytes come in": "downloading",
  "its files are checked": "checking",
  "waits for its turn": "queued",
  "the user stopped it": "paused",
  "is repaired": "postprocessing",
  "is unpacked": "postprocessing",
  "it is given to others": "seeding",
  "it is finished": "completed",
  "it failed": "failed",
} as const satisfies Record<string, Status>;
/** What a download can be doing besides: which word it shows is not decided here, only that it is one for all programs. */
const THE_SAME = [
  "its loading starts",
  "loads, nothing comes in",
  "waits because the file host makes it wait",
  "waits for the user",
  "waits until the program tries again",
  "finds out what there is to load",
  "waits for the check of its files",
  "gets its space on the disk",
  "the program does not say what it does",
  "the program's own pause holds it",
  "it was loading when the program's own pause came",
  "waits for its turn to be given to others",
  "it is stopped and everything is loaded",
  "waits for the work after the download",
  "is verified after the download",
  "its files are moved",
  "the last work after the download",
] as const;
type Situation = keyof typeof NAMED_BY_THE_LIST | (typeof THE_SAME)[number];
/** The situations of a program whose own pause holds. */
const HELD: ReadonlySet<Situation> = new Set<Situation>([
  "the program's own pause holds it",
  "it was loading when the program's own pause came",
]);

/** The raw statuses of one program in one situation, each with a download in it as the program lists it. */
type Raws = Readonly<Record<string, Row>>;
type Program = Readonly<Partial<Record<Situation, Raws>>>;
/**
 * @param row a download in the raw status, as the program lists it
 * @param raws the raw statuses
 * @returns each raw status with its download
 */
const each = <T extends string | number>(row: (raw: T) => Row, ...raws: T[]): Raws =>
  Object.fromEntries(raws.map(raw => [String(raw), row(raw)]));

const jdFinal = (id: string): Row => ({ advancedStatus: { FinalLinkState: { id: id.split(":")[1] } } });
const jdDone = (id: string): Row => ({ finished: true, ...jdFinal(id) });
const jdTask = (id: string): Row => ({ running: true, advancedStatus: { PluginProgress: { id: id.split(":")[1] } } });
const jdArchive = (id: string): Row => ({
  finished: true,
  advancedStatus: { FinalLinkState: { id: "FINISHED" }, ExtractionStatus: { id: id.split(":")[1] } },
});
const JD: Program = {
  "loads, bytes come in": each(jdTask, "PluginProgress:DOWNLOAD"),
  "its loading starts": { "running:true": { running: true } },
  // the plugin of the file host waits: a time of its own or the gap between two starts (PluginForHost.java `sleep`,
  // `waitForNextStartAllowed`), or until the service has the file on its own server (plugins/hoster/ RapidsPl.java,
  // AllDebridCom.java, LinkSnappyCom.java, HighWayCore.java, FakirdebridNet.java)
  "waits because the file host makes it wait": each(jdTask, "PluginProgress:WAIT"),
  "waits for the user": each(jdTask, "PluginProgress:CAPTCHA", "PluginProgress:USERIO"),
  "waits until the program tries again": {
    "ConditionalSkipReason:WaitingSkipReason": {
      advancedStatus: { ConditionalSkipReason: { id: "WaitingSkipReason" } },
    },
  },
  "waits for its turn": { none: {} },
  "the user stopped it": { "enabled:false": { enabled: undefined } },
  "the program's own pause holds it": { "none, held": {} },
  // JDownloader checks the hash of a file once it is loaded (HTTPDownloader.java), MEGA's decryption comes then too
  "is verified after the download": each(jdTask, "PluginProgress:HASH"),
  "is unpacked": {
    ...each(jdTask, "PluginProgress:EXTRACTION", "PluginProgress:DECRYPTING"),
    ...each(jdArchive, "ExtractionStatus:RUNNING"),
  },
  "its files are moved": each(jdTask, "PluginProgress:MOVE_FILE"),
  "the last work after the download": each(
    jdTask,
    "PluginProgress:FFMPEG",
    "PluginProgress:FLV_FIXER",
    "PluginProgress:CONVERT",
  ),
  "it is finished": {
    ...each(jdDone, "FinalLinkState:FINISHED", "FinalLinkState:FINISHED_MIRROR", "FinalLinkState:FINISHED_SHA256"),
    ...each(jdArchive, "ExtractionStatus:SUCCESSFUL"),
  },
  "it failed": {
    ...each(
      jdFinal,
      "FinalLinkState:FAILED",
      "FinalLinkState:FAILED_CRC32",
      "FinalLinkState:OFFLINE",
      "FinalLinkState:PLUGIN_DEFECT",
    ),
    ...each(jdArchive, "ExtractionStatus:ERROR_PW", "ExtractionStatus:ERROR_CRC"),
  },
};

/**
 * `<status>:<error>:<what is left of it>` — errors 1 and 2 are a tracker's and stop nothing.
 *
 * @param raw the raw status
 */
const tr = (raw: string): Row => {
  const [status, error, detail] = raw.split(":");
  return {
    status: Number(status),
    error: Number(error),
    error_string: error === "0" ? "" : "Told by the program",
    left_until_done: detail === "done" ? 0 : 75,
    percent_done: detail === "done" ? 1 : 0.25,
    rate_download: detail === "left" ? 10 : 0,
    metadata_percent_complete: detail === "metadata" ? 0 : 1,
  };
};
const TR: Program = {
  "loads, bytes come in": each(tr, "4:0:left", "4:1:left", "4:2:left"),
  "loads, nothing comes in": each(tr, "4:0:stalled"),
  "finds out what there is to load": each(tr, "4:0:metadata"),
  "waits for the check of its files": each(tr, "1:0:left"),
  "its files are checked": each(tr, "2:0:left"),
  "waits for its turn": each(tr, "3:0:left"),
  "the user stopped it": each(tr, "0:0:left", "0:2:left"),
  "waits for its turn to be given to others": each(tr, "5:0:done"),
  "it is given to others": each(tr, "6:0:done", "6:2:done"),
  "it is stopped and everything is loaded": each(tr, "0:0:done", "0:2:done"),
  "it failed": each(tr, "4:3:left", "0:3:done"),
};

/**
 * qBittorrent keeps `forcedDL` for a forced torrent that gets nothing.
 *
 * @param raw the raw status
 */
const qb = (raw: string): Row => ({ state: raw.split(":")[0], dlspeed: /DL:0$|stalled/.test(raw) ? 0 : 10 });
const dl = (raw: string): Row => {
  const [state, detail] = raw.split(":");
  const done = detail === "done";
  return {
    state,
    progress: done ? 100 : 25,
    total_wanted: detail === "metadata" ? 0 : 100,
    total_done: done ? 100 : 25,
    download_payload_rate: detail === undefined ? 10 : 0,
  };
};
/**
 * `q:` stands in SABnzbd's queue, `h:` in its history.
 *
 * @param raw the raw status
 */
const sab = (raw: string): Row =>
  raw.startsWith("q:") ? { status: raw.slice(2) } : { status: raw.slice(2), past: true, loaded: true };
/**
 * `q:` stands in NZBGet's groups, `h:` in its history.
 *
 * @param raw the raw status
 */
const nzb = (raw: string): Row => ({ Status: raw.slice(2).split(":")[0], past: raw.startsWith("h:") });
const aria = (status: string, more: Row = {}): Row => ({
  status,
  totalLength: "100",
  completedLength: "25",
  downloadSpeed: "10",
  ...more,
});
const seeds: Row = { completedLength: "100", seeder: "true" };
const py = (status: number): Row => ({ status });
const rq = (raw: string): Row => {
  const [state, detail] = raw.split(":");
  const live = { download_speed: { mbps: detail === "left" ? 1 : 0 } };
  return { state, finished: detail === "done", error: state === "error" ? "Disk full" : null, live };
};
/**
 * `<where>:<detail>` — rTorrent tells where a torrent stands in three flags.
 *
 * @param raw the raw status
 */
const rt = (raw: string): Row => {
  const [where, detail] = raw.split(":");
  return {
    open: where === "closed" ? 0 : 1,
    state: where === "closed" || where === "stopped" ? 0 : 1,
    active: where === "active" ? 1 : 0,
    complete: detail === "done" ? 1 : 0,
    down: detail === "left" ? 10 : 0,
    message: detail === "error" ? "Disk full" : "",
    // rTorrent names a magnet without its metadata after its hash
    ...(detail === "metadata" ? { hash: "AB", name: "AB.meta" } : {}),
  };
};
const tbl = (raw: string): Row => {
  const [status, detail] = raw.split(":");
  return { status, progress: detail === "done" ? 1 : 0.25, speed_down: detail === "idle" ? 0 : 10 };
};
const ds = (status: string, more: Row = {}, loaded = 25, speed = 10): Row => ({
  status,
  size: 100,
  additional: { transfer: { size_downloaded: loaded, speed_download: speed } },
  ...more,
});
const nv = (state: string): Row => ({ state: Number(state), isPaused: false });
const fbx = (status: string, more: Row = {}): Row => ({ status, size: 100, rx_pct: 2500, rx_rate: 10, ...more });

/**
 * Every raw status of every program, each in the one situation it stands for — with a download in it, as the program's
 * own answer lists it. A type without its program fails the type check.
 */
const RAWS: Readonly<Record<ProgramType, Program>> = {
  jdownloader: JD,
  "jdownloader-cloud": JD,
  qbittorrent: {
    "loads, bytes come in": each(qb, "downloading", "forcedDL"),
    "loads, nothing comes in": each(qb, "stalledDL", "forcedDL:0"),
    "finds out what there is to load": each(qb, "metaDL", "forcedMetaDL"),
    "its files are checked": each(qb, "checkingDL", "checkingUP", "checkingResumeData"),
    "gets its space on the disk": each(qb, "allocating"),
    "waits for its turn": each(qb, "queuedDL"),
    "the program does not say what it does": each(qb, "unknown"),
    "the user stopped it": each(qb, "stoppedDL", "pausedDL"),
    "the program's own pause holds it": { "stalledDL, held": { state: "stalledDL" } },
    "it was loading when the program's own pause came": { "downloading, held": { state: "downloading" } },
    "its files are moved": each(qb, "moving"),
    "it is given to others": each(qb, "uploading", "stalledUP", "forcedUP"),
    "waits for its turn to be given to others": each(qb, "queuedUP"),
    "it is stopped and everything is loaded": each(qb, "stoppedUP", "pausedUP"),
    "it failed": each(qb, "error", "missingFiles"),
  },
  transmission: TR,
  vuze: TR,
  deluge: {
    "loads, bytes come in": each(dl, "Downloading"),
    "loads, nothing comes in": each(dl, "Downloading:idle"),
    "finds out what there is to load": each(dl, "Downloading:metadata"),
    "its files are checked": each(dl, "Checking"),
    "gets its space on the disk": each(dl, "Allocating"),
    "waits for its turn": each(dl, "Queued"),
    "the user stopped it": each(dl, "Paused"),
    "the program's own pause holds it": { "Paused, held": dl("Paused") },
    "its files are moved": each(dl, "Moving"),
    "it is given to others": each(dl, "Seeding"),
    "waits for its turn to be given to others": each(dl, "Queued:done"),
    "it is stopped and everything is loaded": each(dl, "Paused:done"),
    "it failed": each(dl, "Error"),
  },
  sabnzbd: {
    // Fetching: SABnzbd loads the repair blocks a job still needs
    "loads, bytes come in": each(sab, "q:Downloading", "q:Fetching"),
    "finds out what there is to load": each(sab, "q:Grabbing"),
    "its files are checked": each(sab, "q:Checking"),
    "waits for its turn": each(sab, "q:Queued"),
    "the user stopped it": each(sab, "q:Paused"),
    // a job that waits under the user's pause is `Queued` (api.py `build_queue`)
    "the program's own pause holds it": { "q:Queued, held": sab("q:Queued") },
    "waits for the work after the download": each(sab, "h:Queued"),
    "is verified after the download": each(sab, "h:QuickCheck", "h:Verifying"),
    "is repaired": each(sab, "h:Repairing", "h:Fetching"),
    "is unpacked": each(sab, "h:Extracting"),
    "its files are moved": each(sab, "h:Moving"),
    "the last work after the download": each(sab, "h:Running"),
    "it is finished": each(sab, "h:Completed"),
    "it failed": each(sab, "h:Failed"),
  },
  nzbget: {
    "loads, bytes come in": each(nzb, "q:DOWNLOADING"),
    "finds out what there is to load": each(nzb, "q:FETCHING"),
    "waits for its turn": each(nzb, "q:QUEUED"),
    "the user stopped it": each(nzb, "q:PAUSED"),
    "the program's own pause holds it": { "q:QUEUED, held": nzb("q:QUEUED") },
    "it was loading when the program's own pause came": each(nzb, "q:DOWNLOADING:globalPause"),
    "waits for the work after the download": each(nzb, "q:PP_QUEUED", "q:QS_QUEUED"),
    "is verified after the download": each(nzb, "q:LOADING_PARS", "q:VERIFYING_SOURCES", "q:VERIFYING_REPAIRED"),
    "is repaired": each(nzb, "q:REPAIRING"),
    "is unpacked": each(nzb, "q:UNPACKING"),
    "its files are moved": each(nzb, "q:MOVING"),
    "the last work after the download": each(
      nzb,
      "q:RENAMING",
      "q:POST_UNPACK_RENAMING",
      "q:POST_DOWNLOAD_RENAMING",
      "q:EXECUTING_SCRIPT",
      "q:QS_EXECUTING",
      "q:PP_FINISHED",
    ),
    "it is finished": each(
      nzb,
      "h:SUCCESS/ALL",
      "h:SUCCESS/UNPACK",
      "h:SUCCESS/PAR",
      "h:SUCCESS/HEALTH",
      "h:SUCCESS/GOOD",
      "h:SUCCESS/MARK",
    ),
    "it failed": each(
      nzb,
      "h:FAILURE/PAR",
      "h:FAILURE/UNPACK",
      "h:FAILURE/MOVE",
      "h:FAILURE/SCAN",
      "h:FAILURE/BAD",
      "h:FAILURE/HEALTH",
      "h:FAILURE/FETCH",
      "h:FAILURE/INTERNAL_ERROR",
    ),
  },
  aria2: {
    "loads, bytes come in": each(aria, "active"),
    "loads, nothing comes in": { "active:0": aria("active", { downloadSpeed: "0" }) },
    "finds out what there is to load": { "active:metadata": aria("active", { bittorrent: {}, downloadSpeed: "0" }) },
    "its files are checked": { "active:check": aria("active", { verifiedLength: "1024", downloadSpeed: "0" }) },
    "waits for its turn": each(aria, "waiting"),
    "the user stopped it": each(aria, "paused"),
    "it is given to others": { "active:seed": aria("active", seeds) },
    "waits for its turn to be given to others": { "waiting:seed": aria("waiting", seeds) },
    "it is stopped and everything is loaded": { "paused:seed": aria("paused", seeds) },
    "it is finished": { complete: aria("complete", { completedLength: "100" }) },
    "it failed": { error: aria("error", { errorMessage: "Disk full" }) },
  },
  pyload: {
    "loads, bytes come in": each(py, 12),
    "its loading starts": each(py, 7),
    // `waiting`: the plugin of the file host waits a set time (plugins/base/hoster.py `wait`) — the host's waiting time
    // and also the break before the plugin tries again (`retry`, `retry_captcha`); at XDCC it waits for the bot that has
    // the file (plugins/downloaders/XDCC.py)
    "waits because the file host makes it wait": each(py, 5),
    "waits until the program tries again": each(py, 6),
    "finds out what there is to load": each(py, 10),
    "waits for its turn": each(py, 2, 3),
    // 11 is a word of the plugin's own, 14 is pyLoad's `unknown`
    "the program does not say what it does": each(py, 11, 14),
    "the user stopped it": each(py, 9),
    "the program's own pause holds it": { "3, held": py(3) },
    "the last work after the download": each(py, 13),
    "it is finished": each(py, 0),
    "it failed": each(py, 1, 8),
  },
  rqbit: {
    "loads, bytes come in": each(rq, "live:left"),
    "loads, nothing comes in": each(rq, "live:stalled"),
    "its files are checked": each(rq, "initializing:left", "initializing:done"),
    "the user stopped it": each(rq, "paused:left"),
    "it is given to others": each(rq, "live:done"),
    "it is stopped and everything is loaded": each(rq, "paused:done"),
    "it failed": each(rq, "error:left", "error:done"),
  },
  rtorrent: {
    "loads, bytes come in": each(rt, "active:left"),
    "loads, nothing comes in": each(rt, "active:stalled"),
    "finds out what there is to load": each(rt, "active:metadata"),
    "its files are checked": { checking: { state: 1, checks: 1 }, hashing: { state: 1, hashing: 1 } },
    "the user stopped it": each(rt, "paused:left", "stopped:left", "closed:left"),
    "it is given to others": each(rt, "active:done"),
    "it is stopped and everything is loaded": each(rt, "paused:done", "stopped:done", "closed:done"),
    "it failed": each(rt, "stopped:error", "closed:error"),
  },
  tribler: {
    "loads, bytes come in": each(tbl, "DOWNLOADING"),
    "loads, nothing comes in": each(tbl, "DOWNLOADING:idle"),
    "finds out what there is to load": each(tbl, "METADATA"),
    "waits for the check of its files": each(tbl, "WAITING_FOR_HASHCHECK"),
    "its files are checked": each(tbl, "HASHCHECKING"),
    "gets its space on the disk": each(tbl, "ALLOCATING_DISKSPACE"),
    "waits for its turn": each(tbl, "QUEUED"),
    "the user stopped it": each(tbl, "STOPPED"),
    "its files are moved": each(tbl, "MOVING"),
    "it is given to others": { SEEDING: tbl("SEEDING:done") },
    "waits for its turn to be given to others": each(tbl, "QUEUED:done"),
    "it is stopped and everything is loaded": each(tbl, "STOPPED:done"),
    "it failed": each(tbl, "STOPPED_ON_ERROR"),
  },
  utorrent: {
    "loads, bytes come in": { Status_Down: { bits: 129, down: 10 } },
    "loads, nothing comes in": { "Status_Down:idle": { bits: 129 } },
    "finds out what there is to load": { "Status_Down:metadata": { bits: 129, size: 0 } },
    "its files are checked": { Status_Checking: { bits: 130 } },
    "waits for its turn": { Status_Queued_Down: { bits: 192 } },
    // after "Stop" µTorrent reports an unfinished torrent neither started nor paused: 136 = loaded + checked, "Stopped"
    // (test/fixtures/utorrent/3.3.0.30470/all-stopped/list.json)
    "the user stopped it": { Status_Paused: { bits: 160 }, Status_Incomplete: { bits: 128 } },
    "it is given to others": { Status_Up: { bits: 129, progress: 1000 } },
    "waits for its turn to be given to others": { Status_Queued_Up: { bits: 192, progress: 1000 } },
    "it is stopped and everything is loaded": {
      "Status_Paused:done": { bits: 160, progress: 1000 },
      Status_Completed: { bits: 128, progress: 1000 },
    },
    "it failed": { Status_Error: { bits: 144 } },
  },
  hadouken: {
    "loads, bytes come in": { Status_Down: { bits: 129, down: 10 } },
    "loads, nothing comes in": { "Status_Down:idle": { bits: 129 } },
    "finds out what there is to load": { "Status_Down:metadata": { bits: 129, size: -1 } },
    "its files are checked": { Status_Checking: { bits: 131 } },
    "waits for its turn": { Status_Queued_Down: { bits: 192 } },
    "the user stopped it": { Status_Paused: { bits: 160 } },
    "it is given to others": { Status_Up: { bits: 129, progress: 1000 } },
    "waits for its turn to be given to others": { Status_Queued_Up: { bits: 192, progress: 1000 } },
    "it is stopped and everything is loaded": { "Status_Paused:done": { bits: 160, progress: 1000 } },
    "it failed": { Status_Error: { bits: 176 } },
  },
  downloadstation: {
    "loads, bytes come in": each(ds, "downloading"),
    "loads, nothing comes in": {
      "downloading:idle": ds("downloading", {}, 25, 0),
    },
    // a status of the task list (Download Station Web API guide, appendix A); what a file host makes a task wait is the
    // number of seconds its module returns (Developer Guide to File Hosting Module, `DOWNLOAD_COUNT`)
    "waits because the file host makes it wait": {
      filehosting_waiting: ds("filehosting_waiting", { type: "http" }, 25, 0),
    },
    "finds out what there is to load": { "downloading:metadata": ds("downloading", { size: 0 }, 0, 0) },
    "its files are checked": each(ds, "hash_checking"),
    "waits for its turn": each(ds, "waiting"),
    "the user stopped it": each(ds, "paused"),
    "is unpacked": each(ds, "extracting"),
    "the last work after the download": each(ds, "finishing"),
    "it is given to others": each(ds, "seeding"),
    "it is stopped and everything is loaded": { "paused:done": ds("paused", {}, 100) },
    "it is finished": each(ds, "finished"),
    "it failed": each(ds, "error"),
  },
  // NZBVortex' documentation names its states by number
  nzbvortex: {
    // 2 and 3: what came in is written to the disk while the rest still loads
    "loads, bytes come in": each(nv, "1", "2", "3"),
    // 5 a password
    "waits for the user": each(nv, "5"),
    "waits for its turn": each(nv, "0"),
    "the user stopped it": { paused: { state: 1, isPaused: true } },
    // 4 saved, 6 queued for it, 11 waits for the next step, 13 for the unpacking, 15 for the cleanup
    "waits for the work after the download": each(nv, "4", "6", "11", "13", "15"),
    "is verified after the download": each(nv, "8"),
    "is repaired": each(nv, "9"),
    // 10 and 12 join the parts of a file
    "is unpacked": each(nv, "10", "12", "14"),
    "its files are moved": each(nv, "18", "19"),
    // 16 cleans up, 17 has cleaned up
    "the last work after the download": each(nv, "16", "17"),
    "it is finished": each(nv, "20"),
    "it failed": each(nv, "21", "22", "23", "24"),
  },
  freebox: {
    "loads, bytes come in": each(fbx, "downloading"),
    "its loading starts": { starting: fbx("starting", { rx_rate: 0 }) },
    "loads, nothing comes in": { "downloading:idle": fbx("downloading", { rx_rate: 0 }) },
    "finds out what there is to load": { "downloading:metadata": fbx("downloading", { size: 0, rx_rate: 0 }) },
    "its files are checked": each(fbx, "checking"),
    // retry: started again, it stands in the queue
    "waits for its turn": each(fbx, "queued", "retry"),
    "the user stopped it": each(fbx, "stopped", "stopping"),
    "is verified after the download": { "checking:nzb": fbx("checking", { type: "nzb", rx_pct: 10_000 }) },
    "is repaired": { repairing: fbx("repairing", { type: "nzb", rx_pct: 10_000 }) },
    "is unpacked": { extracting: fbx("extracting", { type: "nzb", rx_pct: 10_000 }) },
    "it is given to others": { seeding: fbx("seeding", { rx_pct: 10_000 }) },
    "it is stopped and everything is loaded": { "stopped:done": fbx("stopped", { rx_pct: 10_000 }) },
    "it is finished": { done: fbx("done", { rx_pct: 10_000 }) },
    "it failed": { error: fbx("error", { error: "disk_full" }) },
  },
};
const TYPES = Object.keys(RAWS) as ProgramType[];

/**
 * The rule leaves its word open: raw statuses no other program has a like of, and the rule does not say what they stand
 * for; and raw statuses that only resemble another one and that the rule equates with none — skipped, held back on
 * purpose, no connection yet. Which word of the list they show is checked beside the programs (`map.test.ts`).
 */
const LEFT_OPEN: Readonly<Partial<Record<ProgramType, Raws>>> = {
  // a text in the user's language, no status of its own; and a link JDownloader itself leaves out, for want of an account
  // or a captcha for example (DownloadWatchDog.java `setSkipReason`)
  jdownloader: { "status-text-only:Fertig": { status: "Fertig" }, "skipped:true": { skipped: true } },
  "jdownloader-cloud": { "status-text-only:Fertig": { status: "Fertig" }, "skipped:true": { skipped: true } },
  // Propagating: SABnzbd holds the job back for the propagation delay the user set (api.py `propagation_delay_left`);
  // Idle: its word for a queue that loads nothing (api.py `build_queue`)
  sabnzbd: each(sab, "q:Propagating", "q:Idle"),
  // `skipped`: pyLoad left the file out (core/threads/download_thread.py `Skip`)
  pyload: each(py, 4),
  // the anonymous circuits or the DHT are not ready yet (downloads_endpoint.py `_get_extended_status`)
  tribler: each(tbl, "LOADING", "CIRCUITS", "EXIT_NODES"),
  // what came of the download is there, with something the program warns of
  nzbget: each(
    nzb,
    "h:WARNING/SPACE",
    "h:WARNING/PASSWORD",
    "h:WARNING/DAMAGED",
    "h:WARNING/REPAIRABLE",
    "h:WARNING/HEALTH",
    "h:WARNING/SKIPPED",
    "h:WARNING/SCRIPT",
  ),
  // the user starts the work after the download
  nzbvortex: each(nv, "7"),
};

/** The raw statuses the adapter reads of each program, in its own words. */
const READ: Readonly<Record<ProgramType, readonly (readonly [string | number, Status])[]>> = {
  jdownloader: jdownloader.statusTable,
  "jdownloader-cloud": jdownloader.statusTable,
  qbittorrent: qbittorrent.statusTable,
  transmission: transmission.statusTable,
  deluge: deluge.statusTable,
  sabnzbd: sabnzbd.statusTable,
  nzbget: nzbget.statusTable,
  aria2: aria2.statusTable,
  pyload: pyload.statusTable,
  rqbit: rqbit.statusTable,
  rtorrent: rtorrent.statusTable,
  tribler: tribler.statusTable,
  vuze: transmission.statusTable,
  utorrent: utorrent.statusTable,
  hadouken: hadouken.statusTable,
  downloadstation: downloadstation.statusTable,
  nzbvortex: nzbvortex.statusTable,
  freebox: freebox.statusTable,
};

/**
 * @param situation what the downloads are doing
 * @returns the status every program shows for each of its raw statuses in this situation, by program and raw status
 */
async function wordsFor(situation: Situation): Promise<Map<string, ioBroker.StateValue | undefined>> {
  const words = new Map<string, ioBroker.StateValue | undefined>();
  const types = TYPES.filter(type => RAWS[type][situation] !== undefined);
  need(types.length > 1, `fewer than two programs know a download when ${situation}`);
  for (const type of types) {
    // each raw status is a poll of its own: SABnzbd loads one job at a time, the others wait beside it
    for (const [raw, row] of Object.entries(RAWS[type][situation] ?? {})) {
      words.set(`${type} ${raw}`, await asked(type, row, HELD.has(situation)));
    }
  }
  return words;
}

describe("K2 one status list for all programs", { timeout: 60_000 }, () => {
  it("is the one list of nine statuses", () => {
    expect([...STATUSES].sort()).toEqual([...NINE].sort());
  });

  it("gives every raw status the adapter reads of a program a word of the list", () => {
    for (const type of TYPES) {
      const placed = [...Object.values(RAWS[type]), LEFT_OPEN[type] ?? {}].flatMap(raws => Object.keys(raws));
      need(new Set(placed).size === placed.length, `${type} has a raw status in two situations`);
      need(READ[type].length > 0, `no raw status of ${type}`);
      for (const [raw, word] of READ[type]) {
        expect(NINE, `${type} ${raw}`).toContain(word);
      }
    }
  });

  for (const [situation, status] of Object.entries(NAMED_BY_THE_LIST) as [Situation, Status][]) {
    it(`shows ${status} at every program for a download when ${situation}`, async () => {
      for (const [at, word] of await wordsFor(situation)) {
        expect(word, at).toBe(status);
      }
    });
  }

  for (const situation of THE_SAME) {
    it(`shows the same status at every program for a download when ${situation}`, async () => {
      const words = [...(await wordsFor(situation))];
      const [first, word] = words[0];
      for (const [at, other] of words) {
        expect(other, `${at}, as ${first}`).toBe(word);
      }
      expect(NINE, situation).toContain(word);
    });
  }

  describe("the rule leaves its word open", () => {
    for (const type of TYPES) {
      for (const [raw, row] of Object.entries(LEFT_OPEN[type] ?? {})) {
        it(`shows a word of the list at ${type} for ${raw}`, async () => {
          expect(NINE).toContain(await asked(type, row, false));
        });
      }
    }
  });
});
