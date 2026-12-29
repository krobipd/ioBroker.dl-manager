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
import { ProtocolError, RefusedError } from "../lib/core/errors";
import type { ProgramDriver, ProgramEntry } from "../lib/core/model";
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

/** The stand-in clients below, filled in once their classes exist — a mock stands above every class of the file. */
const clients = vi.hoisted(() => new Map<string, new () => object>());
const standIn = vi.hoisted(() => (name: string): new () => object => {
  return class {
    constructor() {
      return new (clients.get(name)!)();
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

// The programs, as in `d13-use.test.ts`: one world for all of them — the same downloads in the same situations, told in
// each program's own words. Each class answers as its program's client does and carries out on the world what the adapter asks.

/** The situations a download can be in, whatever the program. */
type Situation = "loading" | "queued" | "stopped" | "finished" | "failed";

const SIZE = 1_000_000_000;
const RATE = 2_000_000;
const RUNS: ReadonlySet<Situation> = new Set<Situation>(["loading", "queued"]);

/** The world all clients show. */
class World {
  downloads = new Map<string, Situation>();
  /** The downloads whose files are on the disk. */
  files = new Set<string>();
  held = false;

  set(...downloads: Situation[]): void {
    this.downloads = new Map(downloads.map((s, i) => [String(i + 1), s]));
    this.files = new Set(this.downloads.keys());
    this.held = false;
  }

  /** @returns what stands in the program: its downloads, whether each one runs, and the files on the disk */
  stands(): { runs: Record<string, boolean>; files: string[] } {
    const runs = [...this.downloads].map(([key, s]) => [key, !this.held && RUNS.has(s)]);
    return { runs: Object.fromEntries(runs) as Record<string, boolean>, files: [...this.files] };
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
    this.files.add(key);
    return key;
  }

  /**
   * @param files the program deletes the files too
   * @param keys the downloads it removes
   */
  remove(files: boolean, ...keys: string[]): void {
    for (const k of keys) {
      this.downloads.delete(k);
      if (files) {
        this.files.delete(k);
      }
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
        world.remove(path.endsWith("cleanup"), ...(params[1] as number[]).map(String));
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
      return resolve({ text: "v5.3.1", json: () => ({}) });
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
    const server_state = { session_state: world.held };
    return resolve({ text: "", json: () => ({ full_update: true, rid: 1, torrents, server_state }) });
  }

  post(method: string, params: Record<string, string | undefined> = {}): Promise<string> {
    const keys = params.hashes?.split("|") ?? [];
    if (method === "torrents/stop") {
      world.stop(...keys);
    } else if (method === "torrents/start") {
      world.start(...keys);
    } else if (method === "torrents/delete") {
      world.remove(params.deleteFiles === "true", ...keys);
    } else if (method === "torrents/add") {
      world.add(params.stopped === "true");
    } else if (method === "transfer/pauseSession" || method === "transfer/resumeSession") {
      world.held = method === "transfer/pauseSession";
    }
    return resolve("");
  }

  close(): void {}
}

/** Transmission and Vuze. */
class TrClient {
  call(
    method: string,
    params: { ids?: string[]; paused?: boolean; delete_local_data?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case "torrent_remove":
        world.remove(params.delete_local_data === true, ...(params.ids ?? []));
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
        world.remove(params[1] === true, String(params[0]));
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
      // the files of a finished job stay whatever is asked (api.py, history delete)
      world.remove(params.del_files === "1" && world.downloads.get(value) !== "finished", value);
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
        const own = keys.map(String);
        if (action === "GroupPause" || action === "GroupResume") {
          world[action === "GroupPause" ? "stop" : "start"](...own);
        } else {
          // out of the history go only the files of a failed job
          world.remove(action === "GroupFinalDelete" || world.downloads.get(own[0]) === "failed", ...own);
        }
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
      world.remove(false, ...(params.package_ids ?? []).map(String));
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
      world.remove(false, params[0]);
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
      world.remove(verb === "delete", key);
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
      world.remove(false, key);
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
  send(method: string, path: string, json?: { state?: string; remove_data?: boolean }): Promise<unknown> {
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
    if (method === "DELETE") {
      world.remove(json?.remove_data === true, key);
    } else {
      world[json?.state === "stop" ? "stop" : "start"](key);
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
        world.remove(action === "removedata", k);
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
        if (verb === "pause" || verb === "start") {
          world[verb === "pause" ? "stop" : "start"](...keys);
        } else {
          world.remove(verb === "removedata", ...keys);
        }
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
          finished: "finished",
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
      for (const id of ids) {
        world.remove(world.downloads.get(id) !== "finished", id);
      }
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
    if (verb === "pause" || verb === "resume") {
      world[verb === "pause" ? "stop" : "start"](key);
    } else {
      world.remove(verb === "cancelDelete", key);
    }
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
    const [, key, erase] = resource.split("/");
    if (method === "DELETE") {
      world.remove(erase === "erase", key);
    } else {
      world[body?.json?.status === "stopped" ? "stop" : "start"](key);
    }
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

/** What a program row says about how the program is reached: its address and its login. */
const REACHED = ["host", "port", "https", "path", "username", "password", "apiKey", "device", "deviceId"];

/**
 * A field decides how a program is reached when its answer changes the address or the login of the requests; every other
 * field that changes the program's row is the user's choice, wherever the answer goes.
 *
 * @param info a program of the catalog
 * @param key the field's key in the dialog's answer
 * @param field the field
 * @returns whether the field is a choice
 */
function isChoice(info: ProgramInfo, key: string, field: unknown): boolean {
  const read = (row: Record<string, unknown>): [unknown, unknown] => {
    const [program] = parsePrograms([row], findProgram);
    need(program, `${info.type}: the stored row is not read`);
    const cfg = program.cfg as unknown as Record<string, unknown>;
    return [REACHED.map(k => cfg[k]), program];
  };
  const [reachedBefore, before] = read(rowOf(info, {}));
  const [reachedAfter, after] = read(rowOf(info, { [key]: otherAnswer(info, key, field) }));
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

/** One program under the adapter's manager. */
interface Program {
  /** The adapter it runs in. */
  a: Instance;
  /** The program's device. */
  device: string;
  /** The ones its driver refused. */
  refused: string[];
}

/**
 * Starts the adapter with one program, its own driver behind it.
 *
 * @param row the program's row
 * @param situations what its downloads are doing — keys and names 1, 2, 3 …
 * @returns the program
 */
async function open(row: Record<string, unknown>, ...situations: Situation[]): Promise<Program> {
  world.set(...situations);
  const refused: string[] = [];
  const a = new DownloadManagerAdapter({}, type => {
    const entry = findProgram(type);
    return (
      entry && {
        ...entry,
        needs: [],
        create: (cfg, deps): ProgramDriver => {
          const real = entry.create(cfg, deps);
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
  a.config = structuredClone(native);
  await a.programs.write([{ ...row, idScheme: 3 }]);
  await a.emit("ready");
  await settle();
  // the first query may come only after the first interval
  await pollAgain(a);
  return { a, device: `${a.namespace}.${String(row.id)}`, refused };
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

/** What came of an answer: what the user sees, and what stands in the program. */
interface Outcome {
  /** The program's datapoints before anything was pressed. */
  ids: string[];
  /** Every object and value of the instance. */
  seen: unknown;
  /** What stood in the program at first, and what stands there after every switch and button was pressed. */
  first: unknown;
  stands: unknown;
}
const SITUATIONS = ["loading", "finished", "failed"] as const;
const known = new Map<string, Outcome>();

/**
 * @param row a program's row
 * @param situation what its download is doing
 * @returns what comes of pressing every switch and button there
 */
async function outcome(row: Record<string, unknown>, situation: Situation): Promise<Outcome> {
  const id = JSON.stringify([row, situation]);
  const old = known.get(id);
  if (old) {
    return old;
  }
  const p = await open(row, situation);
  const ids = [...p.a.objects.keys()].filter(at => at.startsWith(p.device));
  const first = world.stands();
  await pressAll(p);
  expect(p.refused, `${String(row.type)} ${situation}`).toEqual([]);
  const values = [...p.a.states].map(([at, { val }]) => [at, val]);
  const now = {
    ids,
    seen: [Object.fromEntries(p.a.objects), Object.fromEntries(values)],
    first,
    stands: world.stands(),
  };
  known.set(id, now);
  return now;
}

/** A choice, at the first card that offers it. */
interface Offered {
  info: ProgramInfo;
  field: unknown;
  /** The dialogs that offer it — two programs of one dialog are one card. */
  dialogs: Set<DialogType>;
}

/**
 * @param ctx the instance's settings
 * @returns every choice any card offers, by key
 */
function offeredChoices(ctx?: FormContext): Map<string, Offered> {
  const offered = new Map<string, Offered>();
  for (const info of CATALOG) {
    for (const [key, field] of Object.entries(choicesOf(info, ctx))) {
      const at = offered.get(key) ?? { info, field, dialogs: new Set() };
      at.dialogs.add(dialogOf(info).dialog);
      offered.set(key, at);
    }
  }
  return offered;
}

/**
 * @param at a choice at a card
 * @param at.info the program of the card
 * @param at.field the choice there
 * @param key its key
 * @returns the row of either answer there
 */
const answers = (at: { info: ProgramInfo; field: unknown }, key: string): [Row, Row] => [
  rowOf(at.info, {}),
  rowOf(at.info, { [key]: otherAnswer(at.info, key, at.field) }),
];
/** A program's row. */
type Row = Record<string, unknown>;

/**
 * Whether the program itself does something else with the other answer: other downloads or files stand there than with
 * the first one. A program that is simply left alone does nothing — that is the adapter's doing.
 *
 * @param at a choice at a card
 * @param key its key
 * @returns whether the choice is carried out by the program
 */
async function inProgram(at: Offered, key: string): Promise<boolean> {
  for (const situation of SITUATIONS) {
    const [one, other] = [await outcome(answers(at, key)[0], situation), await outcome(answers(at, key)[1], situation)];
    const acts = (o: Outcome): boolean => !isDeepStrictEqual(o.first, o.stands);
    if (acts(one) && acts(other) && !isDeepStrictEqual(one.stands, other.stands)) {
      return true;
    }
  }
  return false;
}

// One case per program: each starts the adapter many times, and a case beyond its time limit runs on and disturbs the
// next ones.
describe("D-13 what the user is asked is the same at every program", { timeout: 60_000 }, () => {
  it("asks no question at a single program alone, and every card that asks it asks the same", () => {
    for (const deleteFilesAll of [false, true]) {
      const ctx = { takenKeys: [], deleteFilesAll };
      const offered = offeredChoices(ctx);
      need(offered.size > 0, "no card offers a choice");
      for (const [key, { info: first, field, dialogs }] of offered) {
        expect(dialogs.size, `cards that offer ${key}`).toBeGreaterThan(1);
        for (const info of CATALOG) {
          const own = choicesOf(info, ctx);
          if (key in own) {
            expect(own[key], `${info.type} ${key}, as at ${first.type}`).toEqual(field);
          }
        }
      }
    }
  });

  it.each(CATALOG)("offers on the card of $type no choice that changes nothing for the user there", async info => {
    for (const [key, field] of Object.entries(choicesOf(info))) {
      let effect = false;
      for (const situation of SITUATIONS) {
        const [one, other] = answers({ info, field }, key);
        const [before, after] = [await outcome(one, situation), await outcome(other, situation)];
        // an answer that only takes a datapoint away is not carried out; a program switched off has none at all
        const carriedOut = after.ids.length === 0 || before.ids.every(id => after.ids.includes(id));
        effect ||= carriedOut && !isDeepStrictEqual([before.seen, before.stands], [after.seen, after.stands]);
      }
      expect(effect, `${info.type} ${key}`).toBe(true);
    }
  });

  it.each(CATALOG)("leaves out on the card of $type only what the program itself cannot do", async info => {
    const own = choicesOf(info);
    for (const [key, at] of offeredChoices()) {
      if (key in own) {
        continue;
      }
      // what the adapter carries out itself it can carry out at every program
      expect(await inProgram(at, key), `${key} is missing at ${info.type}: the program carries it out`).toBe(true);
      const [one, other] = answers(at, key);
      const answer = Object.fromEntries(Object.entries(other).filter(([k, v]) => !isDeepStrictEqual(one[k], v)));
      const base = rowOf(info, {});
      for (const situation of SITUATIONS) {
        const [before, after] = [await outcome(base, situation), await outcome({ ...base, ...answer }, situation)];
        expect([after.seen, after.stands], `${info.type} ${key} ${situation}`).toEqual([before.seen, before.stands]);
      }
    }
  });
});
