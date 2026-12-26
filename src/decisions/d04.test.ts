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
// download whose removal reaches it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import { STATUSES, type DownloadItem, type ProgramDriver, type ProgramEntry, type Status } from "../lib/core/model";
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

/** Every request a program client was asked to send: program, method or endpoint, parameters. */
const sent = vi.hoisted(() => [] as { program: string; method: string; params: unknown }[]);
/** JDownloader's method list, the adapter's own — loaded with its client, judging both stand-in transports. */
const jd = vi.hoisted(() => ({ check: undefined as ((path: string, params: readonly unknown[]) => void) | undefined }));

// adapter-core's I18n needs a running adapter; a text is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

// Each program's client is replaced by a recorder — this guard checks what the driver asks the program, not the wire.
vi.mock("../lib/programs/qbittorrent/client", () => ({
  QbClient: class {
    post(method: string, params: unknown): Promise<string> {
      sent.push({ program: "qbittorrent", method, params });
      return Promise.resolve("");
    }
  },
}));
vi.mock("../lib/programs/transmission/client", () => ({
  TrClient: class {
    call(method: string, params: unknown): Promise<Record<string, unknown>> {
      sent.push({ program: "transmission", method, params });
      return Promise.resolve({});
    }
  },
}));
vi.mock("../lib/programs/deluge/client", () => ({
  DlClient: class {
    call(method: string, params: unknown): Promise<unknown> {
      sent.push({ program: "deluge", method, params });
      return Promise.resolve(true);
    }
  },
}));
vi.mock("../lib/programs/sabnzbd/client", () => ({
  SabClient: class {
    call(params: Record<string, unknown>): Promise<Record<string, unknown>> {
      sent.push({ program: "sabnzbd", method: `${String(params.mode)}.${String(params.name)}`, params });
      return Promise.resolve({ status: true });
    }
  },
}));
vi.mock("../lib/programs/nzbget/client", () => ({
  NzbClient: class {
    call(method: string, params: unknown): Promise<unknown> {
      sent.push({ program: "nzbget", method, params });
      return Promise.resolve(true);
    }
  },
}));
vi.mock("../lib/programs/aria2/client", () => ({
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
  AriaClient: class {
    call(method: string, params: unknown): Promise<unknown> {
      sent.push({ program: "aria2", method, params });
      return Promise.resolve("OK");
    }
  },
}));
vi.mock("../lib/programs/pyload/client", () => ({
  PyClient: class {
    post(method: string, params: unknown): Promise<unknown> {
      sent.push({ program: "pyload", method, params });
      return Promise.resolve(true);
    }
  },
}));
vi.mock("../lib/programs/rqbit/client", () => ({
  RqClient: class {
    post(path: string, body?: unknown): Promise<unknown> {
      sent.push({ program: "rqbit", method: `POST ${path}`, params: body });
      return Promise.resolve({});
    }
  },
}));
vi.mock("../lib/programs/rtorrent/client", () => ({
  RtClient: class {
    call(method: string, ...params: unknown[]): Promise<unknown> {
      sent.push({ program: "rtorrent", method, params });
      return Promise.resolve(0);
    }
  },
}));
vi.mock("../lib/programs/tribler/client", () => ({
  TblClient: class {
    send(method: string, path: string, json?: unknown): Promise<unknown> {
      sent.push({ program: "tribler", method: `${method} ${path}`, params: json });
      return Promise.resolve({});
    }
  },
}));
vi.mock("../lib/programs/flood/client", () => ({
  FloodClient: class {
    send(method: string, path: string, json?: unknown): Promise<unknown> {
      sent.push({ program: "flood", method: `${method} ${path}`, params: json });
      return Promise.resolve({});
    }
  },
}));
vi.mock("../lib/programs/utorrent/client", () => ({
  UtClient: class {
    call(query: string): Promise<Record<string, unknown>> {
      sent.push({ program: "utorrent", method: query, params: undefined });
      return Promise.resolve({});
    }
  },
}));
vi.mock("../lib/programs/hadouken/client", () => ({
  HkClient: class {
    call(method: string, params: unknown): Promise<unknown> {
      sent.push({ program: "hadouken", method, params });
      return Promise.resolve(null);
    }
  },
}));
vi.mock("../lib/programs/downloadstation/client", async importOriginal => ({
  ...(await importOriginal<object>()),
  DsClient: class {
    call(api: string, method: string, params: Record<string, string>): Promise<unknown> {
      sent.push({ program: "downloadstation", method: `${api} ${method}`, params });
      return Promise.resolve(params.id.split(",").map(id => ({ id, error: 0 })));
    }
  },
}));
vi.mock("../lib/programs/nzbvortex/client", () => ({
  NvClient: class {
    get(resource: string, params?: unknown): Promise<Record<string, unknown>> {
      sent.push({ program: "nzbvortex", method: resource, params });
      return Promise.resolve({ result: "ok" });
    }
  },
}));
vi.mock("../lib/programs/freebox/client", () => ({
  FbxClient: class {
    call(method: string, resource: string, body?: unknown): Promise<unknown> {
      sent.push({ program: "freebox", method: `${method} ${resource}`, params: body });
      return Promise.resolve(null);
    }
  },
}));
// JDownloader's two transports: the adapter's own method list (checkJdCall) still judges every call
vi.mock("../lib/programs/jdownloader/client", async importOriginal => {
  const real = await importOriginal<{ checkJdCall: (path: string, params: readonly unknown[]) => void }>();
  jd.check = real.checkJdCall;
  return {
    ...real,
    JdLocalTransport: class {
      call(path: string, params: unknown[] = []): Promise<unknown> {
        real.checkJdCall(path, params);
        sent.push({ program: "jdownloader", method: path, params });
        return Promise.resolve(null);
      }
      close(): undefined {
        return undefined;
      }
    },
  };
});
vi.mock("../lib/programs/jdownloader/cloud", async importOriginal => ({
  ...(await importOriginal<object>()),
  JdCloudTransport: class {
    call(path: string, params: unknown[] = []): Promise<unknown> {
      if (!jd.check) {
        throw new Error("JDownloader's method list is not loaded");
      }
      jd.check(path, params);
      sent.push({ program: "jdownloader-cloud", method: path, params });
      return Promise.resolve(null);
    }
    close(): undefined {
      return undefined;
    }
  },
}));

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

const json = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(process.cwd(), file), "utf8")) as Record<string, unknown>;
const native = (json("io-package.json").native ?? {}) as Record<string, unknown>;
const settingsPage = (json("admin/jsonConfig.json").items ?? {}) as Record<string, Record<string, unknown>>;
const de = json("admin/i18n/de.json");

/** The switch, as the rule names it. */
const SWITCH = "Beim Entfernen auch die Dateien löschen";

/**
 * @param label a field's label: a text key of the settings page, or a translated text of a dialog
 * @returns its German text
 */
const german = (label: unknown): unknown =>
  de[typeof label === "string" ? label : String((label as { en?: unknown } | undefined)?.en)];

/** The settings page's switch: its setting and its field. */
const [GENERAL, generalField] = Object.entries(settingsPage).find(([, f]) => german(f.label) === SWITCH) ?? [];

/** Where a download stands when it is removed: still loading (removing aborts it), finished, or failed. */
type State = "loading" | "finished" | "failed";
const STATES: readonly State[] = ["loading", "finished", "failed"];
/** What the switch says: the files stay, or they go too. */
type Files = "keep" | "delete";
const FILES: readonly Files[] = ["keep", "delete"];

/** One request to the program. */
interface Sent {
  method: string;
  params: unknown;
}
/** Per state: what the removal asks the program with the switch off (`keep`) and on (`delete`). */
type Row = Record<State, { keep?: readonly Sent[]; delete?: readonly Sent[] }>;

/**
 * What a program cannot reach when it removes a download, and why, as its own source or measurement shows it. Core
 * decision D-13 takes the remove datapoint away there: {@link removalOf} names no request for it, and this guard checks
 * that nothing is offered. Everything not named here has to work.
 */
const CANNOT: Partial<Record<ProgramType, Partial<Record<State, Partial<Record<Files, string>>>>>> = {
  sabnzbd: {
    finished: { delete: "del_files deletes a failed job's folder only (api.py _api_history_delete, database.py)" },
  },
  nzbget: {
    finished: { delete: "HistoryDelete keeps the folder of a successful job (HistoryCoordinator.cpp HistoryDelete)" },
    failed: { keep: "HistoryDelete deletes the folder of a failed job (HistoryCoordinator.cpp HistoryDelete)" },
  },
  aria2: {
    loading: { delete: "no method of its RPC deletes a file (RpcMethodFactory.cc)" },
    finished: { delete: "no method of its RPC deletes a file (RpcMethodFactory.cc)" },
    failed: { delete: "no method of its RPC deletes a file (RpcMethodFactory.cc)" },
  },
  pyload: {
    loading: { delete: "delete_packages removes the list entry only (file_manager.py remove_package)" },
    finished: { delete: "delete_packages removes the list entry only (file_manager.py remove_package)" },
    failed: { delete: "delete_packages removes the list entry only (file_manager.py remove_package)" },
  },
  rtorrent: {
    loading: { delete: "d.erase leaves the files, no other command deletes them (command_download.cc)" },
    finished: { delete: "d.erase leaves the files, no other command deletes them (command_download.cc)" },
    failed: { delete: "d.erase leaves the files, no other command deletes them (command_download.cc)" },
  },
  downloadstation: {
    loading: { keep: "delete discards what an unfinished task loaded, also with force_complete (measured on DSM)" },
    finished: { delete: "delete always keeps the files of a finished task (measured on DSM)" },
    failed: { keep: "delete discards what an unfinished task loaded, also with force_complete (measured on DSM)" },
  },
};

const ask = (method: string, params?: unknown): readonly Sent[] => [{ method, params }];
const anyState = (keep: readonly Sent[], del?: readonly Sent[]): Row => ({
  loading: { keep, delete: del },
  finished: { keep, delete: del },
  failed: { keep, delete: del },
});

/**
 * Every program of the catalog: what removing a download asks it, per state, with the switch off and on.
 *
 * @param key the download
 * @returns per program type
 */
function removalOf(key: string): Record<ProgramType, Row> {
  const n = Number(key);
  const cleanup = ask("/downloadsV2/cleanup", [[], [n], "DELETE_ALL", "REMOVE_LINKS_AND_DELETE_FILES", "SELECTED"]);
  const dsDelete = ask("SYNO.DownloadStation.Task delete", { id: key, force_complete: "false" });
  return {
    // cleanup with REMOVE_LINKS_AND_DELETE_FILES deletes the package's finished files and its .part files
    jdownloader: anyState(ask("/downloadsV2/removeLinks", [[], [n]]), cleanup),
    "jdownloader-cloud": anyState(ask("/downloadsV2/removeLinks", [[], [n]]), cleanup),
    qbittorrent: anyState(
      ask("torrents/delete", { hashes: key, deleteFiles: "false" }),
      ask("torrents/delete", { hashes: key, deleteFiles: "true" }),
    ),
    transmission: anyState(
      ask("torrent_remove", { ids: [key], delete_local_data: false }),
      ask("torrent_remove", { ids: [key], delete_local_data: true }),
    ),
    deluge: anyState(ask("core.remove_torrent", [key, false]), ask("core.remove_torrent", [key, true])),
    sabnzbd: {
      loading: {
        keep: ask("queue.delete", { mode: "queue", name: "delete", value: key }),
        delete: ask("queue.delete", { mode: "queue", name: "delete", value: key, del_files: "1" }),
      },
      finished: { keep: ask("history.delete", { mode: "history", name: "delete", value: key }) },
      failed: {
        keep: ask("history.delete", { mode: "history", name: "delete", value: key }),
        delete: ask("history.delete", { mode: "history", name: "delete", value: key, del_files: "1" }),
      },
    },
    nzbget: {
      // GroupParkDelete keeps what is loaded, GroupDelete deletes it
      loading: {
        keep: ask("editqueue", ["GroupParkDelete", "", [n]]),
        delete: ask("editqueue", ["GroupDelete", "", [n]]),
      },
      finished: { keep: ask("editqueue", ["HistoryDelete", "", [n]]) },
      failed: { delete: ask("editqueue", ["HistoryDelete", "", [n]]) },
    },
    aria2: {
      loading: { keep: ask("aria2.remove", [key]) },
      finished: { keep: ask("aria2.removeDownloadResult", [key]) },
      failed: { keep: ask("aria2.removeDownloadResult", [key]) },
    },
    pyload: anyState(ask("delete_packages", { package_ids: [n] })),
    // forget keeps the files, delete removes them
    rqbit: anyState(ask(`POST /torrents/${key}/forget`), ask(`POST /torrents/${key}/delete`)),
    rtorrent: anyState(ask("d.erase", [key])),
    tribler: anyState(
      ask(`DELETE /api/downloads/${key}`, { remove_data: false }),
      ask(`DELETE /api/downloads/${key}`, { remove_data: true }),
    ),
    flood: anyState(
      ask("POST /torrents/delete", { hashes: [key], deleteData: false }),
      ask("POST /torrents/delete", { hashes: [key], deleteData: true }),
    ),
    vuze: anyState(
      ask("torrent_remove", { ids: [key], delete_local_data: false }),
      ask("torrent_remove", { ids: [key], delete_local_data: true }),
    ),
    // remove leaves the files, removedata deletes them
    utorrent: anyState(ask(`action=remove&hash=${key}`), ask(`action=removedata&hash=${key}`)),
    hadouken: anyState(ask("webui.perform", ["remove", [key]]), ask("webui.perform", ["removedata", [key]])),
    // Download Station keeps a finished task's files and discards what an unfinished one loaded
    downloadstation: {
      loading: { delete: dsDelete },
      finished: { keep: dsDelete },
      failed: { delete: dsDelete },
    },
    // cancel takes the NZB out of the queue and leaves its files, cancelDelete deletes them
    nzbvortex: anyState(ask(`nzb/${key}/cancel`), ask(`nzb/${key}/cancelDelete`)),
    freebox: anyState(ask(`DELETE downloads/${key}`), ask(`DELETE downloads/${key}/erase`)),
  };
}

/**
 * Puts the downloads where the driver looks for them — the program's last answer, as the driver keeps it.
 *
 * @param driver a fresh driver
 * @param type its program type
 * @param state where the downloads stand
 * @param keys the downloads
 */
function place(driver: ProgramDriver, type: ProgramType, state: State, keys: readonly string[]): void {
  const own = driver as unknown as Record<string, unknown>;
  const field = <T>(name: string, kind: abstract new (...args: never[]) => T): T => {
    const value = own[name];
    need(value instanceof kind, `${type} keeps no ${name}`);
    return value;
  };
  for (const key of keys) {
    switch (type) {
      case "aria2":
        if (state !== "loading") {
          field("stopped", Set).add(key);
        }
        break;
      case "sabnzbd":
        if (state === "loading") {
          field("inQueue", Set).add(key);
        } else {
          field("history", Array).push({ nzo_id: key, status: state === "finished" ? "Completed" : "Failed" });
        }
        break;
      case "nzbget":
        if (state === "loading") {
          field("inQueue", Set).add(key);
        } else {
          const par = state === "finished" ? "SUCCESS" : "FAILURE";
          field("history", Map).set(key, { Kind: "NZB", DeleteStatus: "NONE", ParStatus: par, UnpackStatus: "NONE" });
        }
        break;
      case "downloadstation": {
        const status = { loading: "downloading", finished: "finished", failed: "error" }[state];
        field("tasks", Map).set(key, { id: key, status, row: {} });
        break;
      }
      default:
        break;
    }
  }
}

/**
 * @param info a program of the catalog
 * @returns its dialog, and the dialog data that stores a row of exactly this type
 */
function dialogOf(info: ProgramInfo): { dialog: DialogType; mode: "local" | "cloud" } {
  const dialog = dialogType({ type: info.type });
  need(dialog, `${info.type} has no dialog`);
  const mode = (["local", "cloud"] as const).find(m => storedType(dialog, { mode: m }) === info.type);
  need(mode, `no dialog answer stores ${info.type}`);
  return { dialog, mode };
}

/**
 * @param info a program of the catalog
 * @param ctx the instance's settings as the dialog knows them
 * @returns the card's own question in the program's dialog — its key in the dialog's data and its field — if it asks
 */
function cardSwitch(
  info: ProgramInfo,
  ctx: FormContext = { takenKeys: [] },
): [string, Record<string, unknown>] | undefined {
  const items = (
    programForm(dialogOf(info).dialog, ctx) as unknown as { items: Record<string, Record<string, unknown>> }
  ).items;
  return Object.entries(items).find(([, f]) => german(f.label) === SWITCH);
}

/**
 * @param info a program of the catalog
 * @param choice the card's answer to its question (undefined: left as the dialog opened)
 * @returns the program row the card stores
 */
function storedCard(info: ProgramInfo, choice: boolean | undefined): Record<string, unknown> {
  const { dialog, mode } = dialogOf(info);
  const field = cardSwitch(info)?.[0];
  const answer = { mode, host: "nas", name: info.label, ...(field && choice !== undefined ? { [field]: choice } : {}) };
  return formToRow(dialog, formFromData(answer, emptyForm(dialog)), `${info.type}-nas`);
}

/** The two downloads every program lists. */
const KEYS = ["42", "43"];

/** A download in the program's list. */
type Listed = Pick<DownloadItem, "key" | "status">;
/** The download's status in the common list, per state. */
const STATUS_OF: Readonly<Record<State, Status>> = { loading: "downloading", finished: "completed", failed: "failed" };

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
  /** Whether the program was told to remove a download. */
  removes: boolean;
}

/**
 * Starts the adapter's manager with one program — its real driver, whose program keeps listing the downloads — and
 * presses every writable datapoint of the program.
 *
 * @param info a program of the catalog
 * @param state where the downloads stand
 * @param choice the settings page's switch and the card's own
 * @param listed the downloads
 * @param row the stored program row
 * @returns what each press did, and the instance's objects
 */
async function pressAll(
  info: ProgramInfo,
  state: State,
  choice: Choice,
  listed: readonly Listed[] = KEYS.map(key => ({ key, status: STATUS_OF[state] })),
  row: Record<string, unknown> = storedCard(info, choice.card),
): Promise<{ presses: Press[]; a: Memory }> {
  let removes = false;
  // the adapter's own lookup and driver; only the program's list is a stand-in, so nothing is asked to list it
  const find = (type: string): ProgramEntry | undefined => {
    const entry = findProgram(type);
    return (
      entry && {
        ...entry,
        needs: [],
        create: (cfg, deps): ProgramDriver => {
          const real = entry.create(cfg, deps);
          place(
            real,
            info.type,
            state,
            listed.map(l => l.key),
          );
          return {
            type,
            capabilities: real.capabilities,
            extras: real.extras,
            removable: (key, deleteFiles) => real.removable?.(key, deleteFiles) ?? true,
            poll: () =>
              Promise.resolve({
                status: { version: "1", paused: false, downloadBps: 0 },
                items: listed.map(l => ({
                  ...l,
                  name: `download ${l.key}`,
                  sizeBytes: 100,
                  doneBytes: 50,
                  speedBps: 0,
                  etaSeconds: null,
                  error: "",
                })),
                complete: true,
              }),
            command: cmd => {
              removes ||= cmd.kind === "remove";
              return real.command(cmd);
            },
            close: () => Promise.resolve(),
          };
        },
      }
    );
  };
  const { a, manager } = instance(find, choice.general === undefined ? {} : { deleteFiles: choice.general });
  await manager.start([row]);
  await settle();
  need([...a.objects.values()].filter(o => o.type === "channel").length >= listed.length, `${info.type} lists nothing`);
  const presses: Press[] = [];
  for (const [id, o] of [...a.objects]) {
    if (o.type !== "state" || !o.common.write) {
      continue;
    }
    sent.length = 0;
    removes = false;
    await manager.onUserWrite(id.slice(`${a.namespace}.`.length), true);
    presses.push({ id, asked: sent.map(({ method, params }) => ({ method, params })), removes });
  }
  return { presses, a };
}

/**
 * Presses everything a program offers and holds it against {@link removalOf} — or, where {@link CANNOT} names a reason
 * (core decision D-13), checks that no removal is offered.
 *
 * @param info a program of the catalog
 * @param state where the downloads stand
 * @param choice the settings page's switch and the card's own
 * @param files what the two switches come to
 */
async function expectRemoval(info: ProgramInfo, state: State, choice: Choice, files: Files): Promise<void> {
  const { presses } = await pressAll(info, state, choice);
  const where = `${info.type} ${state}, switch ${JSON.stringify(choice)}`;
  if (CANNOT[info.type]?.[state]?.[files] !== undefined) {
    expect(
      presses.filter(p => p.removes).map(p => p.id),
      `${where} — not offered (D-13)`,
    ).toEqual([]);
    return;
  }
  for (const key of KEYS) {
    const wanted = removalOf(key)[info.type][state][files];
    need(wanted, `${where}: neither a request nor a reason is named`);
    // a datapoint of its own: pressed, it takes this download out of the list and no other one
    const own = presses.filter(p => isDeepStrictEqual(p.asked, wanted)).map(p => p.id);
    expect(own, `${where}, download ${key}`).not.toEqual([]);
  }
}

/** The programs that can delete the files of a download somewhere — each one's card asks the question. */
const DELETES = CATALOG.filter(p => STATES.some(s => CANNOT[p.type]?.[s]?.delete === undefined));

/** One download in every status of the common list. */
const EVERY_STATUS: readonly Listed[] = STATUSES.map((status, i) => ({ key: String(100 + i), status }));

/** A program whose removal does not depend on where the download stands. */
const SAME_EVERYWHERE = CATALOG.filter(p => {
  const row = removalOf(KEYS[0])[p.type];
  return CANNOT[p.type] === undefined && STATES.every(s => isDeepStrictEqual(row[s], row.loading));
});

describe("D-04 removing a download, with its files where the switch says so", () => {
  it("gives every download a datapoint of its own to remove it, which takes it out of the program's list", async () => {
    for (const info of CATALOG) {
      for (const state of STATES) {
        await expectRemoval(info, state, { general: false }, "keep");
      }
    }
  });

  it("deletes with the switch on what the program loaded: the finished files, or what was loaded until then", async () => {
    for (const info of CATALOG) {
      for (const state of STATES) {
        await expectRemoval(info, state, { general: true }, "delete");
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
        await expectRemoval(info, state, { general: true, card: false }, "delete");
      }
    }
  });

  it("lets every program choose while the switch is off in general", async () => {
    for (const info of DELETES) {
      const off = cardSwitch(info, { takenKeys: [], deleteFilesAll: false })?.[1];
      need(off, `the card of ${info.type} asks nothing`);
      expect(off.disabled === true, info.type).toBe(false);
      for (const state of STATES) {
        await expectRemoval(info, state, { general: false, card: true }, "delete");
        await expectRemoval(info, state, { general: false, card: false }, "keep");
      }
    }
  });

  it("changes no datapoint with the switch", async () => {
    need(SAME_EVERYWHERE.length > 0, "no program removes alike in every state");
    for (const info of SAME_EVERYWHERE) {
      const on = await pressAll(info, "loading", { general: true });
      const off = await pressAll(info, "loading", { general: false });
      expect([...on.a.objects.keys()], info.type).toEqual([...off.a.objects.keys()]);
    }
  });

  it("leaves the datapoints of a removed download to the other switch alone", async () => {
    const id = "dl-manager.0.p.downloads.k.status";
    /**
     * @param config the instance's settings
     * @returns whether a datapoint of the download that a recorder uses is still there after its removal
     */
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
        const { presses } = await pressAll(info, "loading", {}, undefined, row);
        const wanted = removalOf(KEYS[0])[info.type].loading.keep;
        expect(
          presses.some(p => isDeepStrictEqual(p.asked, wanted)),
          info.type,
        ).toBe(true);
      }
    }
  });

  it("holds for every download, whatever its status", async () => {
    for (const info of SAME_EVERYWHERE) {
      for (const files of FILES) {
        const { presses } = await pressAll(info, "loading", { general: files === "delete" }, EVERY_STATUS);
        for (const { key, status } of EVERY_STATUS) {
          const wanted = removalOf(key)[info.type].loading[files];
          expect(
            presses.some(p => isDeepStrictEqual(p.asked, wanted)),
            `${info.type} ${status} ${files}`,
          ).toBe(true);
        }
      }
    }
  });
});
