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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ITEM_DATAPOINTS, PROGRAM_DATAPOINTS } from "../lib/core/datapoints";
import { ProtocolError } from "../lib/core/errors";
import type { Capability, ProgramEntry, Status } from "../lib/core/model";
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

/**
 * What this guard uses of the running adapter: its tree in memory, its settings, events and timers, the messages it
 * sent to other instances, its program store.
 */
interface Instance {
  namespace: string;
  objects: Map<string, ioBroker.Object>;
  states: Map<string, { val: ioBroker.StateValue }>;
  config: Settings;
  programs: ProgramStore;
  sent: { command: string }[];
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

// The programs, for commands: one world for all of them — the same downloads in the same situations, told in each
// program's own words. Each class answers as its program's client does and carries out on the world what the adapter asks.

/** The situations a download can be in, whatever the program. */
type Situation = "loading" | "queued" | "stopped" | "finished" | "failed";

const SIZE = 1_000_000_000;
const RATE = 2_000_000;
const UP = 500_000;
const UPLOADED = 125_000_000;
/** What is free on the disk — 50 GiB. */
const FREE = 50 * 1024 ** 3;
/** When every download was added and finished, in seconds since 1970. */
const ADDED_S = 1_690_000_000;
const FINISHED_S = 1_700_000_000;
const RUNS: ReadonlySet<Situation> = new Set<Situation>(["loading", "queued"]);

/** The world all clients show. */
class World {
  downloads = new Map<string, Situation>();
  /** The downloads whose files are on the disk. */
  files = new Set<string>();
  /** The downloads the user has qBittorrent load whatever its queue says. */
  forced = new Set<string>();
  held = false;
  qbVersion = "v5.3.1";

  set(...downloads: Situation[]): void {
    this.downloads = new Map(downloads.map((s, i) => [String(i + 1), s]));
    this.files = new Set(this.downloads.keys());
    this.forced.clear();
    this.held = false;
  }

  /** @returns what stands in the program: its downloads, whether each one runs, and the files on the disk */
  stands(): { runs: Record<string, boolean>; files: string[] } {
    const runs = [...this.downloads].map(([key, s]) => [key, !this.held && RUNS.has(s)]);
    return { runs: Object.fromEntries(runs) as Record<string, boolean>, files: [...this.files] };
  }

  private move(keys: string[], from: Situation[], to: Situation): void {
    for (const k of keys.filter(own => from.includes(this.downloads.get(own)!))) {
      this.downloads.set(k, to);
    }
  }

  stop(...keys: string[]): void {
    this.move(keys, [...RUNS], "stopped");
  }

  start(...keys: string[]): void {
    this.move(keys, ["stopped"], "loading");
  }

  /** @param keys failed downloads the program loads again, behind the ones it loads */
  again(...keys: string[]): void {
    this.move(keys, ["failed"], "queued");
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
}

/** The world all clients show. */
const world = new World();

/** One download in numbers. */
type Facts = Record<"size" | "done" | "left" | "down" | "eta" | "ratio", number> & { key: string; s: Situation };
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
      eta: (SIZE - done) / RATE,
      ratio: UPLOADED / done,
    };
  });

/** @returns what goes in and out of the whole program: what its loading downloads do, a rate one only keeps is none */
const total = (): { down: number; up: number } => {
  const loading = facts().filter(f => f.s === "loading").length;
  return { down: loading * RATE, up: loading * UP };
};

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
      addedDate: ADDED_S * 1000,
      finishedDate: FINISHED_S * 1000,
      ...say("jdownloader", f, words),
    });
    switch (path) {
      case "/jd/version":
        return resolve(50000);
      case "/toolbar/getStatus":
        return resolve({ state, speed: total().down, limit: false });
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
            const own = {
              enabled,
              running,
              finished,
              bytesTotal: f.size,
              bytesLoaded: f.done,
              speed: f.down,
              eta: f.eta,
            };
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
        const times = { eta: f.eta, added_on: ADDED_S, completion_on: FINISHED_S };
        const bytes = { size: f.size, completed: f.done, dlspeed: f.down, upspeed: UP, ratio: f.ratio };
        return [f.key, { name: f.key, state, ...bytes, ...times, force_start: world.forced.has(f.key) }];
      }),
    );
    // before 5.3 there is no session to pause, neither in the answer nor as a command
    const session = world.qbVersion === "v5.2.3" ? {} : { session_state: world.held };
    const { down: dl_info_speed, up: up_info_speed } = total();
    const server_state = { ...session, dl_info_speed, up_info_speed, free_space_on_disk: FREE };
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
    } else if (method === "torrents/setForceStart") {
      keys.forEach(k => world.forced[params.value === "true" ? "add" : "delete"](k));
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
            rate_upload: UP,
            eta: f.eta,
            upload_ratio: f.ratio,
            added_date: ADDED_S,
            done_date: FINISHED_S,
          })),
        });
      case "session_get":
        return resolve({
          ...{ version: "4.1.5 (abc)", az_version: "5.7.6.0", download_dir: "" },
          download_dir_free_space: FREE,
        });
      case "session_stats":
        return resolve({ download_speed: total().down, upload_speed: total().up });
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
          stats: { download_rate: total().down, upload_rate: total().up, free_space: FREE },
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
                upload_payload_rate: UP,
                eta: f.eta,
                ratio: f.ratio,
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
    } else if (mode === "retry") {
      world.again(value);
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
          time_added: ADDED_S,
        }));
      const whole = { kbpersec: String(total().down / 1024), diskspace1: "50.00" };
      return resolve({ queue: { version: "5.2.0", paused: world.held, slots, ...whole } });
    } else if (mode === "history") {
      const slots = facts()
        .filter(f => past.has(f.s))
        .map(f => ({
          nzo_id: f.key,
          name: f.key,
          status: say("sabnzbd", f, { finished: "Completed", failed: "Failed" }),
          bytes: f.size,
          downloaded: f.done,
          time_added: ADDED_S,
          completed: FINISHED_S,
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
        return resolve({
          ...{ DownloadPaused: world.held, DownloadRate: total().down },
          ...{ FreeDiskSpaceHi: 12, FreeDiskSpaceLo: 2 ** 31 },
        });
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
              ...lo("PausedSize", f.s === "stopped" ? f.left : 0),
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
              HistoryTime: FINISHED_S,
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
        } else if (action === "HistoryRedownload") {
          world.again(...own);
        } else if (action.endsWith("Delete")) {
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
        return resolve({ pause: world.held, speed: total().down });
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
            // two files: what is loaded already and the rest
            const fid = 10 * Number(f.key);
            const rest = { fid: fid + 1, status, size: f.left, error: "Disk full" };
            const loaded = { fid, status: f.left ? 0 : status, size: f.done, error: "" };
            return { pid: Number(f.key), name: f.key, links: [loaded, ...(f.left ? [rest] : [])] };
          }),
        );
      case "status_downloads":
        return resolve(
          facts()
            .filter(f => f.s === "loading")
            .map(f => ({ fid: 10 * Number(f.key) + 1, bleft: f.left, speed: f.down, eta: f.eta })),
        );
      case "free_space":
        return resolve(FREE);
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
      uploadLength: String(UPLOADED),
      uploadSpeed: String(UP),
      bittorrent: { info: { name: f.key } },
      errorMessage: "Disk full",
    });
    const all = facts().map(entry);
    const of = (...status: string[]): unknown[] => all.filter(e => status.includes(text(e.status)));
    const stat = { downloadSpeed: String(total().down), uploadSpeed: String(total().up) };
    return resolve([{ version: "1.37.0" }, of("active"), of("waiting", "paused"), of("error"), stat, {}]);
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
      return resolve({ download_speed: speed(total().down), upload_speed: speed(total().up) });
    }
    return resolve({
      torrents: facts().map(f => {
        const state = say("rqbit", f, {
          loading: "live",
          stopped: "paused",
          finished: "paused",
          failed: "error",
        });
        const time_remaining = { duration: { secs: f.eta } };
        const live = { download_speed: speed(f.down), upload_speed: speed(UP), time_remaining };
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
      const bytes = [f.size, f.done, f.down, UP, UPLOADED, Math.round(f.ratio * 1000), 0];
      const message = f.s === "failed" ? "Disk full" : "Tracker: [Timed out]";
      return [f.key, f.key, ...flags, ...bytes, message, "", ADDED_S, FINISHED_S, this.marked.has(f.key) ? "1" : ""];
    });
    return [total().down, total().up, 0, 0, rows];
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
      return resolve({ settings: { libtorrent: { max_download_rate: 0, max_upload_rate: 0 } } });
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
          speed_up: UP,
          all_time_ratio: f.ratio,
          ...{ eta: f.eta, time_added: ADDED_S, time_finished: FINISHED_S },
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
  row.splice(7, 4, Math.round(f.ratio * 1000), UP, f.down, f.eta);
  row[18] = f.left;
  row[21] = "Disk full";
  row[23] = ADDED_S;
  row[24] = FINISHED_S;
  return row;
}
/** The settings µTorrent and Hadouken list: name, type, value. */
const NO_LIMITS = [
  ["max_dl_rate", 0, "0"],
  ["max_ul_rate", 0, "0"],
];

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
      return resolve({ settings: NO_LIMITS });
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
        return resolve({ settings: NO_LIMITS });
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
          detail: { create_time: ADDED_S, completed_time: FINISHED_S },
          transfer: {
            size_downloaded: f.done,
            size_uploaded: UPLOADED,
            speed_download: f.down,
            speed_upload: UP,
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
        ...{ tx_bytes: UPLOADED, tx_rate: UP, eta: f.eta, created_ts: ADDED_S },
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

for (const [name, client] of Object.entries({
  ...{ JdTransport, QbClient, TrClient, DlClient, SabClient, NzbClient, AriaClient, PyClient, RqClient },
  ...{ RtClient, TblClient, UtClient, HkClient, DsClient, NvClient, FbxClient },
})) {
  clients.set(name, client);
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
        status: { version: "1", paused: world.held, downloadBps: total().down },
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
          world.remove(cmd.deleteFiles === true, cmd.key);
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
  qbVersion?: string;
}
/** Every program of the catalog — qBittorrent also without a pause of its own — and the one of tomorrow. */
const CASES: readonly Case[] = [
  ...CATALOG.map(({ type }) => ({ name: type, type })),
  { name: "qbittorrent 5.2", type: "qbittorrent", qbVersion: "v5.2.3" },
  { name: "tomorrow", type: "tomorrow" },
];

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
 * @param c the program
 * @param situations what its downloads are doing — keys and names 1, 2, 3 …
 * @param settings the instance's settings that are not a new instance's
 * @returns the program
 */
async function open(c: Case, situations: readonly Situation[], settings: Settings = {}): Promise<Program> {
  world.set(...situations);
  world.qbVersion = c.qbVersion ?? "v5.3.1";
  const a = new DownloadManagerAdapter({}, type => {
    const entry = type === INVENTED.type ? INVENTED : findProgram(type);
    // how a program is signed in to is not what this guard checks
    return entry && { ...entry, needs: [] };
  });
  folder.at ||= mkdtempSync(join(tmpdir(), "dl-manager-d13-"));
  a.config = { ...structuredClone(native), ...settings };
  const row = { id: `${c.type}-nas`, type: c.type, name: c.type, host: "nas", port: 1000 };
  await a.programs.write([{ ...row, idScheme: 3 }]);
  await a.emit("ready");
  await settle();
  // the first query may come only after the first interval
  await pollAgain(a);
  return { a, device: `${a.namespace}.${row.id}` };
}

/**
 * @param p a program
 * @returns the channels of its downloads, each with its object
 */
const channelsOf = (p: Program): [string, ioBroker.Object][] =>
  [...p.a.objects].filter(([id, o]) => id.startsWith(`${p.device}.downloads.`) && o.type === "channel");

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

/** What the user sees of a program and its downloads: each value, by its place. */
type Seen = Record<string, unknown>;
/** Stands for the value of a datapoint that has none — that it is there counts. */
const NO_VALUE = "no value yet";

/**
 * @param p a program
 * @returns its datapoints: the object's id, the download it belongs to ("" for the program's own), its id below that
 */
function datapoints(p: Program): { id: string; download: string; own: string; common: ioBroker.StateCommon }[] {
  const channels = channelsOf(p);
  return [...p.a.objects].flatMap(([id, o]) => {
    if (o.type !== "state" || !id.startsWith(`${p.device}.`)) {
      return [];
    }
    const [channel, of] = channels.find(([at]) => id.startsWith(`${at}.`)) ?? [p.device];
    return [{ id, download: (of?.common.name as string) ?? "", own: id.slice(channel.length + 1), common: o.common }];
  });
}

/**
 * @param p a program
 * @returns what the user sees of it — whether a download can be removed as the settings say show the deeds that remove
 */
function seen(p: Program): Seen {
  const all: Seen = {
    "the downloads": channelsOf(p)
      .map(([, o]) => o.common.name as string)
      .sort(),
  };
  for (const { id, download, own } of datapoints(p)) {
    if (own !== "remove") {
      const state = p.a.states.get(id);
      all[download ? `download ${download}.${own}` : own] = state ? state.val : NO_VALUE;
    }
  }
  return all;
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
    return [`1${text(now)}`];
  }
  return item === undefined || item.type === "checkbox" ? [now !== true] : [];
}

/**
 * @param items the fields of a page or a panel
 * @returns every field with its key, also those in a panel of their own
 */
const fieldsOf = (items: Record<string, Item>): [string, Item][] =>
  Object.entries(items).flatMap(([key, item]) => [[key, item], ...(item.items ? fieldsOf(item.items) : [])]);

/** Something the user does at a program, by the datapoints it takes. */
interface Deed {
  name: string;
  /** Never two that load: some programs load one after the other. */
  downloads: Situation[];
  /**
   * The datapoints written one after the other — below the program, below its download 2, or `all.` below the summary —
   * and the value.
   */
  writes: [string, ioBroker.StateValue][];
  /** After them every writable datapoint that is none of the core's, at each download. */
  own?: true;
}
const LINK = "http://192.0.2.9/file";
const onOff = (at: string): Deed["writes"] => [
  [at, true],
  [at, false],
];
const DEEDS: readonly Deed[] = [
  { name: "nothing", downloads: ["loading", "finished"], writes: [] },
  {
    name: "pause and resume all",
    downloads: ["loading", "stopped", "finished"],
    writes: onOff("paused"),
  },
  {
    name: "pause and resume every program",
    downloads: ["loading", "stopped", "finished"],
    writes: onOff("all.pauseAll"),
  },
  {
    name: "pause and resume one",
    downloads: ["stopped", "loading"],
    writes: onOff("2.paused"),
  },
  { name: "remove a finished one", downloads: ["loading", "finished"], writes: [["2.remove", true]] },
  { name: "remove a loading one", downloads: ["finished", "loading"], writes: [["2.remove", true]] },
  { name: "add a link", downloads: ["finished"], writes: [["add", LINK]] },
  {
    name: "add a link while paused",
    downloads: [],
    writes: [
      ["paused", true],
      ["add", LINK],
      ["paused", false],
    ],
  },
  { name: "use the datapoints of its own", downloads: ["loading", "failed"], writes: [], own: true },
];
/** The datapoints the core gives a program and a download. */
const CORE = [PROGRAM_DATAPOINTS, ITEM_DATAPOINTS].map(defs => new Set(defs.map(d => d.id)));
/** What comes of one step at a program. */
interface Result {
  /** What was written. */
  step: string;
  /** What the user sees. */
  seen: Seen;
  /** What stands in the program. */
  stands: ReturnType<World["stands"]>;
  /** How often a recording instance was told to delete the values of a datapoint. */
  deletions: number;
}

/**
 * @param p a program
 * @param step what was written
 * @returns what came of it
 */
function look(p: Program, step: string): Result {
  return {
    step,
    seen: seen(p),
    stands: world.stands(),
    deletions: p.a.sent.filter(m => m.command === "deleteAll").length,
  };
}

/** @param p a program, the status of whose downloads the user has recorded from now on */
function record(p: Program): void {
  const instance = { _id: "system.adapter.history.0", type: "instance", common: { getHistory: true }, native: {} };
  p.a.objects.set(instance._id, instance as unknown as ioBroker.Object);
  p.a.states.set(`${instance._id}.alive`, { val: true });
  for (const { download, own, common } of datapoints(p)) {
    if (download && own === "status") {
      common.custom = { "history.0": { enabled: true } };
    }
  }
}
const known = new Map<string, Result[] | undefined>();

/**
 * @param c a program
 * @param deed what the user does there
 * @param settings the instance's settings that are not a new instance's
 * @returns what comes of it after every step, undefined where the program does not offer it
 */
async function done(c: Case, deed: Deed, settings: Settings = {}): Promise<Result[] | undefined> {
  const id = JSON.stringify([c.name, deed.name, settings]);
  if (!known.has(id)) {
    const p = await open(c, deed.downloads, settings);
    record(p);
    const results = [look(p, "before")];
    let offered = true;
    for (const [where, value] of deed.writes) {
      const at = where.startsWith("2.")
        ? `${channelsOf(p).find(([, o]) => o.common.name === "2")?.[0]}${where.slice(1)}`
        : where.startsWith("all.")
          ? `${p.a.namespace}.summary${where.slice(3)}`
          : `${p.device}.${where}`;
      // the switch over all programs works where the program has one of its own
      offered &&= p.a.objects.has(where.startsWith("all.") ? `${p.device}.paused` : at);
      if (offered) {
        await write(p, at, value);
        results.push(look(p, `${results.length}. ${where}`));
      }
    }
    for (const { id: at, download, own, common } of deed.own ? datapoints(p) : []) {
      if (common.write && !CORE[download ? 1 : 0].has(own) && p.a.objects.has(at)) {
        await write(p, at, common.type === "boolean" ? true : common.type === "number" ? 1 : "1");
        results.push(look(p, `${own} of ${download || "the program"}`));
      }
    }
    known.set(id, offered ? results : undefined);
  }
  return known.get(id);
}

/**
 * Holds every step of a deed against the other programs: each value where both offer it — not the version, and of an
 * error only that there is one, these are the program's own words —, and what stands in the program.
 *
 * @param same the programs before
 * @param c the program
 * @param what what was done
 * @param results what came of it
 */
function compare(same: Same, c: Case, what: string, results: readonly Result[]): void {
  for (const r of results) {
    for (const [at, value] of Object.entries(r.seen)) {
      if (at !== "version" && value !== NO_VALUE) {
        same.check(c.name, `${what}, ${r.step}: ${at}`, at.endsWith("error") ? value !== "" : value);
      }
    }
    same.check(c.name, `${what}, ${r.step}: what stands in the program`, r.stands);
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
 * @returns each thing the user sees or that stands in the program, by its step
 */
const things = (results: readonly Result[] = []): Map<string, unknown> =>
  new Map(
    results.flatMap(({ step, seen: all, stands, deletions }) =>
      Object.entries({ ...all, ...stands, deletions }).map(([at, value]) => [`${step}: ${at}`, value]),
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
  for (const c of CASES) {
    const before = await done(c, deed);
    const after = await done(c, deed, { [key]: value });
    if (before || after) {
      const [was, is] = [things(before), things(after)];
      const has = new Set([OFFERED, ...was.keys(), ...is.keys()]);
      const turns = !before || !after;
      const differs = (at: string): boolean =>
        at === OFFERED ? turns : !turns && !(was.has(at) && is.has(at) && isDeepStrictEqual(was.get(at), is.get(at)));
      const changed = new Set([...has].filter(differs));
      const product = programInfo(c.type)?.label ?? c.type;
      all.push({ name: c.name, product, has, changed, common: [] });
    }
  }
  for (const e of all) {
    const others = all.filter(o => o.product !== e.product);
    e.common = [...e.changed].filter(at => others.some(o => o.has.has(at)));
  }
  return all;
}

// One case per value and deed, one step before them per deed without a setting: each starts the adapter many times, and
// one beyond its time limit disturbs the next ones.
describe("D-13 a setting offers every program the same choice", { timeout: 60_000 }, () => {
  for (const deed of DEEDS) {
    beforeAll(async () => {
      for (const c of CASES) {
        await done(c, deed);
      }
    }, 60_000);
  }
  const page = new Map(fieldsOf((read("admin/jsonConfig.json") as { items: Record<string, Item> }).items));
  const settings = [...new Set([...Object.keys(native), ...page.keys(), "addResumes"])].flatMap(key => {
    const others = otherValues(key, native[key], page.get(key));
    const type = page.get(key)?.type;
    need(others.length || key.startsWith("_") || (type && SHOWS_ONLY.has(type)), `no other value known for ${key}`);
    return others.map(value => ({ key, value }));
  });
  it.each(settings.flatMap(s => DEEDS.map(deed => ({ ...s, deed }))))(
    "the setting $key works at every program that has what it changes: $value, $deed.name",
    async ({ key, value, deed }) => {
      const same = new Same();
      for (const c of CASES) {
        const [before, after] = [await done(c, deed), await done(c, deed, { [key]: value })];
        // what a program cannot do as the setting says it does not offer
        if (before && after) {
          compare(same, c, `${key} ${String(value)}, ${deed.name}`, after);
        }
      }
      // that something is compared shows the deed every program has; a setting may take another one away
      if (deed.writes.length === 0) {
        same.end();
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
