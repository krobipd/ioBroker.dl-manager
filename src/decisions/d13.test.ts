// Core decision D-13 (accepted 2026-11-19 18:54): every decision of the dl-manager holds for every download program
// the adapter drives, today and in future, with the same result for the user. Where a program behaves differently, the
// adapter adapts only its handling of this program until the result is the same; what cannot be reached there that way,
// it does not offer at this program. A decision, exception or question of its own for a single program does not exist;
// what the user is to choose himself becomes a setting in the admin that offers every program the same choice.
// krobi 2026-11-19 17:38: "you are showing me this now? I am confused, the same decisions hold for every downloader,
// why should I make a decision of its own for one downloader only? what is the general decision for all downloaders" ·
// 2026-10-22 22:24, on K8 (a new link in a paused program): "k8 is a specific answer, … if at all, such a decision is
// better placed in the admin, where the user can set this behaviour".
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { parsePrograms } from "../lib/core/config";
import { ITEM_DATAPOINTS, PROGRAM_DATAPOINTS } from "../lib/core/datapoints";
import { ProtocolError, RefusedError } from "../lib/core/errors";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { Capability, ProgramDriver, ProgramEntry, Status } from "../lib/core/model";
import {
  dialogType,
  emptyForm,
  formFromData,
  formToRow,
  programForm,
  storedType,
  type DialogType,
  type FormContext,
} from "../lib/dm-forms";
import { CATALOG, type ProgramInfo } from "../lib/programs/catalog";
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

/** Every call that reached the program, in order. */
const program = vi.hoisted(() => ({ sent: [] as string[][] }));
/** The stand-in clients below, filled in once their classes exist — a mock stands above every class of the file. */
const clients = vi.hoisted(() => new Map<string, new () => object>());
const standIn = vi.hoisted(() => (name: string): new () => object => {
  return class {
    constructor() {
      const client = new (clients.get(name)!)();
      return new Proxy(client, {
        get: (of, key) => {
          const own: unknown = Reflect.get(of, key, of);
          return typeof own !== "function"
            ? own
            : (...args: unknown[]): unknown => {
                program.sent.push([String(key), ...args.map(a => JSON.stringify(a))]);
                return Reflect.apply(own, of, args);
              };
        },
      });
    }
  };
});
vi.mock("../lib/programs/jdownloader/client", async original => ({
  ...(await original<object>()),
  JdLocalTransport: standIn("JdTransport"),
}));
vi.mock("../lib/programs/jdownloader/cloud", async original => ({
  ...(await original<object>()),
  JdCloudTransport: standIn("JdTransport"),
}));
vi.mock("../lib/programs/qbittorrent/client", async original => ({
  ...(await original<object>()),
  QbClient: standIn("QbClient"),
}));
vi.mock("../lib/programs/transmission/client", async original => ({
  ...(await original<object>()),
  TrClient: standIn("TrClient"),
}));
vi.mock("../lib/programs/deluge/client", async original => ({
  ...(await original<object>()),
  DlClient: standIn("DlClient"),
}));
vi.mock("../lib/programs/sabnzbd/client", async original => ({
  ...(await original<object>()),
  SabClient: standIn("SabClient"),
}));
vi.mock("../lib/programs/nzbget/client", async original => ({
  ...(await original<object>()),
  NzbClient: standIn("NzbClient"),
}));
vi.mock("../lib/programs/aria2/client", async original => ({
  ...(await original<object>()),
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
  AriaClient: standIn("AriaClient"),
}));
vi.mock("../lib/programs/pyload/client", async original => ({
  ...(await original<object>()),
  PyClient: standIn("PyClient"),
}));
vi.mock("../lib/programs/rqbit/client", async original => ({
  ...(await original<object>()),
  RqClient: standIn("RqClient"),
}));
vi.mock("../lib/programs/rtorrent/client", async original => ({
  ...(await original<object>()),
  RtClient: standIn("RtClient"),
}));
vi.mock("../lib/programs/tribler/client", async original => ({
  ...(await original<object>()),
  TblClient: standIn("TblClient"),
}));
vi.mock("../lib/programs/flood/client", async original => ({
  ...(await original<object>()),
  FloodClient: standIn("FloodClient"),
}));
vi.mock("../lib/programs/utorrent/client", async original => ({
  ...(await original<object>()),
  UtClient: standIn("UtClient"),
}));
vi.mock("../lib/programs/hadouken/client", async original => ({
  ...(await original<object>()),
  HkClient: standIn("HkClient"),
}));
vi.mock("../lib/programs/downloadstation/client", async original => ({
  ...(await original<object>()),
  DsClient: standIn("DsClient"),
}));
vi.mock("../lib/programs/nzbvortex/client", async original => ({
  ...(await original<object>()),
  NvClient: standIn("NvClient"),
}));
vi.mock("../lib/programs/freebox/client", async original => ({
  ...(await original<object>()),
  FbxClient: standIn("FbxClient"),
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

/** @param of an instance whose programs are asked once more */
async function pollAgain(of: Instance): Promise<void> {
  for (const poll of of.planned.splice(0)) {
    poll();
  }
  await settle();
}

// The programs: one world for all of them — the same downloads in the same situations, told in each program's own
// words. Each class answers as its program's client does and carries out on the world what the adapter asks.

/** The situations a download can be in, whatever the program. */
type Situation =
  | "loading"
  | "stalled"
  | "metadata"
  | "checking"
  | "queued"
  | "stopped"
  | "finished"
  | "seeding"
  | "postprocessing"
  | "failed";

const SIZE = 1_000_000_000;
const RATE = 2_000_000;
const UP = 500_000;
const UPLOADED = 125_000_000;
/** When every download was added and finished, in seconds since 1970. */
const FINISHED_S = 1_700_000_000;
const ADDED_S = 1_690_000_000;
const FULL: ReadonlySet<Situation> = new Set<Situation>(["finished", "seeding", "postprocessing"]);
const RUNS: ReadonlySet<Situation> = new Set<Situation>([
  "loading",
  "stalled",
  "metadata",
  "checking",
  "queued",
  "seeding",
]);

/** The world all clients show. */
class World {
  downloads = new Map<string, Situation>();
  held = false;
  qbVersion = "v5.3.1";

  set(...downloads: Situation[]): void {
    this.downloads = new Map(downloads.map((s, i) => [String(i + 1), s]));
    this.held = false;
  }

  runs(key: string): boolean {
    return !this.held && RUNS.has(this.downloads.get(key) ?? "stopped");
  }

  stop(...keys: string[]): void {
    for (const k of keys) {
      const s = this.downloads.get(k);
      if (s && RUNS.has(s)) {
        this.downloads.set(k, s === "seeding" ? "finished" : "stopped");
      }
    }
  }

  /**
   * @param stopped the program adds it without starting it
   * @returns the key of the download the user added
   */
  add(stopped = false): string {
    const key = String(this.downloads.size + 1);
    this.downloads.set(key, stopped ? "stopped" : "loading");
    return key;
  }

  remove(...keys: string[]): void {
    for (const k of keys) {
      this.downloads.delete(k);
    }
  }

  start(...keys: string[]): void {
    for (const k of keys) {
      const s = this.downloads.get(k);
      if (s === "stopped") {
        this.downloads.set(k, "loading");
      } else if (s === "finished") {
        this.downloads.set(k, "seeding");
      }
    }
  }
}

/** The world all clients show. */
const world = new World();

/** One download in numbers. */
interface Facts {
  key: string;
  s: Situation;
  size: number;
  done: number;
  left: number;
  down: number;
  up: number;
  eta: number;
  ratio: number;
}

const facts = (): Facts[] =>
  [...world.downloads].map(([key, own]) => {
    const s = world.held && (own === "loading" || own === "stalled") ? "queued" : own;
    const size = s === "metadata" ? 0 : SIZE;
    const done = FULL.has(s) ? size : size / 4;
    const quiet = s === "stalled" || s === "metadata" || s === "checking" || s === "postprocessing";
    return {
      key,
      s,
      size,
      done,
      left: size - done,
      down: quiet ? 0 : RATE,
      up: quiet && s !== "stalled" ? 0 : UP,
      eta: s === "loading" ? (size - done) / RATE : 99,
      ratio: done ? UPLOADED / done : 0,
    };
  });

/**
 * @param type the program
 * @param f a download
 * @param words the program's word for each situation it knows
 * @returns the word
 */
function say<T>(type: string, f: Facts, words: Partial<Record<Situation, T>>): T {
  const word = words[f.s];
  if (word === undefined) {
    throw new Error(`${type} knows no download that is ${f.s}`);
  }
  return word;
}
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");
const resolve = <T>(v: T): Promise<T> => Promise.resolve(v);

/** JDownloader, over either transport. */
class JdTransport {
  call(path: string, params: unknown[] = []): Promise<unknown> {
    const state = world.held ? "STOPPED_STATE" : "RUNNING";
    const words: Partial<Record<Situation, Record<string, unknown>>> = {
      loading: { running: true, advancedStatus: { PluginProgress: { id: "DOWNLOAD" } } },
      stalled: { running: true, advancedStatus: { PluginProgress: { id: "WAIT" } } },
      checking: { running: true, advancedStatus: { PluginProgress: { id: "HASH" } } },
      queued: {},
      stopped: { enabled: false },
      finished: { finished: true, advancedStatus: { FinalLinkState: { id: "FINISHED" } } },
      postprocessing: { running: true, advancedStatus: { PluginProgress: { id: "EXTRACTION" } } },
      failed: { status: "Disk full", advancedStatus: { FinalLinkState: { id: "FAILED" } } },
    };
    const link = (f: Facts): Record<string, unknown> => ({
      uuid: 100 + Number(f.key),
      packageUUID: Number(f.key),
      name: f.key,
      enabled: true,
      addedDate: ADDED_S * 1000,
      finishedDate: FINISHED_S * 1000,
      ...say("jdownloader", f, words),
    });
    switch (path) {
      case "/jd/version":
        return resolve(50000);
      case "/toolbar/getStatus":
        return resolve({ state, speed: 0, limit: false });
      case "/downloadcontroller/getCurrentState":
        return resolve(state);
      case "/downloadcontroller/stop":
        world.held = true;
        break;
      case "/downloadcontroller/start":
        world.held = false;
        break;
      case "/downloadsV2/setEnabled": {
        const [on, , keys] = params as [boolean, unknown, number[]];
        world[on ? "start" : "stop"](...keys.map(String));
        break;
      }
      case "/downloadsV2/removeLinks":
      case "/downloadsV2/cleanup":
        world.remove(...(params[1] as number[]).map(String));
        break;
      case "/linkgrabberv2/addLinks":
        world.add();
        // `autostart` ends a pause
        world.held = false;
        break;
      case "/downloadsV2/queryLinks":
        return resolve(facts().map(link));
      case "/downloadsV2/queryPackages":
        return resolve(
          facts().map(f => {
            const { enabled, running, finished } = link(f);
            const own = { enabled, running, finished, bytesTotal: f.size, bytesLoaded: f.done, speed: f.down };
            return { uuid: Number(f.key), name: f.key, eta: f.eta, ...own };
          }),
        );
    }
    // its event channel stays silent
    return path.startsWith("/events/") ? new Promise(() => undefined) : resolve(true);
  }

  close(): void {}
}

/** qBittorrent. */
class QbClient {
  needsLogin = false;

  get(path: string): Promise<{ text: string; json: () => unknown }> {
    if (path === "app/version") {
      return resolve({ text: world.qbVersion, json: () => ({}) });
    }
    const torrents = Object.fromEntries(
      facts().map(f => {
        const state = say("qbittorrent", f, {
          loading: "downloading",
          stalled: "stalledDL",
          metadata: "metaDL",
          checking: "checkingDL",
          // the pause of 5.3 leaves a torrent's own state as it was
          queued: world.held ? "stalledDL" : "queuedDL",
          stopped: "stoppedDL",
          finished: "stoppedUP",
          seeding: "uploading",
          postprocessing: "moving",
          failed: "error",
        });
        const times = { eta: f.eta, added_on: ADDED_S, completion_on: FINISHED_S };
        const rates = { dlspeed: f.down, upspeed: f.up, ratio: f.ratio };
        return [f.key, { name: f.key, state, size: f.size, completed: f.done, ...rates, ...times }];
      }),
    );
    // before 5.3 there is no session to pause, neither in the answer nor as a command
    const server_state = world.qbVersion === "v5.2.3" ? {} : { session_state: world.held };
    return resolve({ text: "", json: () => ({ full_update: true, rid: 1, torrents, server_state }) });
  }

  post(method: string, params: { hashes?: string; stopped?: string } = {}): Promise<string> {
    const keys = params.hashes?.split("|") ?? [];
    if (method === "torrents/stop") {
      world.stop(...keys);
    } else if (method === "torrents/start") {
      world.start(...keys);
    } else if (method === "torrents/delete") {
      world.remove(...keys);
    } else if (method === "torrents/add") {
      world.add(params.stopped === "true");
    } else if (method === "transfer/pauseSession" || method === "transfer/resumeSession") {
      if (world.qbVersion === "v5.2.3") {
        return Promise.reject(new ProtocolError("qbittorrent: HTTP 404"));
      }
      world.held = method === "transfer/pauseSession";
    }
    return resolve("");
  }

  close(): void {}
}

/** Transmission and Vuze. */
class TrClient {
  call(method: string, params: { ids?: string[]; paused?: boolean } = {}): Promise<Record<string, unknown>> {
    switch (method) {
      case "torrent_remove":
        world.remove(...(params.ids ?? []));
        break;
      case "torrent_add":
        return resolve({ torrent_added: { hash_string: world.add(params.paused === true) } });
      case "torrent_get":
        return resolve({
          torrents: facts().map(f => ({
            hash_string: f.key,
            name: f.key,
            status: say("transmission", f, {
              loading: 4,
              stalled: 4,
              metadata: 4,
              checking: 2,
              queued: 3,
              stopped: 0,
              finished: 0,
              seeding: 6,
              failed: 0,
            }),
            // a tracker that does not answer is no failure of the download, running or stopped
            error: f.s === "failed" ? 3 : 2,
            error_string: f.s === "failed" ? "Disk full" : "Tracker gone",
            percent_done: f.size ? f.done / f.size : 0,
            metadata_percent_complete: f.s === "metadata" ? 0 : 1,
            size_when_done: f.size,
            left_until_done: f.left,
            rate_download: f.down,
            rate_upload: f.up,
            eta: f.eta,
            upload_ratio: f.done ? f.ratio : -1,
            added_date: ADDED_S,
            done_date: FINISHED_S,
          })),
        });
      case "session_get":
        return resolve({ version: "4.1.5 (abc)", az_version: "5.7.6.0", download_dir: "" });
      case "torrent_stop":
        world.stop(...(params.ids ?? []));
        break;
      case "torrent_start":
        world.start(...(params.ids ?? []));
        break;
    }
    return resolve({});
  }

  close(): void {}
}

/** Deluge. */
class DlClient {
  readonly version = "2.2.0";

  call(method: string, params: unknown[] = []): Promise<unknown> {
    const keys = (params[0] as string[] | undefined) ?? [];
    switch (method) {
      case "web.update_ui":
        return resolve({
          connected: true,
          stats: {},
          torrents: Object.fromEntries(
            facts().map(f => [
              f.key,
              {
                name: f.key,
                state: say("deluge", f, {
                  loading: "Downloading",
                  stalled: "Downloading",
                  metadata: "Downloading",
                  checking: "Checking",
                  queued: world.held ? "Paused" : "Queued",
                  stopped: "Paused",
                  finished: "Paused",
                  seeding: "Seeding",
                  postprocessing: "Moving",
                  failed: "Error",
                }),
                progress: f.size ? (100 * f.done) / f.size : 0,
                total_wanted: f.size,
                total_done: f.done,
                download_payload_rate: f.down,
                upload_payload_rate: f.up,
                eta: f.eta,
                ratio: f.done ? f.ratio : -1,
                time_added: ADDED_S,
                completed_time: FINISHED_S,
                message: f.s === "failed" ? "Disk full" : "OK",
              },
            ]),
          ),
        });
      case "core.get_config_values":
        return resolve({ max_download_speed: -1, max_upload_speed: -1 });
      case "core.is_session_paused":
        return resolve(world.held);
      case "core.pause_session":
      case "core.resume_session":
        world.held = method === "core.pause_session";
        break;
      case "core.remove_torrent":
        world.remove(String(params[0]));
        break;
      case "core.add_torrent_url":
        world.add();
        break;
      case "core.pause_torrent":
        world.stop(...keys);
        break;
      case "core.resume_torrent":
        world.start(...keys);
        break;
    }
    return resolve(null);
  }

  reset(): void {}
  close(): void {}
}

/** SABnzbd. */
class SabClient {
  readonly apiKey = "key";

  call(params: Record<string, string>): Promise<Record<string, unknown>> {
    const { mode, name, value } = params;
    const mib = (v: number): string => String(v / 1024 / 1024);
    const past: ReadonlySet<Situation> = new Set<Situation>(["finished", "postprocessing", "failed"]);
    if (name === "delete") {
      world.remove(value);
    } else if (mode === "addurl") {
      world.add();
    } else if (mode === "queue" && name) {
      world[name === "pause" ? "stop" : "start"](value);
    } else if (mode === "queue") {
      const slots = facts()
        .filter(f => !past.has(f.s))
        .map(f => ({
          nzo_id: f.key,
          filename: f.key,
          status: say("sabnzbd", f, {
            loading: "Downloading",
            stalled: "Propagating",
            checking: "Checking",
            queued: "Queued",
            stopped: "Paused",
          }),
          mb: mib(f.size),
          mbleft: mib(f.left),
          time_added: ADDED_S,
        }));
      return resolve({ queue: { version: "5.2.0", paused: world.held, slots } });
    } else if (mode === "history") {
      const slots = facts()
        .filter(f => past.has(f.s))
        .map(f => ({
          nzo_id: f.key,
          name: f.key,
          status: say("sabnzbd", f, { finished: "Completed", postprocessing: "Extracting", failed: "Failed" }),
          bytes: f.size,
          downloaded: f.done,
          time_added: ADDED_S,
          completed: FINISHED_S,
          fail_message: f.s === "failed" ? "Disk full" : "",
          loaded: f.s === "postprocessing",
        }));
      return resolve({ history: { slots, last_history_update: 1 } });
    } else if (mode === "pause" || mode === "resume") {
      world.held = mode === "pause";
    }
    return resolve({ status: true });
  }

  close(): void {}
}

/** NZBGet — its sizes count the repair files it does not load (`PausedSize` in the queue). */
class NzbClient {
  call(method: string, params: unknown[] = []): Promise<unknown> {
    const spare = 100_000_000;
    const past: ReadonlySet<Situation> = new Set<Situation>(["finished", "failed"]);
    const lo = (name: string, v: number): Record<string, number> => ({ [`${name}Hi`]: 0, [`${name}Lo`]: v });
    switch (method) {
      case "version":
        return resolve("26.3");
      case "status":
        return resolve({ DownloadPaused: world.held, DownloadRate: 0 });
      case "listgroups":
        return resolve(
          facts()
            .filter(f => !past.has(f.s))
            .map(f => ({
              NZBID: Number(f.key),
              NZBName: f.key,
              Status: say("nzbget", f, {
                loading: "DOWNLOADING",
                queued: "QUEUED",
                stopped: "PAUSED",
                postprocessing: "UNPACKING",
              }),
              ...lo("FileSize", f.s === "stopped" ? f.size : f.size + spare),
              ...lo("RemainingSize", f.s === "stopped" ? f.left : f.left + spare),
              ...lo("PausedSize", f.s === "stopped" ? f.left : spare),
            })),
        );
      case "history":
        return resolve(
          facts()
            .filter(f => past.has(f.s))
            .map(f => ({
              NZBID: Number(f.key),
              Name: f.key,
              Kind: "NZB",
              Status: say("nzbget", f, { finished: "SUCCESS/ALL", failed: "FAILURE/PAR" }),
              DeleteStatus: "NONE",
              ParStatus: f.s === "failed" ? "FAILURE" : "SUCCESS",
              UnpackStatus: f.s === "failed" ? "NONE" : "SUCCESS",
              ...lo("FileSize", f.s === "finished" ? f.size + spare : f.size),
              ...lo("DownloadedSize", f.done),
              HistoryTime: FINISHED_S,
            })),
        );
      case "pausedownload":
      case "resumedownload":
        world.held = method === "pausedownload";
        break;
      case "editqueue": {
        const [action, , keys] = params as [string, string, number[]];
        const deed = action === "GroupPause" ? "stop" : action === "GroupResume" ? "start" : "remove";
        world[deed](...keys.map(String));
        break;
      }
      case "append":
        world.add();
        break;
    }
    return resolve(true);
  }

  close(): void {}
}

/** pyLoad. */
class PyClient {
  get(fn: string): Promise<unknown> {
    switch (fn) {
      case "get_server_version":
        return resolve("0.5.0b3.dev102");
      case "status_server":
        return resolve({ pause: world.held, speed: 0 });
      case "get_queue_data":
        return resolve(
          facts().map(f => {
            const status = say("pyload", f, {
              loading: 12,
              stalled: 5,
              queued: 3,
              stopped: 9,
              finished: 0,
              postprocessing: 13,
              failed: 8,
            });
            // two files: what is loaded already and the rest
            const rest = { fid: Number(f.key) * 10 + 1, status, size: f.left, error: "Disk full" };
            const links = [{ fid: Number(f.key) * 10, status: f.left ? 0 : status, size: f.done, error: "" }];
            return { pid: Number(f.key), name: f.key, links: f.left ? [...links, rest] : links };
          }),
        );
      case "status_downloads":
        return resolve(
          facts()
            .filter(f => f.s === "loading")
            .map(f => ({ fid: Number(f.key) * 10 + 1, bleft: f.left, speed: f.down, eta: f.eta })),
        );
      case "free_space":
        return resolve(1);
    }
    return resolve(0);
  }

  post(fn: string, params: { package_ids?: number[] } = {}): Promise<unknown> {
    if (fn === "delete_packages") {
      world.remove(...(params.package_ids ?? []).map(String));
    } else if (fn === "add_package") {
      world.add();
    } else if (fn === "pause_server" || fn === "unpause_server") {
      world.held = fn === "pause_server";
    }
    return resolve(null);
  }

  close(): void {}
}

/** aria2. */
class AriaClient {
  multicall(): Promise<unknown[]> {
    const entry = (f: Facts): Record<string, unknown> => ({
      gid: f.key,
      status: say("aria2", f, {
        loading: "active",
        stalled: "active",
        metadata: "active",
        checking: "active",
        seeding: "active",
        queued: "waiting",
        stopped: "paused",
        finished: "paused",
        failed: "error",
      }),
      seeder: String(FULL.has(f.s)),
      totalLength: String(f.size),
      completedLength: String(f.done),
      uploadLength: String(UPLOADED),
      downloadSpeed: String(f.down),
      uploadSpeed: String(f.up),
      bittorrent: f.s === "metadata" ? { announceList: [] } : { info: { name: f.key } },
      errorMessage: "Disk full",
      ...(f.s === "checking" ? { verifiedLength: "1024" } : {}),
    });
    const all = facts().map(entry);
    const of = (...status: string[]): unknown[] => all.filter(e => status.includes(text(e.status)));
    return resolve([{ version: "1.37.0" }, of("active"), of("waiting", "paused"), of("error"), {}, {}]);
  }

  call(method: string, params: string[]): Promise<unknown> {
    if (method === "aria2.addUri") {
      const [, options] = params as unknown as [string[], { pause?: string }];
      return resolve(world.add(options.pause === "true"));
    }
    if (method === "aria2.remove" || method === "aria2.removeDownloadResult") {
      world.remove(params[0]);
      return resolve("OK");
    }
    const s = world.downloads.get(params[0]) ?? "failed";
    if (method === "aria2.pause") {
      if (!RUNS.has(s)) {
        return Promise.reject(new ProtocolError(`GID#${params[0]} cannot be paused now`));
      }
      world.stop(params[0]);
    } else if (method === "aria2.unpause") {
      if (s !== "stopped" && s !== "finished") {
        return Promise.reject(new ProtocolError(`GID#${params[0]} cannot be unpaused now`));
      }
      world.start(params[0]);
    }
    return resolve("OK");
  }

  close(): void {}
}

/** rqbit. */
class RqClient {
  get(path: string): Promise<unknown> {
    const speed = (v: number): { mbps: number } => ({ mbps: v / 1024 / 1024 });
    if (path === "/") {
      return resolve({ version: "9.1.0" });
    }
    if (path === "/stats") {
      return resolve({ download_speed: speed(0), upload_speed: speed(0) });
    }
    return resolve({
      torrents: facts().map(f => {
        const state = say("rqbit", f, {
          loading: "live",
          stalled: "live",
          checking: "initializing",
          stopped: "paused",
          finished: "paused",
          seeding: "live",
          failed: "error",
        });
        const time_remaining = { duration: { secs: f.eta } };
        const live = { download_speed: speed(f.down), upload_speed: speed(f.up), time_remaining };
        const stats = {
          state,
          finished: f.left === 0,
          total_bytes: f.size,
          progress_bytes: f.done,
          uploaded_bytes: UPLOADED,
          error: f.s === "failed" ? "Disk full" : null,
          live: state === "live" ? live : null,
        };
        return { info_hash: f.key, name: f.key, stats };
      }),
    });
  }

  getIfServed(): Promise<unknown> {
    return resolve({ download_bps: null, upload_bps: null });
  }

  post(path: string): Promise<unknown> {
    const [, , key, verb] = path.split("/");
    const s = world.downloads.get(key) ?? "failed";
    if (verb === "pause") {
      if (!RUNS.has(s)) {
        return Promise.reject(new ProtocolError("torrent is already paused"));
      }
      world.stop(key);
    } else if (verb === "start") {
      if (RUNS.has(s)) {
        return Promise.reject(new ProtocolError("torrent is already live"));
      }
      world.start(key);
    } else {
      world.remove(key);
    }
    return resolve({});
  }

  add(): Promise<unknown> {
    return resolve({ id: Number(world.add()) });
  }

  close(): void {}
}

/** rTorrent. */
class RtClient {
  /** The adapter's marks on what it added stopped. */
  private readonly marked = new Set<string>();

  call(method: string, key = ""): Promise<unknown> {
    if (method === "d.stop") {
      world.stop(key);
    } else if (method === "d.start") {
      world.start(key);
    } else if (method === "d.erase") {
      world.remove(key);
    } else if (method === "load.start") {
      world.add();
    } else if (method === "load.normal") {
      this.marked.add(world.add(true));
    }
    return resolve(method === "system.client_version" ? "0.16.31" : 0);
  }

  async multicall(calls: { method: string; params: string[] }[]): Promise<unknown[]> {
    if (!calls.some(c => c.method === "d.multicall2")) {
      for (const { method, params } of calls) {
        if (method === "d.custom.set") {
          this.marked.delete(params[0]);
        } else {
          await this.call(method, ...params);
        }
      }
      return [];
    }
    const rows = facts().map(f => {
      const on = say("rtorrent", f, {
        loading: 1,
        stalled: 1,
        metadata: 1,
        // waits for its hash check
        checking: 1,
        stopped: 0,
        finished: 0,
        seeding: 1,
        failed: 0,
      });
      const active = f.s === "checking" ? 0 : on;
      const flags = [on, 1, active, f.left || f.s === "metadata" ? 0 : 1, f.s === "checking" ? 1 : 0, 0];
      const name = f.s === "metadata" ? `${f.key}.meta` : f.key;
      const bytes = [f.size || 1, f.done, f.down, f.up, UPLOADED, Math.round(f.ratio * 1000), 0];
      const message = f.s === "failed" ? "Disk full" : "Tracker: [Timed out]";
      return [f.key, name, ...flags, ...bytes, message, "", ADDED_S, FINISHED_S, this.marked.has(f.key) ? "1" : ""];
    });
    return [0, 0, 0, 0, rows];
  }

  close(): void {}
}

/** Tribler. */
class TblClient {
  send(method: string, path: string, json?: { state?: string }): Promise<unknown> {
    if (path === "/api/versioning/versions/current") {
      return resolve({ version: "8.4.3" });
    }
    if (path === "/api/settings") {
      return resolve({ settings: {} });
    }
    if (method === "GET") {
      return resolve({
        downloads: facts().map(f => ({
          infohash: f.key,
          name: f.key,
          status: say("tribler", f, {
            loading: "DOWNLOADING",
            stalled: "DOWNLOADING",
            metadata: "METADATA",
            checking: "HASHCHECKING",
            queued: "QUEUED",
            stopped: "STOPPED",
            finished: "STOPPED",
            seeding: "SEEDING",
            postprocessing: "MOVING",
            failed: "STOPPED_ON_ERROR",
          }),
          progress: f.size ? f.done / f.size : 0,
          size: f.size,
          speed_down: f.down,
          speed_up: f.up,
          eta: f.eta,
          all_time_ratio: f.ratio,
          error: f.s === "failed" ? "'Disk full'" : "",
          time_added: ADDED_S,
          time_finished: FINISHED_S,
        })),
      });
    }
    if (method === "PUT") {
      return resolve({ started: true, infohash: world.add() });
    }
    const key = path.split("/").pop() ?? "";
    world[method === "DELETE" ? "remove" : json?.state === "stop" ? "stop" : "start"](key);
    return resolve({});
  }

  close(): void {}
}

/** Flood, before Deluge — the backend whose gateway leaves the most to tell apart. */
class FloodClient {
  version(): Promise<string | null> {
    return resolve("4.20.1");
  }

  send(method: string, path: string, json?: { hashes?: string[]; start?: boolean }): Promise<unknown> {
    const words: Partial<Record<Situation, string[]>> = {
      loading: ["downloading", "warning"],
      stalled: ["downloading", "inactive", "warning"],
      metadata: ["downloading", "inactive"],
      checking: ["checking"],
      queued: ["downloading", "queued"],
      stopped: ["stopped"],
      finished: ["stopped", "complete"],
      seeding: ["seeding", "complete"],
      postprocessing: ["error"],
      failed: ["error"],
    };
    if (path === "/client/settings") {
      const limits = { throttleGlobalDownSpeed: -1, throttleGlobalUpSpeed: -1 };
      return resolve({ ...limits, networkMaxOpenFiles: -1, piecesMemoryMax: -1 });
    }
    if (method === "GET") {
      const torrent = (f: Facts): Record<string, unknown> => ({
        hash: f.key,
        name: f.key,
        status: say("flood", f, words),
        percentComplete: f.size ? (100 * f.done) / f.size : 0,
        sizeBytes: f.size,
        bytesDone: f.done,
        downRate: f.down,
        upRate: f.up,
        eta: f.eta,
        ratio: f.done ? f.ratio : -1,
        message: f.s === "failed" ? "Disk full" : f.s === "loading" || f.s === "stalled" ? "Tracker gone" : "OK",
        dateAdded: ADDED_S,
        dateFinished: FINISHED_S,
        tags: [],
      });
      return resolve({ torrents: Object.fromEntries(facts().map(f => [f.key, torrent(f)])) });
    }
    if (path === "/torrents/stop") {
      world.stop(...(json?.hashes ?? []));
    } else if (path === "/torrents/start") {
      world.start(...(json?.hashes ?? []));
    } else if (path === "/torrents/delete") {
      world.remove(...(json?.hashes ?? []));
    } else if (path === "/torrents/add-urls") {
      return resolve([world.add(json?.start === false)]);
    }
    return resolve({});
  }

  close(): void {}
}

/**
 * @param f a download
 * @param bits its status bits
 * @param size the size as the program writes it
 * @returns the row µTorrent and Hadouken list it with
 */
function webUiRow(f: Facts, bits: number, size: number): unknown[] {
  const row: unknown[] = Array.from({ length: 30 }, () => 0);
  const progress = f.size ? (1000 * f.done) / f.size : 0;
  row.splice(0, 5, f.key, bits, f.key, size, progress);
  row.splice(7, 5, Math.round(f.ratio * 1000), f.up, f.down, f.eta, "");
  row[18] = f.left;
  row[21] = "Disk full";
  row[23] = ADDED_S;
  row[24] = FINISHED_S;
  return row;
}

/** µTorrent. */
class UtClient {
  private readonly paused = new Set<string>();

  tryCall(): Promise<Record<string, unknown>> {
    return resolve({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
  }

  call(query: string): Promise<Record<string, unknown>> {
    const action = /^action=(\w+)/.exec(query)?.[1];
    for (const [, k] of query.matchAll(/hash=([^&]+)/g)) {
      if (action === "pause" && RUNS.has(world.downloads.get(k) ?? "failed")) {
        world.stop(k);
        this.paused.add(k);
      } else if ((action === "unpause" && this.paused.delete(k)) || (action === "start" && !this.paused.has(k))) {
        world.start(k);
      } else if (action === "remove" || action === "removedata") {
        world.remove(k);
      }
    }
    if (query.startsWith("action=add-url")) {
      world.add();
    }
    if (query !== "list=1") {
      return resolve({ settings: [] });
    }
    const bits = (f: Facts): number =>
      this.paused.has(f.key)
        ? 128 + 32 + 1
        : say("utorrent", f, {
            loading: 129,
            stalled: 129,
            metadata: 129,
            checking: 130,
            queued: 192,
            stopped: 128,
            finished: 128,
            seeding: 129,
            failed: 144,
          });
    return resolve({ build: 46348, torrents: facts().map(f => webUiRow(f, bits(f), f.size)) });
  }

  close(): void {}
}

/** Hadouken. */
class HkClient {
  call(method: string, params: unknown[] = []): Promise<unknown> {
    switch (method) {
      case "core.getSystemInfo":
        return resolve({ versions: { hadouken: "5.2.0" } });
      case "webui.getSettings":
        return resolve({ settings: [] });
      case "webui.getProperties":
        return resolve({ props: [{ auto_managed: true }] });
      case "webui.list":
        return resolve({
          torrents: facts().map(f => {
            const bits = say("hadouken", f, {
              loading: 129,
              stalled: 129,
              metadata: 129,
              checking: 131,
              queued: 192,
              stopped: 160,
              finished: 160,
              seeding: 129,
              failed: 176,
            });
            const row = webUiRow(f, bits, f.size || -1);
            row[7] = f.done ? row[7] : -1000;
            return row;
          }),
        });
      case "webui.perform": {
        const [verb, keys] = params as [string, string[]];
        world[verb === "pause" ? "stop" : verb === "start" ? "start" : "remove"](...keys);
        break;
      }
      case "webui.addTorrent":
        world.add((params[2] as { paused?: boolean }).paused === true);
        break;
    }
    return resolve(null);
  }

  close(): void {}
}

/** Download Station. */
class DsClient {
  call(api: string, method: string, params: Record<string, string> = {}): Promise<unknown> {
    if (api === "SYNO.DownloadStation.Info") {
      return resolve(method === "getinfo" ? { version_string: "4.1.2-5012", is_manager: true } : { bt_max_upload: 0 });
    }
    if (method === "list") {
      const tasks = facts().map(f => ({
        id: f.key,
        title: f.key,
        type: "bt",
        size: f.size,
        status: say("downloadstation", f, {
          loading: "downloading",
          stalled: "downloading",
          metadata: "downloading",
          checking: "hash_checking",
          queued: "waiting",
          stopped: "paused",
          finished: "paused",
          seeding: "seeding",
          postprocessing: "extracting",
          failed: "error",
        }),
        status_extra: { error_detail: "Disk full" },
        additional: {
          detail: { create_time: ADDED_S, completed_time: FINISHED_S },
          transfer: {
            size_downloaded: f.done,
            size_uploaded: f.done ? UPLOADED : 0,
            speed_download: f.down,
            speed_upload: f.up,
          },
        },
      }));
      return resolve({ tasks });
    }
    if (method === "create") {
      world.add();
      return resolve({});
    }
    if (method === "delete") {
      const ids = (params.id ?? "").split(",");
      world.remove(...ids);
      return resolve(ids.map(id => ({ id, error: 0 })));
    }
    // 405 = not possible in the task's state (recording task-resume-v1)
    const codes = (params.id ?? "").split(",").map(id => {
      const runs = RUNS.has(world.downloads.get(id) ?? "failed");
      return { id, error: runs === (method === "pause") ? 0 : 405 };
    });
    const taken = codes.filter(c => c.error === 0).map(c => c.id);
    if (method === "pause") {
      world.stop(...taken);
    } else if (method === "resume") {
      world.start(...taken);
    }
    return resolve(codes);
  }

  reset(): void {}
  close(): void {}
}

/** NZBVortex. */
class NvClient {
  get(resource: string): Promise<Record<string, unknown>> {
    if (resource === "app/appversion") {
      return resolve({ appversion: "3.5.0" });
    }
    if (resource === "speedlimit") {
      return resolve({ speedlimit_enabled: false });
    }
    if (resource === "nzb") {
      const nzbs = facts().map(f => ({
        id: Number(f.key),
        uiTitle: f.key,
        state: say("nzbvortex", f, {
          loading: 1,
          stalled: 5,
          queued: 0,
          stopped: 1,
          finished: 20,
          postprocessing: 14,
          failed: 22,
        }),
        isPaused: f.s === "stopped",
        totalDownloadSize: f.size,
        downloadedSize: f.done,
        transferedSpeed: f.down,
        statusText: "Disk full",
      }));
      return resolve({ nzbs });
    }
    if (resource === "nzb/add") {
      world.add();
      return resolve({ result: "ok" });
    }
    const [, key, verb] = resource.split("/");
    world[verb === "pause" ? "stop" : verb === "resume" ? "start" : "remove"](key);
    return resolve({ result: "ok" });
  }

  reset(): void {}
  close(): void {}
}

/** The Freebox. */
class FbxClient {
  apiVersion(): Promise<Record<string, unknown>> {
    return resolve({ api_version: "16.0" });
  }

  call(method: string, resource: string, body?: { json?: { status?: string } }): Promise<unknown> {
    if (resource === "downloads/config/") {
      return resolve({ throttling: { normal: { rx_rate: 0, tx_rate: 0 } } });
    }
    if (method === "GET") {
      const tasks = facts().map(f => ({
        id: Number(f.key),
        name: f.key,
        type: "bt",
        status: say("freebox", f, {
          loading: "downloading",
          stalled: "downloading",
          metadata: "downloading",
          checking: "checking",
          queued: "queued",
          stopped: "stopped",
          finished: "stopped",
          seeding: "seeding",
          postprocessing: "extracting",
          failed: "error",
        }),
        size: f.size,
        rx_pct: f.size ? (10_000 * f.done) / f.size : 0,
        rx_bytes: f.done / 2,
        tx_bytes: f.done ? UPLOADED : 0,
        rx_rate: f.down,
        tx_rate: f.up,
        eta: f.eta,
        created_ts: ADDED_S,
        error: f.s === "failed" ? "disk_full" : "none",
      }));
      return resolve(tasks);
    }
    if (method === "POST") {
      return resolve({ id: Number(world.add()) });
    }
    const [, key] = resource.split("/");
    world[method === "DELETE" ? "remove" : body?.json?.status === "stopped" ? "stop" : "start"](key);
    return resolve({});
  }

  reset(): void {}
  close(): void {}
}

for (const [name, client] of [
  ["JdTransport", JdTransport],
  ["QbClient", QbClient],
  ["TrClient", TrClient],
  ["DlClient", DlClient],
  ["SabClient", SabClient],
  ["NzbClient", NzbClient],
  ["AriaClient", AriaClient],
  ["PyClient", PyClient],
  ["RqClient", RqClient],
  ["RtClient", RtClient],
  ["TblClient", TblClient],
  ["FloodClient", FloodClient],
  ["UtClient", UtClient],
  ["HkClient", HkClient],
  ["DsClient", DsClient],
  ["NvClient", NvClient],
  ["FbxClient", FbxClient],
] as const) {
  clients.set(name, client);
}

/**
 * @param info a program of the catalog
 * @returns its dialog, and the dialog's answer that stores a row of exactly this program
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
 * @param answer what the user answers in its dialog, beside a host and the program's name
 * @returns the program row the card stores
 */
function rowOf(info: ProgramInfo, answer: Record<string, unknown>): Record<string, unknown> {
  const { dialog, mode } = dialogOf(info);
  const data = { mode, host: "nas", name: info.label, ...answer };
  return formToRow(dialog, formFromData(data, emptyForm(dialog)), `${info.type}-nas`);
}

/**
 * @param info a program of the catalog
 * @param key a field's key in the dialog's answer
 * @param field the field
 * @returns an answer to the field other than the one the dialog opens with
 */
function otherAnswer(info: ProgramInfo, key: string, field: unknown): unknown {
  const { dialog, mode } = dialogOf(info);
  const now =
    ({ mode, host: "nas", name: info.label } as Record<string, unknown>)[key] ??
    (emptyForm(dialog) as unknown as Record<string, unknown>)[key];
  const options = (field as { options?: unknown }).options;
  const values = Array.isArray(options)
    ? options.map(o => (o as { value?: unknown }).value)
    : options && typeof options === "object"
      ? Object.keys(options)
      : [];
  return values.find(v => v !== now) ?? (typeof now === "boolean" ? !now : typeof now === "string" ? `1${now}` : true);
}

/**
 * A field is the user's choice when another answer changes the stored program, but not how the program is reached.
 *
 * @param info a program of the catalog
 * @param key the field's key in the dialog's answer
 * @param field the field
 * @returns whether the field is a choice
 */
function isChoice(info: ProgramInfo, key: string, field: unknown): boolean {
  const read = (row: Record<string, unknown>): Record<string, unknown> => {
    const [program] = parsePrograms([row], findProgram);
    need(program, `${info.type}: the stored row is not read`);
    return program as unknown as Record<string, unknown>;
  };
  // the program is reached with what the row hands its driver
  const { cfg: reachedBefore, ...before } = read(rowOf(info, {}));
  const { cfg: reachedAfter, ...after } = read(rowOf(info, { [key]: otherAnswer(info, key, field) }));
  return isDeepStrictEqual(reachedBefore, reachedAfter) && !isDeepStrictEqual(before, after);
}

/**
 * @param info a program of the catalog
 * @param ctx the instance's settings
 * @returns the choices of its dialog, by key
 */
function choicesOf(info: ProgramInfo, ctx: FormContext = { takenKeys: [] }): Record<string, unknown> {
  const items = (programForm(dialogOf(info).dialog, ctx) as unknown as { items: Record<string, unknown> }).items;
  return Object.fromEntries(Object.entries(items).filter(([k, f]) => isChoice(info, k, f)));
}

/** What an invented program's downloads are called in the common list. */
const INVENTED_STATUS: Readonly<Record<Situation, Status>> = {
  loading: "downloading",
  stalled: "waiting",
  metadata: "checking",
  checking: "checking",
  queued: "queued",
  stopped: "paused",
  finished: "completed",
  seeding: "seeding",
  postprocessing: "postprocessing",
  failed: "failed",
};
/** A program of tomorrow: no catalog, no registry and no core file knows it, only the lookup handed to the adapter. */
const INVENTED: ProgramEntry = {
  type: "tomorrow",
  needs: [],
  create: () => ({
    type: "tomorrow",
    capabilities: new Set<Capability>(["globalPause", "itemPause", "itemRemove", "add", "itemSpeed", "itemEta"]),
    extras: [],
    poll: () =>
      resolve({
        status: { version: "1", paused: world.held, downloadBps: 0 },
        items: facts().map(f => ({
          key: f.key,
          name: f.key,
          status: world.held && RUNS.has(f.s) ? "paused" : INVENTED_STATUS[f.s],
          sizeBytes: f.size,
          doneBytes: f.done,
          speedBps: f.down,
          etaSeconds: f.eta,
          error: "",
        })),
        complete: true,
      }),
    command: cmd => {
      switch (cmd.kind) {
        case "pauseAll":
        case "resumeAll":
          world.held = cmd.kind === "pauseAll";
          break;
        case "pause":
          world.stop(cmd.key);
          break;
        case "resume":
          world.start(cmd.key);
          break;
        case "remove":
          world.remove(cmd.key);
          break;
        case "add":
          world.add();
          break;
      }
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  }),
};

/** A program this guard runs. */
interface Case {
  name: string;
  type: string;
  row: Record<string, unknown>;
  qbVersion?: string;
}
/** Every program of the catalog — qBittorrent also without a pause of its own — and the one of tomorrow. */
const CASES: readonly Case[] = [
  ...CATALOG.map(info => ({ name: info.type, type: info.type, row: rowOf(info, {}) })),
  {
    name: "qbittorrent 5.2",
    type: "qbittorrent",
    row: rowOf(
      CATALOG.find(p => p.type === "qbittorrent")!,
      {},
    ),
    qbVersion: "v5.2.3",
  },
  { name: "tomorrow", type: "tomorrow", row: { id: "tomorrow-nas", type: "tomorrow", name: "Tomorrow", host: "nas" } },
];

/** One program under the adapter's manager. */
interface Program extends Instance {
  /** The program's device. */
  device: string;
  /** What its driver can do. */
  can: ReadonlySet<Capability>;
  /** The ones its driver refused. */
  refused: string[];
}

/**
 * Starts the adapter's manager with one program, its own driver behind it.
 *
 * @param c the program
 * @param situations what its downloads are doing — keys and names 1, 2, 3 …
 * @param opts the instance's settings
 * @returns the program
 */
async function open(c: Case, situations: readonly Situation[], opts: Partial<ManagerOptions> = {}): Promise<Program> {
  world.set(...situations);
  world.qbVersion = c.qbVersion ?? "v5.3.1";
  const refused: string[] = [];
  program.sent.length = 0;
  let can: ReadonlySet<Capability> = new Set();
  const one = instance(type => {
    const entry = type === INVENTED.type ? INVENTED : findProgram(type);
    return (
      entry && {
        ...entry,
        needs: [],
        create: (cfg, deps): ProgramDriver => {
          const real = entry.create(cfg, deps);
          can = real.capabilities;
          const command = real.command.bind(real);
          return Object.assign(real, {
            command: async (cmd: Parameters<ProgramDriver["command"]>[0]) => {
              try {
                await command(cmd);
              } catch (err: unknown) {
                if (err instanceof RefusedError) {
                  refused.push(JSON.stringify(cmd));
                }
                throw err;
              }
            },
          });
        },
      }
    );
  }, opts);
  await one.manager.start([c.row]);
  await settle();
  return { ...one, device: `${one.a.namespace}.${String(c.row.id)}`, can, refused };
}

/**
 * @param p a program
 * @param name a download
 * @returns its channel in the object tree, if it has one
 */
const channelOf = (p: Program, name: string): string | undefined =>
  [...p.a.objects].find(
    ([id, o]) => id.startsWith(`${p.device}.`) && o.type === "channel" && o.common.name === name,
  )?.[0];

/**
 * The user writes a datapoint; the program is asked once more after it, as the next poll does.
 *
 * @param p a program
 * @param id the datapoint
 * @param value the value
 */
async function write(p: Program, id: string, value: ioBroker.StateValue): Promise<void> {
  await p.manager.onUserWrite(id.slice(`${p.a.namespace}.`.length), value);
  await settle();
  await pollAgain(p);
}

/** What the user sees of a program: whether it is paused, and the status of each download it lists. */
type Seen = Record<string, unknown>;

/**
 * @param p a program
 * @returns what the user sees of it
 */
function seen(p: Program): Seen {
  const downloads = [...p.a.objects].filter(
    ([id]) => id.startsWith(`${p.device}.downloads.`) && id.endsWith(".status"),
  );
  return {
    paused: p.a.states.get(`${p.device}.paused`),
    ...Object.fromEntries(
      downloads.map(([id]) => {
        const channel = p.a.objects.get(id.slice(0, -".status".length));
        return [channel?.common.name as string, p.a.states.get(id)];
      }),
    ),
  };
}

/** Datapoints that carry the download's own text or time — nothing a program could show differently. */
const OWN = new Set(["added", "category"]);

/**
 * @param p a program
 * @param name a download
 * @returns the value of each of its datapoints, by id below the download
 */
function valuesOf(p: Program, name: string): Map<string, unknown> {
  const channel = channelOf(p, name);
  expect(channel, `${p.device} shows download ${name}`).toBeDefined();
  const own = [...p.a.states].filter(([id]) => id.startsWith(`${channel}.`));
  return new Map(own.map(([id, v]) => [id.slice(`${channel}.`.length), v] as const).filter(([id]) => !OWN.has(id)));
}

/**
 * Presses every switch and button of a program.
 *
 * @param p the program
 */
async function pressAll(p: Program): Promise<void> {
  for (const [id, o] of [...p.a.objects]) {
    if (id.startsWith(`${p.device}.`) && o.type === "state" && o.common.write && o.common.type === "boolean") {
      await p.manager.onUserWrite(id.slice(`${p.a.namespace}.`.length), true);
      await settle();
    }
  }
}

/**
 * @param p a program
 * @returns all it does for the user: each object and value, and each call that reached the program
 */
const everything = (p: Program): unknown[] => [
  Object.fromEntries(p.a.objects),
  Object.fromEntries(p.a.states),
  structuredClone(program.sent),
];

describe("D-13 every decision holds for every program, with the same result for the user", () => {
  it("gives every program the same datapoints in the same form", async () => {
    const first = new Map<string, { name: string; form: unknown }>();
    for (const c of CASES) {
      const p = await open(c, ["loading"]);
      const channel = channelOf(p, "1");
      expect(channel, `${c.name} shows its download`).toBeDefined();
      for (const [id, o] of p.a.objects) {
        if (o.type !== "state" || !id.startsWith(`${p.device}.`)) {
          continue;
        }
        const { name: _name, desc: _desc, ...form } = o.common;
        const at = id.startsWith(`${channel}.`)
          ? `downloads.*.${id.slice(`${channel}.`.length)}`
          : id.slice(p.device.length + 1);
        const known = first.get(at);
        if (known) {
          expect(form, `${c.name} ${at}, as at ${known.name}`).toEqual(known.form);
        } else {
          first.set(at, { name: c.name, form });
        }
      }
    }
  });

  it("shows the same values for the same download, whatever the program", async () => {
    for (const situation of ["loading", "stopped", "finished", "failed"] as const) {
      const first = new Map<string, { name: string; value: unknown }>();
      for (const c of CASES) {
        for (const [id, value] of valuesOf(await open(c, [situation]), "1")) {
          // the words of an error are the program's own; that there is one is not
          const shown = id === "error" ? value !== "" : value;
          const known = first.get(id);
          if (known) {
            expect(shown, `${c.name} ${situation} ${id}, as at ${known.name}`).toEqual(known.value);
          } else {
            first.set(id, { name: c.name, value: shown });
          }
        }
      }
    }
  });

  it("pauses and resumes every program with the same result", async () => {
    for (const c of CASES) {
      const p = await open(c, ["loading", "stopped", "finished"]);
      const running = { paused: false, 1: "downloading", 2: "paused", 3: "completed" };
      const held = { paused: true, 1: "paused", 2: "paused", 3: "completed" };
      expect(seen(p), c.name).toEqual(running);
      await write(p, `${p.device}.paused`, true);
      expect(seen(p), `${c.name} paused`).toEqual(held);
      await write(p, `${p.device}.paused`, false);
      expect(seen(p), `${c.name} resumed`).toEqual(running);
      await write(p, `${p.a.namespace}.summary.pauseAll`, true);
      expect(seen(p), `${c.name} paused with all`).toEqual(held);
      await write(p, `${p.a.namespace}.summary.pauseAll`, false);
      expect(seen(p), `${c.name} resumed with all`).toEqual(running);
    }
  });

  it("pauses and resumes a single download with the same result, wherever the program can", async () => {
    for (const c of CASES) {
      const p = await open(c, ["loading", "stopped"]);
      const single = `${channelOf(p, "1")}.paused`;
      expect(p.a.objects.has(single), c.name).toBe(p.can.has("itemPause"));
      // pyLoad pauses no single download, so it offers none
      expect(p.can.has("itemPause"), c.name).toBe(c.type !== "pyload");
      if (!p.can.has("itemPause")) {
        continue;
      }
      await write(p, single, true);
      expect(seen(p), `${c.name} paused`).toEqual({ paused: false, 1: "paused", 2: "paused" });
      await write(p, single, false);
      expect(seen(p), `${c.name} resumed`).toEqual({ paused: false, 1: "downloading", 2: "paused" });
    }
  });

  it("removes a finished download at every program with the same result", async () => {
    for (const c of CASES) {
      const p = await open(c, ["loading", "finished"]);
      await write(p, `${channelOf(p, "2")}.remove`, true);
      expect(seen(p), c.name).toEqual({ paused: false, 1: "downloading" });
      expect([...world.downloads.keys()], c.name).toEqual(["1"]);
    }
  });

  it("offers at a program nothing the program cannot reach there", async () => {
    for (const c of CASES) {
      const p = await open(c, ["loading"]);
      const channel = channelOf(p, "1");
      const cannot = (d: { capability?: Capability }): boolean =>
        d.capability !== undefined && !p.can.has(d.capability);
      for (const d of PROGRAM_DATAPOINTS.filter(cannot)) {
        expect(p.a.objects.has(`${p.device}.${d.id}`), `${c.name} ${d.id}`).toBe(false);
      }
      for (const d of ITEM_DATAPOINTS.filter(cannot)) {
        expect(p.a.objects.has(`${channel}.${d.id}`), `${c.name} downloads.*.${d.id}`).toBe(false);
      }
      // nor a switch or button its driver refuses, wherever the download stands and whatever the settings say
      for (const situation of ["loading", "finished", "failed"] as const) {
        for (const deleteFiles of [false, true]) {
          const pressed = await open(c, [situation], { deleteFiles });
          await pressAll(pressed);
          expect(pressed.refused, `${c.name} ${situation}, files ${String(deleteFiles)}`).toEqual([]);
        }
      }
    }
  });

  it("offers on a card no choice that changes nothing for the user there", async () => {
    for (const info of CATALOG) {
      for (const [key, field] of Object.entries(choicesOf(info))) {
        let effect = false;
        for (const situation of ["loading", "finished", "failed"] as const) {
          const outcomes: { ids: string[]; all: unknown }[] = [];
          for (const row of [rowOf(info, {}), rowOf(info, { [key]: otherAnswer(info, key, field) })]) {
            const p = await open({ name: info.type, type: info.type, row }, [situation]);
            const ids = [...p.a.objects.keys()].filter(id => id.startsWith(p.device));
            await pressAll(p);
            expect(p.refused, `${info.type} ${key} ${situation}`).toEqual([]);
            outcomes.push({ ids, all: everything(p) });
          }
          const [before, after] = outcomes;
          // an answer that only takes a datapoint away is not carried out; a program switched off has none at all
          const carriedOut = after.ids.length === 0 || before.ids.every(id => after.ids.includes(id));
          effect ||= carriedOut && !isDeepStrictEqual(before.all, after.all);
        }
        expect(effect, `${info.type} ${key}`).toBe(true);
      }
    }
  });

  it("asks no question of its own at a single program: every program that can carry out a choice offers the same", async () => {
    const offered = new Map<string, { info: ProgramInfo; field: unknown }>();
    for (const deleteFilesAll of [false, true]) {
      offered.clear();
      for (const info of CATALOG) {
        for (const [key, field] of Object.entries(choicesOf(info, { takenKeys: [], deleteFilesAll }))) {
          const first = offered.get(key);
          if (first) {
            expect(field, `${info.type} ${key}, as at ${first.info.type}`).toEqual(first.field);
          } else {
            offered.set(key, { info, field });
          }
        }
      }
    }
    // a program that does not offer a choice cannot carry it out: the answer changes nothing there
    for (const info of CATALOG) {
      const own = choicesOf(info);
      const base = rowOf(info, {});
      for (const [key, { info: at, field }] of offered) {
        if (key in own) {
          continue;
        }
        const before = rowOf(at, {});
        const after = rowOf(at, { [key]: otherAnswer(at, key, field) });
        const answer = Object.fromEntries(Object.entries(after).filter(([k, v]) => !isDeepStrictEqual(before[k], v)));
        for (const situation of ["loading", "finished", "failed"] as const) {
          const outcomes: unknown[] = [];
          for (const row of [base, { ...base, ...answer }]) {
            const p = await open({ name: info.type, type: info.type, row }, [situation]);
            await pressAll(p);
            outcomes.push(everything(p));
          }
          expect(outcomes[1], `${info.type} ${key} ${situation}`).toEqual(outcomes[0]);
        }
      }
    }
  });

  it("gives every program the same choice the user makes in the admin for a link added during the pause", async () => {
    for (const c of CASES) {
      for (const addResumes of [false, true]) {
        const p = await open(c, ["loading"], { addResumes });
        await write(p, `${p.device}.paused`, true);
        await write(p, `${p.device}.add`, "http://192.0.2.9/file");
        const { paused, 2: added } = seen(p);
        const where = `${c.name}, a new link resumes the program: ${String(addResumes)}`;
        expect(paused, where).toBe(!addResumes);
        expect(added === "paused", where).toBe(!addResumes);
      }
    }
  });
});
