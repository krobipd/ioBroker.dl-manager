// Core decision D-04 (accepted 2026-11-19, page version 13): every download has a datapoint of its own to remove it.
// Removing takes the download out of the program's list. Whether its files are deleted too, a switch in the admin
// decides, "Also delete the files when removing". The question exists in general or for each program on its own: while
// it is on in general, no program can choose; while it is off in general, each program chooses. Deleted is everything
// the program loaded to disk for this download: of a finished download the finished files, of an aborted or failed one
// what was loaded until then. The datapoints are not part of it, the other switch settles them. After the update and on
// a new installation the switch is off, in general and at every program. This holds for every download.
// krobi 2026-09-28 21:52: "just build in a datapoint for deleting, like in the parcel adapter — it only deletes the
// datapoint, at most the api can delete the download from the list through it" · 2026-11-19 18:44: "on removing
// downloads, every downloader gets an option in the admin whether downloads are deleted directly from the program — and
// there is a general setting that overrules the individual ones — done, holds for ALL downloads" · 18:51: "we already
// have a switch that deletes or keeps the datapoints. I meant the topic of deleting the files, that is what it was
// about" · 18:57: "important for d04, there are no 2 switches, there is one general switch — when deleting downloads
// also delete the real data (or similar), that is switched on or off. this question exists for every downloader on its
// own or in general. if general is on, one cannot choose individually. general off first, then one can choose
// individually." · 19:35: "Yes right" (on: deleted is everything the program loaded for the download) · 19:47: "Off"
// (on: how the switch stands after the update and on a new installation). Where removing a download cannot reach this
// result at its program, core decision D-13 takes its remove datapoint away: this guard holds sentence 1 for every
// download whose removal reaches it. "Out of the program's list" means every list of the program the adapter reads its
// downloads from: aria2's results, NZBGet's and SABnzbd's history too.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { ProgramDriver, ProgramEntry } from "../lib/core/model";
import {
  dialogType,
  emptyForm,
  formFromData,
  formToRow,
  programForm,
  rowToForm,
  storedType,
  type DialogType,
  type FormContext,
} from "../lib/dm-forms";
import { removeObject, type RemovalAdapter } from "../lib/object-removal";
import { CATALOG, type ProgramInfo, type ProgramType } from "../lib/programs/catalog";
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

/** A download as the program's own answer lists it. */
type Entry = Record<string, unknown>;
/** What stands behind the clients of the programs with one list: their downloads, and every command they were sent. */
const program = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  sent: [] as { method: string; params: unknown }[],
  // `reads` answers the questions of a poll; every other call is a command: recorded, answered with `done`
  ask<T>(reads: Record<string, unknown>, method: string, params: unknown, done: unknown): Promise<T> {
    if (method in reads) {
      return Promise.resolve(reads[method] as T);
    }
    this.sent.push({ method, params });
    return Promise.resolve(done as T);
  },
}));
/** A download on {@link shelf}: the program's list it stands in, and how the program lists it. */
interface Shelved {
  list: string;
  row: Entry;
  /** The program lists it as deleted. */
  deleted?: boolean;
}
/** The downloads of a program with more than one list, and what it did with the files of those it lists no more. */
const shelf = vi.hoisted(() => ({
  all: new Map<string, Shelved>(),
  /** The downloads whose files the program deleted. */
  erased: new Set<string>(),
  in(list: string): Shelved[] {
    return [...this.all.values()].filter(d => d.list === list);
  },
  move(from: string, key: string, to: string | null, erase: boolean): void {
    const d = this.all.get(key);
    if (d?.list !== from) {
      return;
    }
    if (erase) {
      this.erased.add(key);
    }
    if (to === null) {
      this.all.delete(key);
    } else {
      this.all.set(key, { ...d, list: to, deleted: true });
    }
  },
}));
/** JDownloader's method list, the adapter's own — loaded with its client, judging both stand-in transports. */
const jd = vi.hoisted(() => ({ check: undefined as ((path: string, params: readonly unknown[]) => void) | undefined }));

// adapter-core's I18n needs a running adapter; a text is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

// Each program's client is replaced by one that lists the downloads as the program does and records what it is sent —
// this guard checks what the driver asks the program, not the wire.
vi.mock("../lib/programs/qbittorrent/client", () => ({
  QbClient: class {
    needsLogin = false;
    get(path: string): Promise<{ text: string; json: () => unknown }> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.name, r]));
      const all = { full_update: true, rid: 1, torrents, server_state: {} };
      return Promise.resolve({ text: path === "app/version" ? "v5.3.1" : "", json: () => all });
    }
    post(method: string, params: unknown): Promise<string> {
      return program.ask({}, method, params, "");
    }
  },
}));
vi.mock("../lib/programs/transmission/client", () => ({
  TrClient: class {
    call(method: string, params: unknown): Promise<Entry> {
      const session = { version: "4.1.5 (abc)", az_version: "5.7.6.0", download_dir: "" };
      const reads = { torrent_get: { torrents: program.rows }, session_get: session, session_stats: {} };
      return program.ask(reads, method, params, {});
    }
  },
}));
vi.mock("../lib/programs/deluge/client", () => ({
  DlClient: class {
    readonly version = "2.2.0";
    call(method: string, params: unknown): Promise<unknown> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.name, r]));
      const reads = {
        "web.update_ui": { connected: true, stats: {}, torrents },
        "core.get_config_values": {},
        "core.is_session_paused": false,
      };
      return program.ask(reads, method, params, true);
    }
  },
}));
// These three keep a removed download in another list of theirs when they are asked the wrong way: their stand-ins carry
// the removal out on {@link shelf} and answer the driver's own polls from it.
vi.mock("../lib/programs/sabnzbd/client", () => ({
  SabClient: class {
    call(params: Record<string, string>): Promise<Entry> {
      const slots = (list: string): Entry[] => shelf.in(list).map(d => d.row);
      if (params.name === "delete") {
        const status = String(shelf.all.get(params.value)?.row.status);
        // postproc.py `delete`: in the history it takes these, and passes over a job in any other status
        if (params.mode === "queue" || ["Downloading", "Queued", "Completed", "Failed"].includes(status)) {
          // api.py _api_queue_delete and _api_history_delete: del_files spares a completed job's files
          shelf.move(params.mode, params.value, null, params.del_files === "1" && status !== "Completed");
        }
      }
      return Promise.resolve(
        params.mode === "queue"
          ? { queue: { version: "5", slots: slots("queue") } }
          : { history: { slots: slots("history") } },
      );
    }
  },
}));
vi.mock("../lib/programs/nzbget/client", () => ({
  NzbClient: class {
    call(method: string, params: unknown[] = []): Promise<unknown> {
      if (method === "editqueue") {
        const [action, , [id]] = params as [string, string, number[]];
        const job = shelf.all.get(String(id));
        const row: Entry = job?.row ?? {};
        const link = row.Kind === "URL";
        // PrePostProcessor.cpp DownloadQueueUpdate: a job NZBGet post-processes stays in the queue
        const stays = !["QUEUED", "PAUSED", "DOWNLOADING", "FETCHING"].includes(String(row.Status));
        // QueueEditor.cpp EditGroup: parking keeps the files, only the final deletion leaves no history entry
        if (!stays && (action === "GroupParkDelete" || action === "GroupDelete")) {
          shelf.move("queue", String(id), "history", action === "GroupDelete");
        } else if (!stays && action === "GroupFinalDelete") {
          // UrlCoordinator.cpp DeleteQueueEntry: a link goes into the history whatever the action, unless it is fetched
          const kept = link && row.Status !== "FETCHING";
          shelf.move("queue", String(id), kept ? "history" : null, !link);
        } else if (action === "HistoryDelete") {
          // HistoryCoordinator.cpp HistoryDelete: the folder of a deleted job, or of one whose repair or unpack failed,
          // goes with its entry — a link has none
          const failed = row.ParStatus === "FAILURE" || ["FAILURE", "PASSWORD"].includes(String(row.UnpackStatus));
          shelf.move("history", String(id), null, !link && (job?.deleted || row.DeleteStatus !== "NONE" || failed));
        }
      }
      const jobs = (list: string): Entry[] =>
        shelf.in(list).map(d => (d.deleted ? { ...d.row, Status: "DELETED/MANUAL", DeleteStatus: "MANUAL" } : d.row));
      const lists: Entry = { version: "26.3", status: {}, listgroups: jobs("queue"), history: jobs("history") };
      return Promise.resolve(lists[method] ?? true);
    }
  },
}));
vi.mock("../lib/programs/aria2/client", () => ({
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
  AriaClient: class {
    multicall(calls: [string, unknown[]][]): Promise<unknown[]> {
      const rows = (...lists: string[]): Entry[] => lists.flatMap(list => shelf.in(list)).map(d => d.row);
      const answer: Entry = {
        "aria2.getVersion": { version: "1.37.0" },
        "aria2.tellActive": rows("active", "halting"),
        "aria2.tellWaiting": rows("waiting"),
        // a removed download stands there as `removed`, one that was seeding as `complete` (RequestGroupMan.cc)
        "aria2.tellStopped": shelf
          .in("results")
          .map(({ row, deleted }) => (deleted ? { ...row, status: row.seeder ? "complete" : "removed" } : row)),
      };
      const answers = calls.map(([method]) => answer[method] ?? {});
      // RequestGroupMan.cc: an active download halts first, then it stands among the results
      for (const { row } of shelf.in("halting")) {
        shelf.move("halting", String(row.gid), "results", false);
      }
      return Promise.resolve(answers);
    }
    call(method: string, params: unknown[] = []): Promise<unknown> {
      const gid = String(params[0]);
      if (method === "aria2.remove") {
        // RpcMethodImpl.cc removeDownload: one that waits or is paused is not halted first
        shelf.move("waiting", gid, "results", false);
        shelf.move("active", gid, "halting", false);
      } else if (method === "aria2.removeDownloadResult") {
        shelf.move("results", gid, null, false);
      }
      return Promise.resolve(method === "aria2.getSessionInfo" ? { sessionId: "one run" } : "OK");
    }
  },
}));
vi.mock("../lib/programs/pyload/client", () => ({
  PyClient: class {
    get(method: string): Promise<unknown> {
      const answers: Entry = {
        get_server_version: "0.5.0b3.dev102",
        status_server: { pause: false, speed: 0 },
        get_queue_data: program.rows.map(r => ({ pid: r.fid, name: r.name, links: [r] })),
        status_downloads: [],
      };
      return Promise.resolve(answers[method] ?? 0);
    }
    post(method: string, params: unknown): Promise<unknown> {
      return program.ask({}, method, params, true);
    }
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
    post(path: string, body?: unknown): Promise<unknown> {
      return program.ask({}, `POST ${path}`, body, {});
    }
  },
}));
vi.mock("../lib/programs/rtorrent/client", () => ({
  RtClient: class {
    call(method: string, ...params: unknown[]): Promise<unknown> {
      return program.ask({ "system.client_version": "0.16.31" }, method, params, 0);
    }
    multicall(): Promise<unknown[]> {
      // the driver's columns: hash, name, state, is_open, is_active, complete, hashing, is_hash_checking, size, done,
      // down, up, uploaded, ratio, …, message — a magnet without its metadata is named after its hash
      const rows = program.rows.map(r => [
        ...[r.hash, r.metadata === false ? `${String(r.hash)}.meta` : r.name],
        ...[r.state, r.open ?? 1, r.active ?? 0, r.complete ?? 0, r.hashing ?? 0, r.checks ?? 0],
        ...[100, 25, r.down ?? 0, 0, 0, 0, 0, r.message ?? "", "", 0, 0, ""],
      ]);
      return Promise.resolve([0, 0, 0, 0, rows]);
    }
  },
}));
vi.mock("../lib/programs/tribler/client", () => ({
  TblClient: class {
    send(method: string, path: string, json?: unknown): Promise<unknown> {
      const reads = {
        "GET /api/versioning/versions/current": { version: "8.4.3" },
        "GET /api/settings": { settings: {} },
        "GET /api/downloads": { downloads: program.rows },
      };
      return program.ask(reads, `${method} ${path}`, json, {});
    }
  },
}));
/** The columns µTorrent and Hadouken list a torrent with: hash, status bits, name, size, progress, …, download rate. */
const columns = vi.hoisted(() => (r: Record<string, unknown>) => [
  ...[r.hash, r.bits, r.name, r.size ?? 100, r.progress ?? 250],
  ...[0, 0, 0, 0, r.down ?? 0, 0, ""],
]);
vi.mock("../lib/programs/utorrent/client", () => ({
  UtClient: class {
    tryCall(): Promise<Entry> {
      return Promise.resolve({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
    }
    call(query: string): Promise<Entry> {
      const list = { build: 46348, torrents: program.rows.map(columns) };
      return program.ask({ "list=1": list, "action=getsettings": { settings: [] } }, query, undefined, {});
    }
  },
}));
vi.mock("../lib/programs/hadouken/client", () => ({
  HkClient: class {
    call(method: string, params: unknown): Promise<unknown> {
      const reads = {
        "core.getSystemInfo": { versions: { hadouken: "5.2.0" } },
        "webui.getSettings": { settings: [] },
        "webui.getProperties": { props: [{ auto_managed: true }] },
        "webui.list": { torrents: program.rows.map(columns) },
      };
      return program.ask(reads, method, params, null);
    }
  },
}));
vi.mock("../lib/programs/downloadstation/client", async importOriginal => ({
  ...(await importOriginal<object>()),
  DsClient: class {
    call(api: string, method: string, params: Record<string, string>): Promise<unknown> {
      const reads = {
        "SYNO.DownloadStation.Task list": { tasks: program.rows },
        "SYNO.DownloadStation.Info getinfo": { version_string: "4.1.2-5012", is_manager: true },
        "SYNO.DownloadStation.Info getconfig": { bt_max_upload: 0 },
      };
      const done = params?.id?.split(",").map(id => ({ id, error: 0 }));
      return program.ask(reads, `${api} ${method}`, params, done);
    }
    reset(): undefined {
      return undefined;
    }
  },
}));
vi.mock("../lib/programs/nzbvortex/client", () => ({
  NvClient: class {
    get(resource: string, params?: unknown): Promise<Entry> {
      const reads = {
        "app/appversion": { appversion: "3.5.0" },
        speedlimit: { speedlimit_enabled: false },
        nzb: { nzbs: program.rows },
      };
      return program.ask(reads, resource, params, { result: "ok" });
    }
    reset(): undefined {
      return undefined;
    }
  },
}));
vi.mock("../lib/programs/freebox/client", () => ({
  FbxClient: class {
    apiVersion(): Promise<Entry> {
      return Promise.resolve({ api_version: "16.0" });
    }
    call(method: string, resource: string, body?: unknown): Promise<unknown> {
      const config = { throttling: { normal: { rx_rate: 0, tx_rate: 0 } } };
      const reads = { "GET downloads/config/": config, "GET downloads/": program.rows };
      return program.ask(reads, `${method} ${resource}`, body, null);
    }
    reset(): undefined {
      return undefined;
    }
  },
}));
/** JDownloader behind either of its two ways: the adapter's own method list (checkJdCall) still judges every call. */
const JdTransport = vi.hoisted(
  () =>
    class {
      call(path: string, params: unknown[] = []): Promise<unknown> {
        if (!jd.check) {
          throw new Error("JDownloader's method list is not loaded");
        }
        jd.check(path, params);
        const own = { enabled: true, bytesTotal: 100, bytesLoaded: 25, speed: 10 };
        const reads = {
          "/jd/version": 50000,
          "/toolbar/getStatus": { state: "RUNNING", speed: 0, limit: false },
          "/downloadcontroller/getCurrentState": "RUNNING",
          "/downloadsV2/queryLinks": program.rows.map(r => ({ ...own, ...r, packageUUID: r.uuid })),
          "/downloadsV2/queryPackages": program.rows.map(r => ({ ...own, ...r })),
        };
        return program.ask(reads, path, params, null);
      }
      close(): undefined {
        return undefined;
      }
    },
);
vi.mock("../lib/programs/jdownloader/client", async importOriginal => {
  const real = await importOriginal<{ checkJdCall: (path: string, params: readonly unknown[]) => void }>();
  jd.check = real.checkJdCall;
  return { ...real, JdLocalTransport: JdTransport };
});
vi.mock("../lib/programs/jdownloader/cloud", async importOriginal => ({
  ...(await importOriginal<object>()),
  JdCloudTransport: JdTransport,
}));

/** The object and state store of an instance, in memory — this guard's own copy (a guard imports no test code). */
class Memory implements ManagerAdapter {
  readonly namespace = "dl-manager.0";
  readonly objects = new Map<string, ioBroker.Object>();
  readonly states = new Map<string, ioBroker.StateValue>();
  readonly log = {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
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
}

// an instance, nothing started yet; `opts` are the settings a case changes
function instance(find: (type: string) => ProgramEntry | undefined, opts: Partial<ManagerOptions>): Instance {
  const a = new Memory();
  const planned: (() => void)[] = [];
  const manager = new ProgramManager(
    {
      adapter: a,
      timers: { setTimeout: (fn: () => void) => void planned.push(fn), clearTimeout: () => undefined },
      find,
      problems: { report: () => undefined, forget: () => undefined },
      moveDevice: () => Promise.resolve(),
    },
    { intervalMs: 10_000, scope: "all", limit: 0, ...opts },
  );
  return { a, manager, planned };
}

/** Lets what is under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

// three more polls, one after the other: what a program ends a moment later has ended by then
async function pollAgain(own: Instance): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await settle();
    own.planned.splice(0).forEach(poll => poll());
  }
  await settle();
}

const json = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(process.cwd(), file), "utf8")) as Record<string, unknown>;
const native = (json("io-package.json").native ?? {}) as Record<string, unknown>;
const settingsPage = (json("admin/jsonConfig.json").items ?? {}) as Record<string, Record<string, unknown>>;
const de = json("admin/i18n/de.json");

/** The switch, as the rule names it. */
const SWITCH = "Beim Entfernen auch die Dateien löschen";

// the German text of a label: a text key of the settings page, or a translated text of a dialog
const german = (label: unknown): unknown =>
  de[typeof label === "string" ? label : String((label as { en?: unknown } | undefined)?.en)];

/** The settings page's switch: its setting and its field. */
const [GENERAL, generalField] = Object.entries(settingsPage).find(([, f]) => german(f.label) === SWITCH) ?? [];

/** Where a download stands when it is removed: still loading (removing aborts it), finished, or failed. */
type State = "loading" | "finished" | "failed";
const STATES: readonly State[] = ["loading", "finished", "failed"];
/**
 * Every place a download can stand at: a state, or — where the program removes it in another way there — the work after
 * the download, a link NZBGet has not made a job of yet or could not, a failed job whose folder NZBGet keeps, a task where
 * no source says what becomes of its files.
 */
type Place = State | "processing" | "link" | "failedLink" | "folderKept" | "unsure";
/** The places of a download that has loaded nothing: whether its files go is no question there. */
const LOADED_NOTHING: ReadonlySet<Place> = new Set<Place>(["link", "failedLink"]);
/** What the switch says: the files stay, or they go too. */
type Files = "keep" | "delete";
const FILES: readonly Files[] = ["keep", "delete"];

/** One request to the program. */
interface Sent {
  method: string;
  params: unknown;
}
/** What the removal asks the program with the switch off (`keep`) and on (`delete`). */
type Removal = Partial<Record<Files, readonly Sent[]>>;

// the program cannot delete the files of a download that stands at one of these places
const neverDeletes = (reason: string, ...places: Place[]): Partial<Record<Place, { delete: string }>> =>
  Object.fromEntries(places.map(at => [at, { delete: reason }]));
// the program cannot remove the download, whatever becomes of its files
const never = (reason: string): Record<Files, string> => ({ keep: reason, delete: reason });
/** Download Station, for an unfinished task. */
const DISCARDS =
  "without force_complete delete discards what the task loaded (cmeans spec delete_download, HTTP tasks)";

/**
 * What a program cannot reach when it removes a download, and why, as its own source or measurement shows it. Core
 * decision D-13 takes the remove datapoint away there: this guard checks that nothing is offered and a command from
 * outside is refused. Everything not named here has to work,
 * at `unsure` only what is offered.
 */
const CANNOT: Partial<Record<ProgramType, Partial<Record<Place, Partial<Record<Files, string>>>>>> = {
  sabnzbd: {
    processing: never(
      "delete passes over a job it post-processes, and cancel_pp stops only the first of its list (postproc.py)",
    ),
    finished: { delete: "del_files deletes a failed job's folder only (api.py _api_history_delete, database.py)" },
  },
  // HistoryDelete: HistoryCoordinator.cpp
  nzbget: {
    loading: { keep: "HistoryDelete deletes the folder of a deleted job" },
    processing: never(
      "no Group…Delete takes out a job it post-processes (PrePostProcessor.cpp DownloadQueueUpdate); PostDelete puts it " +
        "into the history, where its folder goes or stays by the step it was in",
    ),
    finished: { delete: "HistoryDelete keeps the folder of a successful job" },
    failed: { keep: "HistoryDelete deletes the folder of a failed job" },
    folderKept: {
      delete: "HistoryDelete keeps a folder unless deleted, or repair or unpack failed",
    },
  },
  aria2: neverDeletes("no method of its RPC deletes a file (RpcMethodFactory.cc)", ...STATES),
  pyload: neverDeletes(
    "delete_packages removes the list entry only (file_manager.py delete_package)",
    ...[...STATES, "processing" as const],
  ),
  rtorrent: neverDeletes("d.erase leaves the files, no other command deletes them (command_download.cc)", ...STATES),
  downloadstation: {
    loading: { keep: DISCARDS },
    finished: { delete: "delete keeps the files of a finished task (cmeans spec delete_download)" },
    failed: { keep: DISCARDS },
  },
};

const ask = (method: string, params?: unknown): readonly Sent[] => [{ method, params }];

/** The programs with more than one list. Their stand-ins carry a removal out, so what counts there is the result. */
const SHELVING = ["sabnzbd", "nzbget", "aria2"] as const;
type Shelving = (typeof SHELVING)[number];

const isShelving = (type: ProgramType): type is Shelving => (SHELVING as readonly string[]).includes(type);

// every program with one list: what takes a download out of it, with the switch off and on
function removalOf(key: string): Record<Exclude<ProgramType, Shelving>, Removal> {
  const n = Number(key);
  const jdownloader = {
    keep: ask("/downloadsV2/removeLinks", [[], [n]]),
    // cleanup with REMOVE_LINKS_AND_DELETE_FILES deletes the package's finished files and its .part files
    delete: ask("/downloadsV2/cleanup", [[], [n], "DELETE_ALL", "REMOVE_LINKS_AND_DELETE_FILES", "SELECTED"]),
  };
  const transmission = {
    keep: ask("torrent_remove", { ids: [key], delete_local_data: false }),
    delete: ask("torrent_remove", { ids: [key], delete_local_data: true }),
  };
  const dsDelete = ask("SYNO.DownloadStation.Task delete", { id: key, force_complete: "false" });
  return {
    jdownloader,
    "jdownloader-cloud": jdownloader,
    qbittorrent: {
      keep: ask("torrents/delete", { hashes: key, deleteFiles: "false" }),
      delete: ask("torrents/delete", { hashes: key, deleteFiles: "true" }),
    },
    transmission,
    vuze: transmission,
    deluge: { keep: ask("core.remove_torrent", [key, false]), delete: ask("core.remove_torrent", [key, true]) },
    pyload: { keep: ask("delete_packages", { package_ids: [n] }) },
    // forget keeps the files, delete removes them
    rqbit: { keep: ask(`POST /torrents/${key}/forget`), delete: ask(`POST /torrents/${key}/delete`) },
    rtorrent: { keep: ask("d.erase", [key]) },
    tribler: {
      keep: ask(`DELETE /api/downloads/${key}`, { remove_data: false }),
      delete: ask(`DELETE /api/downloads/${key}`, { remove_data: true }),
    },
    // remove leaves the files, removedata deletes them
    utorrent: { keep: ask(`action=remove&hash=${key}`), delete: ask(`action=removedata&hash=${key}`) },
    hadouken: { keep: ask("webui.perform", ["remove", [key]]), delete: ask("webui.perform", ["removedata", [key]]) },
    // Download Station keeps a finished task's files and discards what an unfinished one loaded
    downloadstation: { keep: dsDelete, delete: dsDelete },
    // cancel takes the NZB out of the queue and leaves its files, cancelDelete deletes them
    nzbvortex: { keep: ask(`nzb/${key}/cancel`), delete: ask(`nzb/${key}/cancelDelete`) },
    freebox: { keep: ask(`DELETE downloads/${key}`), delete: ask(`DELETE downloads/${key}/erase`) },
  };
}

/** Raw statuses of a program, each with a download in it as the program lists it. */
type Raws = Readonly<Record<string, Entry>>;
// each raw status with a download in it — several may stand in one text
const each = (entry: (raw: string) => Entry, ...raws: string[]): Raws =>
  Object.fromEntries(raws.flatMap(text => text.split(" ")).map(raw => [raw, entry(raw)]));
// the same for `<kind>:<name>`
const all = (entry: (raw: string) => Entry, told: Record<string, string>): Raws =>
  each(entry, ...Object.entries(told).flatMap(([kind, names]) => names.split(" ").map(name => `${kind}:${name}`)));

const jdIs = (raw: string): Entry => {
  const [kind, id] = raw.split(":");
  const told = { [kind]: { id } };
  if (kind === "FinalLinkState" || kind === "ExtractionStatus") {
    const advancedStatus = { FinalLinkState: { id: "FINISHED" }, ...told };
    return { finished: !/FAILED|OFFLINE|DEFECT/.test(id), advancedStatus };
  }
  return { running: kind === "PluginProgress", skipped: kind === "SkipReason", advancedStatus: told };
};
// the ids of PluginTaskID, SkipReason, FinalLinkState and ExtractionStatus.java, and the conditional reasons
const hashes = (end: string): string =>
  "CRC32 CRC32C MD5 SHA1 SHA224 SHA256 SHA384 SHA512 WHIRLPOOL".replace(/\w+/g, `${end}_$&`);
const JD: Program = {
  loading: {
    ...all(jdIs, {
      PluginProgress:
        "DOWNLOAD WAIT CAPTCHA WAIT_CAPTCHA_SLOT USERIO PLUGIN FFMPEG_INSTALLATION PHANTOMJS_INSTALLATION",
      ConditionalSkipReason:
        "WaitingSkipReason TimeOutCondition MirrorLoading WaitForAccountSkipReason WaitForAccountTrafficSkipReason " +
        "WaitWhileWaitingSkipReasonIsSet",
      SkipReason:
        "CONNECTION_UNAVAILABLE TOO_MANY_RETRIES CAPTCHA MANUAL DISK_FULL NO_ACCOUNT INVALID_DESTINATION " +
        "INVALID_DESTINATION_PERMISSION_ISSUE INVALID_DESTINATION_TOO_LONG_FILENAME INVALID_DESTINATION_TOO_LONG_PATH " +
        "FILE_EXISTS UPDATE_RESTART_REQUIRED FFMPEG_MISSING FFPROBE_MISSING PHANTOM_JS_MISSING PLUGIN_DEFECT",
    }),
    none: {},
    "enabled:false": { enabled: undefined },
    "skipped:true": { skipped: true },
    "status-text-only:Fertig": { status: "Fertig" },
  },
  processing: all(jdIs, {
    PluginProgress: "HASH EXTRACTION FFMPEG FLV_FIXER CONVERT MOVE_FILE DECRYPTING",
    ExtractionStatus: "RUNNING",
  }),
  finished: all(jdIs, {
    FinalLinkState: `FINISHED FINISHED_MIRROR ${hashes("FINISHED")}`,
    ExtractionStatus: "SUCCESSFUL NA IDLE",
  }),
  failed: all(jdIs, {
    FinalLinkState: `FAILED FAILED_EXISTS FAILED_FATAL OFFLINE PLUGIN_DEFECT ${hashes("FAILED")}`,
    ExtractionStatus: "ERROR ERROR_PW ERROR_CRC ERROR_NOT_ENOUGH_SPACE ERRROR_FILE_NOT_FOUND",
  }),
};
// `<status>:<error>:<what is left of it>`
const tr = (raw: string): Entry => {
  const [status, error, left] = raw.split(":");
  return {
    status: Number(status),
    error: Number(error),
    error_string: error === "0" ? "" : "Told by the program",
    left_until_done: left === "done" ? 0 : 75,
    percent_done: left === "done" ? 1 : 0.25,
    rate_download: left === "left" ? 10 : 0,
    metadata_percent_complete: left === "metadata" ? 0 : 1,
  };
};
const TR: Program = {
  loading: each(tr, "4:0:left 4:1:left 4:2:left 4:0:stalled 4:0:metadata 0:0:left 0:2:left 1:0:left 2:0:left 3:0:left"),
  finished: each(tr, "0:0:done", "0:2:done", "5:0:done", "6:0:done", "6:2:done"),
  failed: each(tr, "4:3:left", "0:3:done"),
};
const qb = (state: string): Entry => ({ state, dlspeed: state.startsWith("stalled") ? 0 : 10 });
const dl = (raw: string): Entry => {
  const [state, detail] = raw.split(":");
  return {
    state,
    progress: detail === "done" ? 100 : 25,
    total_wanted: detail === "metadata" ? 0 : 100,
    total_done: detail === "done" ? 100 : 25,
    download_payload_rate: detail === undefined ? 10 : 0,
  };
};
// `q:<status>` in the queue, `h:<status>` in the history
const sab = (raw: string): Entry => ({ status: raw.slice(2) });
// `q:<status>` in the queue, `h:<status>` in the history; what a history entry says beside it decides its status text
// (DownloadInfo.cpp MakeTextStatus)
const nzb =
  (more: Entry = {}) =>
  (raw: string): Entry => ({
    Kind: "NZB",
    DeleteStatus: "NONE",
    ParStatus: "NONE",
    UnpackStatus: "NONE",
    Status: raw.slice(2).split("#")[0],
    ...more,
  });
const aria = (status: string, more: Entry = {}): Entry => ({
  ...{ status, totalLength: "100", completedLength: "25", downloadSpeed: "10" },
  ...more,
});
const seeds: Entry = { completedLength: "100", seeder: "true" };
const py = (code: string): Entry => ({ status: Number(code) });
const rq = (raw: string): Entry => {
  const [state, detail] = raw.split(":");
  const live = { download_speed: { mbps: detail === "left" ? 1 : 0 } };
  return { state, finished: detail === "done", error: state === "error" ? "Disk full" : null, live };
};
// `<where>:<detail>` — rTorrent tells where a torrent stands in three flags
const rt = (raw: string): Entry => {
  const [where, detail] = raw.split(":");
  return {
    open: where === "closed" ? 0 : 1,
    state: where === "closed" || where === "stopped" ? 0 : 1,
    active: where === "active" ? 1 : 0,
    complete: detail === "done" ? 1 : 0,
    down: detail === "left" ? 10 : 0,
    message: detail === "error" ? "Disk full" : "",
    metadata: detail !== "metadata",
  };
};
const tbl = (raw: string): Entry => {
  const [status, detail] = raw.split(":");
  return {
    status,
    progress: detail === "done" || status === "SEEDING" ? 1 : 0.25,
    speed_down: detail === "idle" ? 0 : 10,
  };
};
// `<status>:<detail>`
const ds = (raw: string): Entry => {
  const [status, detail] = raw.split(":");
  const transfer = { size_downloaded: detail === "done" ? 100 : 25, speed_download: detail === undefined ? 10 : 0 };
  const more = status === "error" ? { status_extra: { error_detail: detail } } : {};
  return { status, size: detail === "metadata" ? 0 : 100, additional: { transfer }, ...more };
};
const nv = (state: string): Entry => ({ state: Number(state), isPaused: false });
// `<status>:<detail>`
const fbx = (raw: string): Entry => {
  const [status, detail] = raw.split(":");
  const nzbTask = detail === "nzb" || status === "repairing" || status === "extracting";
  return {
    status,
    type: nzbTask ? "nzb" : "bt",
    size: detail === "metadata" ? 0 : 100,
    rx_pct: nzbTask || detail === "done" || status === "done" || status === "seeding" ? 10_000 : 2500,
    rx_rate: detail === undefined ? 10 : 0,
    error: status === "error" ? "disk_full" : "none",
  };
};
const bits = (value: number, more: Entry = {}): Entry => ({ bits: value, ...more });
const whole: Entry = { progress: 1000 };

/**
 * Every raw status a program can report, by where a download in it stands — as the program's own answer lists it. A type
 * without its program fails the type check.
 */
type Program = Readonly<Record<State, Raws> & Partial<Record<Place, Raws>>>;
const RAWS: Readonly<Record<ProgramType, Program>> = {
  jdownloader: JD,
  "jdownloader-cloud": JD,
  qbittorrent: {
    loading: each(
      qb,
      "downloading forcedDL metaDL forcedMetaDL stalledDL queuedDL stoppedDL pausedDL",
      "checkingDL checkingResumeData allocating unknown",
    ),
    finished: each(qb, "uploading stalledUP forcedUP queuedUP stoppedUP pausedUP checkingUP moving"),
    failed: each(qb, "error", "missingFiles"),
  },
  transmission: TR,
  vuze: TR,
  deluge: {
    loading: each(dl, "Downloading Downloading:idle Downloading:metadata Paused Queued Checking Allocating"),
    finished: each(dl, "Paused:done", "Seeding", "Queued:done", "Moving"),
    failed: each(dl, "Error"),
  },
  sabnzbd: {
    loading: all(sab, {
      q: "Downloading Fetching Grabbing Propagating Checking Queued Paused Idle",
      // the work after the download has not begun: postproc.py `delete` still takes it
      h: "Queued",
    }),
    processing: all(sab, { h: "QuickCheck Verifying Repairing Fetching Extracting Moving Running" }),
    finished: each(sab, "h:Completed"),
    failed: each(sab, "h:Failed"),
  },
  nzbget: {
    loading: each(nzb(), "q:DOWNLOADING q:QUEUED q:PAUSED"),
    // a link has no size, so NZBGet never calls it PAUSED (XmlRpc.cpp DetectStatus)
    link: each(nzb({ Kind: "URL" }), "q:QUEUED", "q:FETCHING"),
    processing: all(nzb(), {
      q:
        "PP_QUEUED LOADING_PARS VERIFYING_SOURCES REPAIRING VERIFYING_REPAIRED RENAMING UNPACKING MOVING " +
        "POST_UNPACK_RENAMING POST_DOWNLOAD_RENAMING EXECUTING_SCRIPT PP_FINISHED QS_QUEUED QS_EXECUTING",
    }),
    finished: {
      ...each(nzb({ ParStatus: "SUCCESS", UnpackStatus: "SUCCESS" }), "h:SUCCESS/ALL", "h:WARNING/SCRIPT"),
      ...each(nzb({ UnpackStatus: "SUCCESS" }), "h:SUCCESS/UNPACK"),
      ...each(nzb({ ParStatus: "SUCCESS" }), "h:SUCCESS/PAR"),
      ...each(nzb(), "h:SUCCESS/HEALTH h:SUCCESS/GOOD h:SUCCESS/MARK"),
    },
    failed: {
      ...each(nzb({ ParStatus: "FAILURE" }), "h:FAILURE/PAR"),
      ...each(nzb({ UnpackStatus: "FAILURE" }), "h:FAILURE/UNPACK"),
      ...each(nzb({ UnpackStatus: "PASSWORD" }), "h:WARNING/PASSWORD"),
      ...each(nzb({ DeleteStatus: "HEALTH" }), "h:FAILURE/HEALTH"),
      ...each(nzb({ DeleteStatus: "BAD" }), "h:FAILURE/BAD"),
      ...each(nzb({ DeleteStatus: "SCAN" }), "h:FAILURE/SCAN"),
    },
    folderKept: {
      ...each(nzb({ ParStatus: "MANUAL" }), "h:WARNING/DAMAGED"),
      ...each(nzb({ ParStatus: "REPAIR_POSSIBLE" }), "h:WARNING/REPAIRABLE"),
      ...each(nzb({ UnpackStatus: "SPACE" }), "h:WARNING/SPACE"),
      // the user marked it as bad; its articles fell below the critical health
      ...each(nzb(), "h:FAILURE/BAD#marked h:FAILURE/HEALTH#loaded h:WARNING/HEALTH"),
      ...each(nzb(), "h:FAILURE/MOVE h:FAILURE/INTERNAL_ERROR"),
    },
    failedLink: each(nzb({ Kind: "URL" }), "h:FAILURE/FETCH h:FAILURE/SCAN h:WARNING/SKIPPED h:FAILURE/INTERNAL_ERROR"),
  },
  aria2: {
    loading: {
      active: aria("active"),
      "active:0": aria("active", { downloadSpeed: "0" }),
      "active:metadata": aria("active", { bittorrent: {}, downloadSpeed: "0" }),
      "active:check": aria("active", { verifiedLength: "1024", downloadSpeed: "0" }),
      waiting: aria("waiting"),
      paused: aria("paused"),
    },
    finished: {
      complete: aria("complete", { completedLength: "100" }),
      "active:seed": aria("active", seeds),
      "waiting:seed": aria("waiting", seeds),
      "paused:seed": aria("paused", seeds),
    },
    failed: { error: aria("error", { errorMessage: "Disk full" }) },
  },
  pyload: {
    loading: each(py, "12 7 2 3 5 6 9 10 11 14"),
    processing: each(py, "13"),
    finished: each(py, "0 4"),
    failed: each(py, "1 8"),
  },
  rqbit: {
    loading: each(rq, "live:left live:stalled paused:left initializing:left"),
    finished: each(rq, "paused:done live:done initializing:done"),
    failed: each(rq, "error:left error:done"),
  },
  rtorrent: {
    loading: {
      ...each(rt, "active:left active:stalled active:metadata paused:left stopped:left closed:left"),
      ...{ checking: { state: 1, checks: 1 }, hashing: { state: 1, hashing: 1 } },
    },
    finished: each(rt, "active:done paused:done stopped:done closed:done"),
    failed: each(rt, "stopped:error closed:error"),
  },
  tribler: {
    loading: each(
      tbl,
      "DOWNLOADING DOWNLOADING:idle METADATA STOPPED QUEUED WAITING_FOR_HASHCHECK HASHCHECKING",
      "ALLOCATING_DISKSPACE LOADING CIRCUITS EXIT_NODES",
    ),
    finished: each(tbl, "STOPPED:done SEEDING QUEUED:done MOVING"),
    failed: each(tbl, "STOPPED_ON_ERROR"),
  },
  utorrent: {
    loading: {
      Status_Down: bits(129, { down: 10 }),
      "Status_Down:idle": bits(129),
      "Status_Down:metadata": bits(129, { size: 0 }),
      ...{ Status_Checking: bits(130), Status_Queued_Down: bits(192), Status_Paused: bits(160) },
      Status_Incomplete: bits(128),
    },
    finished: {
      ...{ Status_Up: bits(129, whole), Status_Queued_Up: bits(192, whole), "Status_Paused:done": bits(160, whole) },
      Status_Completed: bits(128, whole),
    },
    failed: { Status_Error: bits(144) },
  },
  hadouken: {
    loading: {
      Status_Down: bits(129, { down: 10 }),
      "Status_Down:idle": bits(129),
      "Status_Down:metadata": bits(129, { size: -1 }),
      ...{ Status_Checking: bits(131), Status_Queued_Down: bits(192), Status_Paused: bits(160) },
    },
    finished: {
      ...{ Status_Up: bits(129, whole), Status_Queued_Up: bits(192, whole), "Status_Paused:done": bits(160, whole) },
    },
    failed: { Status_Error: bits(176) },
  },
  downloadstation: {
    loading: each(ds, "downloading downloading:idle downloading:metadata waiting paused filehosting_waiting"),
    finished: each(ds, "finished seeding"),
    failed: each(ds, "error error:broken_link"),
    // open: no source says what becomes of the files here (cmeans/mcp-synology cd9b9c7: spec, tests; Synology's Web API
    // guide; py-synologydsm-api; 2026-12-29), so neither D-04's result nor that it is out of reach (D-13) is shown;
    // the last one: a status the adapter does not know
    unsure: each(ds, "finishing extracting hash_checking paused:done error:extract_failed_disk_full captcha_needed"),
  },
  // NZBVortex' documentation names its states by number
  nzbvortex: {
    loading: { ...each(nv, "1 0 2 3 5"), paused: { state: 1, isPaused: true } },
    processing: each(nv, "4 6 7 8 9 10 11 12 13 14 15 16 17 18 19"),
    finished: each(nv, "20"),
    failed: each(nv, "21 22 23 24"),
  },
  freebox: {
    loading: each(
      fbx,
      "downloading downloading:idle downloading:metadata queued retry starting stopped stopping checking",
    ),
    processing: each(fbx, "checking:nzb repairing extracting"),
    finished: each(fbx, "done seeding stopped:done"),
    failed: each(fbx, "error"),
  },
};

// how the programs name a download, all in one entry: each driver reads its own fields
const named = (type: ProgramType, key: string): Entry => ({
  ...{ hash: key, hash_string: key, info_hash: key, infohash: key, gid: key, nzo_id: key, fid: Number(key) },
  ...{ uuid: Number(key), NZBID: Number(key), id: type === "downloadstation" ? key : Number(key), type: "bt" },
  ...{ name: key, Name: key, NZBName: key, filename: key, title: key, uiTitle: key },
  bittorrent: { info: { name: key } },
});

/** A download the program lists. */
interface Listed {
  key: string;
  place: Place;
  /** Its raw status in the program's own words. */
  raw: string;
}

// puts the downloads where the program lists them
function place(type: ProgramType, listed: readonly Listed[]): void {
  shelf.all.clear();
  shelf.erased.clear();
  program.rows = listed.map(l => ({ ...named(type, l.key), ...RAWS[type][l.place]?.[l.raw] }));
  for (const [i, { key, raw }] of listed.entries()) {
    const status = raw.split(":")[0];
    const list =
      type !== "aria2"
        ? { q: "queue", h: "history" }[status]
        : { active: "active", waiting: "waiting", paused: "waiting" }[status];
    shelf.all.set(key, { list: list ?? "results", row: program.rows[i] });
  }
}

// the program's dialog, and the dialog data that stores a row of exactly this type
function dialogOf(info: ProgramInfo): { dialog: DialogType; mode: "local" | "cloud" } {
  const dialog = dialogType({ type: info.type });
  need(dialog, `${info.type} has no dialog`);
  const mode = (["local", "cloud"] as const).find(m => storedType(dialog, { mode: m }) === info.type);
  need(mode, `no dialog answer stores ${info.type}`);
  return { dialog, mode };
}

// the card's own question in the program's dialog — its key in the dialog's data and its field — if it asks
function cardSwitch(
  info: ProgramInfo,
  ctx: FormContext = { takenKeys: [] },
): [string, Record<string, unknown>] | undefined {
  const items = (
    programForm(dialogOf(info).dialog, ctx) as unknown as { items: Record<string, Record<string, unknown>> }
  ).items;
  return Object.entries(items).find(([, f]) => german(f.label) === SWITCH);
}

// the program row the card stores; without a choice the card's question is left as the dialog opened
function storedCard(info: ProgramInfo, choice: boolean | undefined): Record<string, unknown> {
  const { dialog, mode } = dialogOf(info);
  const field = cardSwitch(info)?.[0];
  const answer = { mode, host: "nas", name: info.label, ...(field && choice !== undefined ? { [field]: choice } : {}) };
  return formToRow(dialog, formFromData(answer, emptyForm(dialog)), `${info.type}-nas`);
}

/** The two downloads of the cases that ask for a state alone: the first raw status the program has for it. */
const KEYS = ["42", "43"];
const two = (type: ProgramType, state: State): Listed[] =>
  KEYS.map(key => ({ key, place: state, raw: Object.keys(RAWS[type][state])[0] }));

// one download in every raw status the program can report
const inEveryStatus = (type: ProgramType): Listed[] =>
  (Object.entries(RAWS[type]) as [Place, Raws][])
    .flatMap(([at, raws]) => Object.keys(raws).map(raw => ({ place: at, raw })))
    .map((l, i) => ({ ...l, key: String(100 + i) }));

/** What the instance's settings and the program's card say — left out: nothing was ever set. */
interface Choice {
  general?: boolean;
  card?: boolean;
}

/** One press of a switch or button in the object tree. */
interface Press {
  /** The datapoint. */
  id: string;
  /** What the program was sent. */
  asked: Sent[];
  /** The download the program was told to remove. */
  removes: string | undefined;
  /** The driver refused it. */
  refused: boolean;
  /** Of a program with more than one list: the downloads no list has any more after it, and whose files are gone. */
  gone: string[];
  erased: string[];
}

/**
 * Starts the adapter's manager with one program — its real driver, polling the program's own lists — and presses every
 * writable datapoint of the program, then the remove datapoint of every channel without one, as a command from outside
 * would. Only a removal goes on to the driver.
 *
 * @param info a program of the catalog
 * @param choice the settings page's switch and the card's own
 * @param listed the downloads
 * @param row the stored program row
 * @returns what each press did, what each command from outside did, and the instance's objects
 */
async function pressAll(
  info: ProgramInfo,
  choice: Choice,
  listed: readonly Listed[],
  row: Entry = storedCard(info, choice.card),
): Promise<{ presses: Press[]; outside: Press[]; a: Memory }> {
  let removes: string | undefined;
  let refused = false;
  const find = (type: string): ProgramEntry | undefined => {
    const entry = findProgram(type);
    return (
      entry && {
        ...entry,
        needs: [],
        create: (cfg, deps): ProgramDriver => {
          const real = entry.create(cfg, deps);
          return {
            type,
            capabilities: real.capabilities,
            extras: real.extras,
            removable: (key, deleteFiles) => real.removable?.(key, deleteFiles) ?? true,
            poll: () => real.poll(),
            command: async cmd => {
              if (cmd.kind === "remove") {
                removes = cmd.key;
                refused = true;
                await real.command(cmd);
                refused = false;
              }
            },
            close: () => Promise.resolve(),
          };
        },
      }
    );
  };
  place(info.type, listed);
  const own = instance(find, choice.general === undefined ? {} : { deleteFiles: choice.general });
  const { a, manager } = own;
  await manager.start([row]);
  await settle();
  need([...a.objects.values()].filter(o => o.type === "channel").length >= listed.length, `${info.type} lists nothing`);
  const ids = (has: (id: string, o: ioBroker.Object) => unknown): string[] =>
    [...a.objects].filter(([id, o]) => has(id, o)).map(([id]) => id);
  const offered = ids((_, o) => o.type === "state" && o.common.write);
  const others = ids((id, o) => o.type === "channel" && !a.objects.has(`${id}.remove`)).map(id => `${id}.remove`);
  const press = async (id: string): Promise<Press> => {
    program.sent.length = 0;
    removes = undefined;
    refused = false;
    const before = [...shelf.all.keys()];
    shelf.erased.clear();
    await manager.onUserWrite(id.slice(`${a.namespace}.`.length), true);
    if (removes !== undefined && isShelving(info.type)) {
      await pollAgain(own);
    }
    // at `unsure` a removal may wait until the task is finished
    if (offered.includes(id) && !program.sent.length && RAWS[info.type].unsure) {
      const done = { place: "finished", raw: "finished" } as const;
      for (const now of [listed.map(l => (l.place === "unsure" ? { ...l, ...done } : l)), listed]) {
        place(info.type, now);
        await pollAgain(own);
      }
    }
    const gone = before.filter(key => !shelf.all.has(key));
    return { id, asked: [...program.sent], removes, refused, gone, erased: [...shelf.erased] };
  };
  const presses: Press[] = [];
  for (const id of offered) {
    presses.push(await press(id));
  }
  const outside: Press[] = [];
  for (const id of others) {
    outside.push(await press(id));
  }
  return { presses, outside, a };
}

/**
 * Presses everything a program offers and holds each download's removal against {@link removalOf} or, at a program with
 * more than one list, against what became of it — or, where {@link CANNOT} names a reason (core decision D-13), checks
 * that no removal is offered and one from outside is refused.
 *
 * @param info a program of the catalog
 * @param listed the downloads
 * @param choice the settings page's switch and the card's own
 * @param files what the two switches come to
 */
async function expectRemoval(
  info: ProgramInfo,
  listed: readonly Listed[],
  choice: Choice,
  files: Files,
): Promise<void> {
  const { presses, outside } = await pressAll(info, choice, listed);
  for (const { key, place: at, raw } of listed) {
    const where = `${info.type} ${at} ${raw}, switch ${JSON.stringify(choice)}, download ${key}`;
    if (CANNOT[info.type]?.[at]?.[files] !== undefined) {
      expect(
        presses.filter(p => p.removes === key).map(p => p.id),
        `${where} — not offered (D-13)`,
      ).toEqual([]);
      const done = outside.filter(p => p.removes === key && (!p.refused || p.asked.length > 0 || p.gone.length > 0));
      expect(done, `${where} — refused (D-13)`).toEqual([]);
      continue;
    }
    // a datapoint of its own: pressed, it takes this download out of the list and no other one
    let does: (p: Press) => boolean;
    if (isShelving(info.type)) {
      const erased = files === "delete" && !LOADED_NOTHING.has(at) ? [key] : [];
      does = p => isDeepStrictEqual([p.gone, p.erased], [[key], erased]);
    } else {
      const wanted = removalOf(key)[info.type][files];
      need(wanted, `${where}: neither a request nor a reason is named`);
      does = p => isDeepStrictEqual(p.asked, wanted);
      if (at === "unsure") {
        const works = (p: Press): boolean => p.asked.length > 0 && p.asked.every(s => isDeepStrictEqual([s], wanted));
        // or a remove datapoint without effect
        const idle = presses.filter(p => (p.removes ?? (p.id.endsWith(".remove") && key)) === key && !works(p));
        expect(idle, `${where}, offered`).toEqual([]);
        continue;
      }
    }
    expect(
      presses.filter(does).map(p => p.id),
      where,
    ).not.toEqual([]);
  }
}

/** The programs that can delete the files of a download somewhere — each one's card asks the question. */
const DELETES = CATALOG.filter(p => STATES.some(s => CANNOT[p.type]?.[s]?.delete === undefined));

/** The programs whose removal does not depend on where the download stands. */
const SAME_EVERYWHERE = CATALOG.filter(p => CANNOT[p.type] === undefined);

describe("D-04 removing a download, with its files where the switch says so", { timeout: 60_000 }, () => {
  it("gives every download a datapoint of its own to remove it, which takes it out of the program's list", async () => {
    for (const info of CATALOG) {
      for (const state of STATES) {
        await expectRemoval(info, two(info.type, state), { general: false }, "keep");
      }
    }
  });

  it("deletes with the switch on what the program loaded: the finished files, or what was loaded until then", async () => {
    for (const info of CATALOG) {
      for (const state of STATES) {
        await expectRemoval(info, two(info.type, state), { general: true }, "delete");
      }
    }
  });

  it("asks the question with a switch in the admin, in general and on the card of every program that can delete", () => {
    expect(generalField?.type).toBe("checkbox");
    for (const info of DELETES) {
      expect(cardSwitch(info)?.[1].type, info.type).toBe("checkbox");
    }
  });

  it("lets the switch in general overrule every card while it is on", async () => {
    for (const info of DELETES) {
      const on = cardSwitch(info, { takenKeys: [], deleteFilesAll: true })?.[1];
      // no program can choose
      expect(on?.disabled, info.type).toBe(true);
      for (const state of STATES) {
        await expectRemoval(info, two(info.type, state), { general: true, card: false }, "delete");
      }
    }
  });

  it("lets every program choose while the switch is off in general", async () => {
    for (const info of DELETES) {
      const off = cardSwitch(info, { takenKeys: [], deleteFilesAll: false })?.[1];
      need(off, `the card of ${info.type} asks nothing`);
      expect(off.disabled === true, info.type).toBe(false);
      for (const state of STATES) {
        await expectRemoval(info, two(info.type, state), { general: false, card: true }, "delete");
        await expectRemoval(info, two(info.type, state), { general: false, card: false }, "keep");
      }
    }
  });

  it("changes no datapoint with the switch", async () => {
    need(SAME_EVERYWHERE.length > 0, "no program removes alike in every state");
    for (const info of SAME_EVERYWHERE) {
      const on = await pressAll(info, { general: true }, two(info.type, "loading"));
      const off = await pressAll(info, { general: false }, two(info.type, "loading"));
      expect([...on.a.objects.keys()], info.type).toEqual([...off.a.objects.keys()]);
    }
  });

  it("leaves the datapoints of a removed download to the other switch alone", async () => {
    const id = "dl-manager.0.p.downloads.k.status";
    // whether a datapoint of the download that a recorder uses is still there after its removal
    const stays = async (config: Record<string, boolean>): Promise<boolean> => {
      const objects = new Map<string, unknown>([
        ["dl-manager.0.p.downloads.k", { type: "channel", common: {} }],
        [id, { type: "state", common: { custom: { "history.0": { enabled: true } } } }],
      ]);
      const adapter: RemovalAdapter = {
        namespace: "dl-manager.0",
        config,
        log: { info: () => undefined, debug: () => undefined },
        getObjectListAsync: ({ startkey, endkey }) =>
          Promise.resolve({
            rows: [...objects]
              .filter(([k]) => k >= startkey && k <= endkey)
              .map(([k, value]) => ({ id: k, value: structuredClone(value) })),
          }),
        getForeignObjectAsync: k => Promise.resolve(structuredClone(objects.get(k) ?? null)),
        delObjectAsync: k => {
          for (const own of [...objects.keys()].filter(o => o === k || o.startsWith(`${k}.`))) {
            objects.delete(own);
          }
          return Promise.resolve();
        },
        sendToAsync: () => Promise.resolve({ success: true }),
        setTimeout: () => undefined,
        clearTimeout: () => undefined,
      };
      await removeObject(adapter, "dl-manager.0.p.downloads.k", { recursive: true });
      return objects.has(id);
    };
    need(GENERAL, "the settings page asks nothing");
    const outcomes: boolean[] = [];
    for (const deleteRecordedStates of [false, true]) {
      const [keepsFiles, deletesFiles] = [
        await stays({ [GENERAL]: false, deleteRecordedStates }),
        await stays({ [GENERAL]: true, deleteRecordedStates }),
      ];
      expect(deletesFiles, `the other switch ${deleteRecordedStates}`).toBe(keepsFiles);
      outcomes.push(keepsFiles);
    }
    // it is the other switch that decides it
    expect(outcomes[0]).not.toBe(outcomes[1]);
  });

  it("stands off after the update and on a new installation, in general and at every program", async () => {
    need(GENERAL, "the settings page asks nothing");
    expect(native[GENERAL]).toBe(false);
    for (const info of DELETES) {
      const field = cardSwitch(info)?.[0];
      need(field, `the card of ${info.type} asks nothing`);
      // a new card, and the card of a program stored before the update
      const before = { id: `${info.type}-nas`, type: info.type, name: info.label, host: "nas" };
      expect((emptyForm(dialogOf(info).dialog) as unknown as Record<string, unknown>)[field], info.type).toBe(false);
      expect((rowToForm(before) as unknown as Record<string, unknown>)[field], info.type).toBe(false);
    }
    for (const info of SAME_EVERYWHERE) {
      const before = { ...storedCard(info, undefined) };
      delete before.deleteFiles;
      for (const row of [storedCard(info, undefined), before]) {
        const { presses } = await pressAll(info, {}, two(info.type, "loading"), row);
        need(!isShelving(info.type), `${info.type} has more than one list`);
        const wanted = removalOf(KEYS[0])[info.type].keep;
        expect(
          presses.some(p => isDeepStrictEqual(p.asked, wanted)),
          info.type,
        ).toBe(true);
      }
    }
  });

  for (const info of CATALOG) {
    it(`holds for every download of ${info.type}, whatever its status`, async () => {
      for (const files of FILES) {
        await expectRemoval(info, inEveryStatus(info.type), { general: files === "delete" }, files);
      }
    });
  }
});
