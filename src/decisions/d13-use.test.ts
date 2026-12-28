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
import { parsePrograms } from "../lib/core/config";
import { ITEM_DATAPOINTS, PROGRAM_DATAPOINTS } from "../lib/core/datapoints";
import { ProtocolError, RefusedError } from "../lib/core/errors";
import type { Capability, ProgramDriver, ProgramEntry, Status } from "../lib/core/model";
import type { ProgramStore } from "../lib/core/store";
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
vi.mock("../lib/programs/flood/client", mocked("FloodClient"));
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

// The programs, for commands (`d13.test.ts` reads their values): one world for all of them — the same downloads in the same situations, told in each program's own
// words. Each class answers as its program's client does and carries out on the world what the adapter asks.

/** The situations a download can be in, whatever the program. */
type Situation = "loading" | "queued" | "stopped" | "finished" | "failed";

const SIZE = 1_000_000_000;
const RATE = 2_000_000;
const RUNS: ReadonlySet<Situation> = new Set<Situation>(["loading", "queued"]);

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
        this.downloads.set(k, "stopped");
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
}

const facts = (): Facts[] =>
  [...world.downloads].map(([key, own]) => {
    const done = own === "finished" ? SIZE : SIZE / 4;
    return {
      key,
      s: world.held && own === "loading" ? "queued" : own,
      size: SIZE,
      done,
      left: SIZE - done,
      down: RATE,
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
      queued: {},
      stopped: { enabled: false },
      finished: { finished: true, advancedStatus: { FinalLinkState: { id: "FINISHED" } } },
      failed: { status: "Disk full", advancedStatus: { FinalLinkState: { id: "FAILED" } } },
    };
    const link = (f: Facts): Record<string, unknown> => ({
      uuid: 100 + Number(f.key),
      packageUUID: Number(f.key),
      name: f.key,
      enabled: true,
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
            return { uuid: Number(f.key), name: f.key, ...own };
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
          // the pause of 5.3 leaves a torrent's own state as it was
          queued: world.held ? "stalledDL" : "queuedDL",
          stopped: "stoppedDL",
          finished: "stoppedUP",
          failed: "error",
        });
        return [f.key, { name: f.key, state, size: f.size, completed: f.done, dlspeed: f.down }];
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
              queued: 3,
              stopped: 0,
              finished: 0,
              failed: 0,
            }),
            // a tracker that does not answer is no failure of the download, running or stopped
            error: f.s === "failed" ? 3 : 2,
            error_string: f.s === "failed" ? "Disk full" : "Tracker gone",
            percent_done: f.done / f.size,
            metadata_percent_complete: 1,
            size_when_done: f.size,
            left_until_done: f.left,
            rate_download: f.down,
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
                  queued: world.held ? "Paused" : "Queued",
                  stopped: "Paused",
                  finished: "Paused",
                  failed: "Error",
                }),
                progress: (100 * f.done) / f.size,
                total_wanted: f.size,
                total_done: f.done,
                download_payload_rate: f.down,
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
    const past: ReadonlySet<Situation> = new Set<Situation>(["finished", "failed"]);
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
            queued: "Queued",
            stopped: "Paused",
          }),
          mb: mib(f.size),
          mbleft: mib(f.left),
        }));
      return resolve({ queue: { version: "5.2.0", paused: world.held, slots } });
    } else if (mode === "history") {
      const slots = facts()
        .filter(f => past.has(f.s))
        .map(f => ({
          nzo_id: f.key,
          name: f.key,
          status: say("sabnzbd", f, { finished: "Completed", failed: "Failed" }),
          bytes: f.size,
          downloaded: f.done,
          fail_message: f.s === "failed" ? "Disk full" : "",
        }));
      return resolve({ history: { slots, last_history_update: 1 } });
    } else if (mode === "pause" || mode === "resume") {
      world.held = mode === "pause";
    }
    return resolve({ status: true });
  }

  close(): void {}
}

/** NZBGet. */
class NzbClient {
  call(method: string, params: unknown[] = []): Promise<unknown> {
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
              }),
              ...lo("FileSize", f.size),
              ...lo("RemainingSize", f.left),
              ...lo("PausedSize", 0),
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
              ...lo("FileSize", f.size),
              ...lo("DownloadedSize", f.done),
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
              queued: 3,
              stopped: 9,
              finished: 0,
              failed: 8,
            });
            const links = [{ fid: Number(f.key), status, size: f.size, error: "Disk full" }];
            return { pid: Number(f.key), name: f.key, links };
          }),
        );
      case "status_downloads":
        return resolve(
          facts()
            .filter(f => f.s === "loading")
            .map(f => ({ fid: Number(f.key), bleft: f.left, speed: f.down })),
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
        queued: "waiting",
        stopped: "paused",
        finished: "paused",
        failed: "error",
      }),
      seeder: String(!f.left),
      totalLength: String(f.size),
      completedLength: String(f.done),
      downloadSpeed: String(f.down),
      bittorrent: { info: { name: f.key } },
      errorMessage: "Disk full",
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
    if (method === "aria2.getSessionInfo") {
      return resolve({ sessionId: "one run" });
    }
    const s = world.downloads.get(params[0]) ?? "failed";
    if (method === "aria2.pause") {
      if (!RUNS.has(s)) {
        return Promise.reject(new ProtocolError(`GID#${params[0]} cannot be paused now`));
      }
      world.stop(params[0]);
    } else if (method === "aria2.unpause") {
      if (s !== "stopped") {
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
          stopped: "paused",
          finished: "paused",
          failed: "error",
        });
        const live = { download_speed: speed(f.down) };
        const stats = {
          state,
          finished: f.left === 0,
          total_bytes: f.size,
          progress_bytes: f.done,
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
        stopped: 0,
        finished: 0,
        failed: 0,
      });
      const flags = [on, 1, on, f.left ? 0 : 1, 0, 0];
      const bytes = [f.size, f.done, f.down, 0, 0, 0, 0];
      const message = f.s === "failed" ? "Disk full" : "Tracker: [Timed out]";
      return [f.key, f.key, ...flags, ...bytes, message, "", 0, 0, this.marked.has(f.key) ? "1" : ""];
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
            queued: "QUEUED",
            stopped: "STOPPED",
            finished: "STOPPED",
            failed: "STOPPED_ON_ERROR",
          }),
          progress: f.done / f.size,
          size: f.size,
          speed_down: f.down,
          error: f.s === "failed" ? "'Disk full'" : "",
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
      queued: ["downloading", "queued"],
      stopped: ["stopped"],
      finished: ["stopped", "complete"],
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
        percentComplete: (100 * f.done) / f.size,
        sizeBytes: f.size,
        bytesDone: f.done,
        downRate: f.down,
        message: f.s === "failed" ? "Disk full" : "OK",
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
 * @returns the row µTorrent and Hadouken list it with
 */
function webUiRow(f: Facts, bits: number): unknown[] {
  const row: unknown[] = Array.from({ length: 30 }, () => 0);
  const progress = (1000 * f.done) / f.size;
  row.splice(0, 5, f.key, bits, f.key, f.size, progress);
  row[9] = f.down;
  row[18] = f.left;
  row[21] = "Disk full";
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
            queued: 192,
            stopped: 128,
            finished: 128,
            failed: 144,
          });
    return resolve({ build: 46348, torrents: facts().map(f => webUiRow(f, bits(f))) });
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
              queued: 192,
              stopped: 160,
              finished: 160,
              failed: 176,
            });
            return webUiRow(f, bits);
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
          queued: "waiting",
          stopped: "paused",
          finished: "paused",
          failed: "error",
        }),
        status_extra: { error_detail: "Disk full" },
        additional: {
          transfer: {
            size_downloaded: f.done,
            speed_download: f.down,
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
          queued: 0,
          stopped: 1,
          finished: 20,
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
          queued: "queued",
          stopped: "stopped",
          finished: "stopped",
          failed: "error",
        }),
        size: f.size,
        rx_pct: (10_000 * f.done) / f.size,
        rx_bytes: f.done,
        rx_rate: f.down,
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
  queued: "queued",
  stopped: "paused",
  finished: "completed",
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
          etaSeconds: null,
          error: "",
        })),
        complete: true,
      }),
    command: cmd => {
      program.sent.push([JSON.stringify(cmd)]);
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
interface Program {
  /** The adapter it runs in. */
  a: Instance;
  /** The program's device. */
  device: string;
  /** What its driver can do. */
  can: ReadonlySet<Capability>;
  /** The ones its driver refused. */
  refused: string[];
}

/**
 * Starts the adapter with one program, its own driver behind it.
 *
 * @param c the program
 * @param situations what its downloads are doing — keys and names 1, 2, 3 …
 * @param settings the instance's settings that are not a new instance's
 * @returns the program
 */
async function open(c: Case, situations: readonly Situation[], settings: Settings = {}): Promise<Program> {
  world.set(...situations);
  world.qbVersion = c.qbVersion ?? "v5.3.1";
  const refused: string[] = [];
  program.sent.length = 0;
  let can: ReadonlySet<Capability> = new Set();
  const a = new DownloadManagerAdapter({}, type => {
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
  });
  folder.at ||= mkdtempSync(join(tmpdir(), "dl-manager-d13-"));
  a.config = { ...structuredClone(native), ...settings };
  await a.programs.write([{ ...c.row, idScheme: 3 }]);
  await a.emit("ready");
  await settle();
  // the first query may come only after the first interval
  await pollAgain(a);
  return { a, device: `${a.namespace}.${String(c.row.id)}`, can, refused };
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
  await p.a.emit("stateChange", id, { val: value, ack: false });
  await settle();
  await pollAgain(p.a);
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
    paused: p.a.states.get(`${p.device}.paused`)?.val,
    ...Object.fromEntries(
      downloads.map(([id]) => {
        const channel = p.a.objects.get(id.slice(0, -".status".length));
        return [channel?.common.name as string, p.a.states.get(id)?.val];
      }),
    ),
  };
}

/**
 * Presses every switch and button of a program.
 *
 * @param p the program
 */
async function pressAll(p: Program): Promise<void> {
  for (const [id, o] of [...p.a.objects]) {
    if (id.startsWith(`${p.device}.`) && o.type === "state" && o.common.write && o.common.type === "boolean") {
      await p.a.emit("stateChange", id, { val: true, ack: false });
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
  Object.fromEntries([...p.a.states].map(([id, { val }]) => [id, val])),
  structuredClone(program.sent),
];

/** Holds what one program shows against the first one that offers the same — never against a value of this guard. */
class Same {
  private readonly first = new Map<string, { name: string; value: unknown }>();
  private readonly compared = new Set<string>();

  /**
   * @param name the program
   * @param what what is compared
   * @param value what this program shows there
   */
  check(name: string, what: string, value: unknown): void {
    const known = this.first.get(what);
    if (known) {
      this.compared.add(what);
      expect(value, `${name}: ${what}, as at ${known.name}`).toEqual(known.value);
    } else {
      this.first.set(what, { name, value });
    }
  }

  /** One program alone would be compared with nothing. */
  end(): void {
    need(
      this.first.size > 0 && this.compared.size === this.first.size,
      "something is offered by fewer than two programs",
    );
  }
}

/** A field of the settings page. */
interface Item {
  type: string;
  hidden?: unknown;
  options?: { value: unknown }[];
  min?: number;
  max?: number;
}

/** The values core decision D-06 names for a setting — they stand also when the settings page does not offer them. */
const NAMED: Readonly<Record<string, readonly unknown[]>> = { treeScope: ["all", "withoutCompleted", "unfinished"] };

/**
 * @param key the setting
 * @param now the value of a new instance
 * @param item the setting's field on the settings page, if it has one
 * @returns the other values the user can give it
 */
function otherValues(key: string, now: unknown, item: Item | undefined): unknown[] {
  if (typeof now === "number" || item?.type === "number") {
    const [min, max] = [item?.min ?? 0, item?.max ?? 1000];
    return [min, min + 1, max].filter(v => v !== now);
  }
  const choices = [...(NAMED[key] ?? []), ...(item?.options ?? []).map(o => o.value)];
  if (choices.length) {
    return [...new Set(choices)].filter(v => v !== now);
  }
  return typeof now === "string" ? [`1${now}`] : item === undefined || item.type === "checkbox" ? [now !== true] : [];
}

/** Something the user does at a program, by the datapoints it takes. */
interface Deed {
  name: string;
  downloads: Situation[];
  /** The datapoints written one after the other — below the program, or below its download 2 — and the value. */
  writes: [string, ioBroker.StateValue][];
}
const DEEDS: readonly Deed[] = [
  { name: "nothing", downloads: ["loading", "finished"], writes: [] },
  {
    name: "pause and resume all",
    downloads: ["loading", "finished"],
    writes: [
      ["paused", true],
      ["paused", false],
    ],
  },
  { name: "pause one", downloads: ["finished", "loading"], writes: [["2.paused", true]] },
  { name: "remove one", downloads: ["loading", "finished"], writes: [["2.remove", true]] },
  {
    name: "add a link while paused",
    downloads: [],
    writes: [
      ["paused", true],
      ["add", "http://192.0.2.9/file"],
    ],
  },
];
const known = new Map<string, { seen: Seen; sent: string[][] } | undefined>();

/**
 * @param c a program
 * @param deed what the user does there
 * @param settings the instance's settings that are not a new instance's
 * @returns what the user sees and what reached the program, undefined where the program does not offer it
 */
async function done(c: Case, deed: Deed, settings: Settings): Promise<{ seen: Seen; sent: string[][] } | undefined> {
  const id = JSON.stringify([c.name, deed.name, settings]);
  if (!known.has(id)) {
    const p = await open(c, deed.downloads, settings);
    let offered = true;
    for (const [where, value] of deed.writes) {
      const at = where.startsWith("2.") ? `${channelOf(p, "2")}${where.slice(1)}` : `${p.device}.${where}`;
      offered &&= p.a.objects.has(at);
      if (offered) {
        await write(p, at, value);
      }
    }
    known.set(id, offered ? { seen: seen(p), sent: structuredClone(program.sent) } : undefined);
  }
  return known.get(id);
}

// One case per program or deed where each starts the adapter many times: a case beyond its time limit runs on and
// disturbs the next ones.
describe("D-13 what the user does has the same result at every program", () => {
  it("pauses and resumes every program that offers it with the same result, also one without a pause of its own (qBittorrent 5.2)", async () => {
    const same = new Same();
    for (const c of CASES) {
      const p = await open(c, ["loading", "stopped", "finished"]);
      for (const id of [`${p.device}.paused`, `${p.a.namespace}.summary.pauseAll`]) {
        if (!p.a.objects.has(`${p.device}.paused`)) {
          continue;
        }
        const by = id.slice(id.lastIndexOf(".") + 1);
        await write(p, id, true);
        same.check(c.name, `${by} on`, seen(p));
        await write(p, id, false);
        same.check(c.name, `${by} off`, seen(p));
      }
    }
    same.end();
  });

  it("pauses and resumes a single download with the same result, wherever it is offered", async () => {
    const same = new Same();
    for (const c of CASES) {
      const p = await open(c, ["loading", "stopped"]);
      const single = `${channelOf(p, "1")}.paused`;
      if (!p.a.objects.has(single)) {
        continue;
      }
      await write(p, single, true);
      same.check(c.name, "one download paused", seen(p));
      await write(p, single, false);
      same.check(c.name, "one download resumed", seen(p));
    }
    same.end();
  });

  it("removes a download with the same result, wherever it is offered", async () => {
    const same = new Same();
    for (const c of CASES) {
      const p = await open(c, ["loading", "finished"]);
      const remove = `${channelOf(p, "2")}.remove`;
      if (!p.a.objects.has(remove)) {
        continue;
      }
      await write(p, remove, true);
      same.check(c.name, "what the user sees after a removal", seen(p));
      same.check(c.name, "what the program still lists after a removal", [...world.downloads.keys()]);
    }
    same.end();
  });

  it.each(CASES)("offers at $name nothing that cannot be reached there", async c => {
    const p = await open(c, ["loading"]);
    const channel = channelOf(p, "1");
    const cannot = (d: { capability?: Capability }): boolean => d.capability !== undefined && !p.can.has(d.capability);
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
  });

  it.each(CATALOG)("offers on the card of $type no choice that changes nothing for the user there", async info => {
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

  const { items } = read("admin/jsonConfig.json") as { items: Record<string, Item> };
  const settings = [...new Set([...Object.keys(native), ...Object.keys(items), "addResumes"])].flatMap(key =>
    otherValues(key, native[key], items[key]).flatMap(value => DEEDS.map(deed => ({ key, value, deed }))),
  );
  it.each(settings)(
    "offers the setting $key on the settings page if it changes what the downloads do, and it works at no program alone: $value, $deed.name",
    async ({ key, value, deed }) => {
      const same = new Same();
      let works = false;
      for (const c of CASES) {
        const before = await done(c, deed, {});
        const after = await done(c, deed, { [key]: value });
        // what a program cannot do as the setting says it does not offer
        if (before && after) {
          const effect = !isDeepStrictEqual(before, after);
          works ||= effect;
          same.check(c.name, `${key} ${String(value)}: it changes "${deed.name}"`, effect);
          same.check(c.name, `${key} ${String(value)}: what the user sees after "${deed.name}"`, after.seen);
        }
      }
      // that something is compared shows the deed every program has; a setting may take another one away
      if (deed.writes.length === 0) {
        same.end();
      }
      if (works) {
        const item = items[key];
        expect(item && item.hidden !== true && item.hidden !== "true", `${key} stands on the page`).toBe(true);
      }
    },
  );
});
