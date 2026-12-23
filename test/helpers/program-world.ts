/**
 * One world for every program: the same downloads in the same situations, told in each program's own words. Each client
 * here stands in for the real one of its program (`vi.mock` in `src/lib/programs/uniform.test.ts`), answers from
 * {@link world} and carries out the commands on it. Where a program keeps an old value beside a new state — the last
 * rate of a paused torrent, a tracker's message on a healthy one, the finish time of a recheck — the answer carries it.
 */
import { ProtocolError } from "../../src/lib/core/errors";

/** The situations a download can be in, whatever the program. */
export const SITUATIONS = [
  "loading",
  "stalled",
  "metadata",
  "checking",
  "queued",
  "stopped",
  "finished",
  "seeding",
  "postprocessing",
  "failed",
] as const;

/** One situation. */
export type Situation = (typeof SITUATIONS)[number];

const SIZE = 1_000_000_000;
const RATE = 2_000_000;
const UP = 500_000;
const UPLOADED = 125_000_000;
/** When every download was added and finished, in seconds since 1970. */
export const FINISHED_S = 1_700_000_000;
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
  /** Each download's situation, by its key. */
  public downloads = new Map<string, Situation>();
  /** The program's own pause, where it has one. */
  public held = false;
  /** qBittorrent's version — 5.3 has a pause of its own, an older one gets the adapter's. */
  public qbVersion = "v5.3.1";

  /** @param downloads the situations, keys 1, 2, 3 … */
  public set(...downloads: Situation[]): void {
    this.downloads = new Map(downloads.map((s, i) => [String(i + 1), s]));
    this.held = false;
  }

  /**
   * @param key a download
   * @returns whether it loads or waits to load right now — not stopped and not held by the program's pause
   */
  public runs(key: string): boolean {
    return !this.held && RUNS.has(this.downloads.get(key) ?? "stopped");
  }

  /** @param keys the downloads the program stops */
  public stop(...keys: string[]): void {
    for (const k of keys) {
      const s = this.downloads.get(k);
      if (s && RUNS.has(s)) {
        this.downloads.set(k, s === "seeding" ? "finished" : "stopped");
      }
    }
  }

  /** @param keys the downloads the program starts */
  public start(...keys: string[]): void {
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
export const world = new World();

/** One download in numbers. */
interface Facts {
  key: string;
  /** What the program shows: a loading one its own pause holds waits. */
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
export class JdTransport {
  /**
   * @param path the call
   * @param params its parameters
   * @returns the answer
   */
  public call(path: string, params: unknown[] = []): Promise<unknown> {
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
    return resolve(true);
  }

  /** Nothing is open. */
  public close(): void {}
}

/** qBittorrent. */
export class QbClient {
  public needsLogin = false;

  /**
   * @param path the call
   * @returns the answer
   */
  public get(path: string): Promise<{ text: string; json: () => unknown }> {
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
    const server_state = { session_state: world.held };
    return resolve({ text: "", json: () => ({ full_update: true, rid: 1, torrents, server_state }) });
  }

  /**
   * @param method the call
   * @param params its parameters
   * @param params.hashes the torrents
   * @returns nothing
   */
  public post(method: string, params: { hashes?: string } = {}): Promise<string> {
    const keys = params.hashes?.split("|") ?? [];
    if (method === "torrents/stop") {
      world.stop(...keys);
    } else if (method === "torrents/start") {
      world.start(...keys);
    } else if (method === "transfer/pauseSession" || method === "transfer/resumeSession") {
      world.held = method === "transfer/pauseSession";
    }
    return resolve("");
  }

  /** Nothing is open. */
  public close(): void {}
}

/** Transmission and Vuze. */
export class TrClient {
  /**
   * @param method the call
   * @param params its parameters
   * @param params.ids the torrents
   * @returns the answer
   */
  public call(method: string, params: { ids?: string[] } = {}): Promise<Record<string, unknown>> {
    switch (method) {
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

  /** Nothing is open. */
  public close(): void {}
}

/** Deluge. */
export class DlClient {
  public readonly version = "2.2.0";

  /**
   * @param method the call
   * @param params its parameters
   * @returns the answer
   */
  public call(method: string, params: unknown[] = []): Promise<unknown> {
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
      case "core.pause_torrent":
        world.stop(...keys);
        break;
      case "core.resume_torrent":
        world.start(...keys);
        break;
    }
    return resolve(null);
  }

  /** Nothing is open. */
  public reset(): void {}
  /** Nothing is open. */
  public close(): void {}
}

/** SABnzbd. */
export class SabClient {
  public readonly apiKey = "key";

  /**
   * @param params the call
   * @returns the answer
   */
  public call(params: Record<string, string>): Promise<Record<string, unknown>> {
    const { mode, name, value } = params;
    const mib = (v: number): string => String(v / 1024 / 1024);
    const past: ReadonlySet<Situation> = new Set<Situation>(["finished", "postprocessing", "failed"]);
    if (mode === "queue" && name) {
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

  /** Nothing is open. */
  public close(): void {}
}

/** NZBGet — its sizes count the repair files it does not load (`PausedSize` in the queue). */
export class NzbClient {
  /**
   * @param method the call
   * @param params its parameters
   * @returns the answer
   */
  public call(method: string, params: unknown[] = []): Promise<unknown> {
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
        world[action === "GroupPause" ? "stop" : "start"](...keys.map(String));
        break;
      }
    }
    return resolve(true);
  }

  /** Nothing is open. */
  public close(): void {}
}

/** pyLoad. */
export class PyClient {
  /**
   * @param fn the call
   * @returns the answer
   */
  public get(fn: string): Promise<unknown> {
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

  /**
   * @param fn the call
   * @returns nothing
   */
  public post(fn: string): Promise<unknown> {
    if (fn === "pause_server" || fn === "unpause_server") {
      world.held = fn === "pause_server";
    }
    return resolve(null);
  }

  /** Nothing is open. */
  public close(): void {}
}

/** aria2. */
export class AriaClient {
  /** @returns the poll's six answers */
  public multicall(): Promise<unknown[]> {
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

  /**
   * @param method the call
   * @param params its parameters
   * @returns the answer — aria2 refuses to pause what is paused and to start what is not
   */
  public call(method: string, params: string[]): Promise<unknown> {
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

  /** Nothing is open. */
  public close(): void {}
}

/** rqbit. */
export class RqClient {
  /**
   * @param path the call
   * @returns the answer
   */
  public get(path: string): Promise<unknown> {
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

  /** @returns no limit */
  public getIfServed(): Promise<unknown> {
    return resolve({ download_bps: null, upload_bps: null });
  }

  /**
   * @param path the call
   * @returns nothing
   */
  public post(path: string): Promise<unknown> {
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
    }
    return resolve({});
  }

  /** Nothing is open. */
  public close(): void {}
}

/** rTorrent. */
export class RtClient {
  /**
   * @param method the call
   * @param key the torrent
   * @returns the answer
   */
  public call(method: string, key = ""): Promise<unknown> {
    if (method === "d.stop") {
      world.stop(key);
    } else if (method === "d.start") {
      world.start(key);
    }
    return resolve(method === "system.client_version" ? "0.16.31" : 0);
  }

  /** @returns the poll's five answers */
  public multicall(): Promise<unknown[]> {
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
      return [f.key, name, ...flags, ...bytes, message, "", ADDED_S, FINISHED_S, ""];
    });
    return resolve([0, 0, 0, 0, rows]);
  }

  /** Nothing is open. */
  public close(): void {}
}

/** Tribler. */
export class TblClient {
  /**
   * @param method the HTTP method
   * @param path the call
   * @param json its body
   * @param json.state `stop` or `resume`
   * @returns the answer
   */
  public send(method: string, path: string, json?: { state?: string }): Promise<unknown> {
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
    const key = path.split("/").pop() ?? "";
    world[json?.state === "stop" ? "stop" : "start"](key);
    return resolve({});
  }

  /** Nothing is open. */
  public close(): void {}
}

/** Flood, before Deluge — the backend whose gateway leaves the most to tell apart. */
export class FloodClient {
  /** @returns Flood's version */
  public version(): Promise<string | null> {
    return resolve("4.20.1");
  }

  /**
   * @param method the HTTP method
   * @param path the call
   * @param json its body
   * @param json.hashes the torrents
   * @returns the answer
   */
  public send(method: string, path: string, json?: { hashes?: string[] }): Promise<unknown> {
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
    }
    return resolve({});
  }

  /** Nothing is open. */
  public close(): void {}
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
export class UtClient {
  /** The torrents its own pause halted — `unpause` wakes only those. */
  private readonly paused = new Set<string>();

  /** @returns the version */
  public tryCall(): Promise<Record<string, unknown>> {
    return resolve({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
  }

  /**
   * @param query the call
   * @returns the answer
   */
  public call(query: string): Promise<Record<string, unknown>> {
    const action = /^action=(\w+)/.exec(query)?.[1];
    for (const [, k] of query.matchAll(/hash=([^&]+)/g)) {
      if (action === "pause" && RUNS.has(world.downloads.get(k) ?? "failed")) {
        world.stop(k);
        this.paused.add(k);
      } else if ((action === "unpause" && this.paused.delete(k)) || (action === "start" && !this.paused.has(k))) {
        world.start(k);
      }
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

  /** Nothing is open. */
  public close(): void {}
}

/** Hadouken. */
export class HkClient {
  /**
   * @param method the call
   * @param params its parameters
   * @returns the answer
   */
  public call(method: string, params: unknown[] = []): Promise<unknown> {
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
        if (verb === "pause" || verb === "start") {
          world[verb === "pause" ? "stop" : "start"](...keys);
        }
      }
    }
    return resolve(null);
  }

  /** Nothing is open. */
  public close(): void {}
}

/** Download Station. */
export class DsClient {
  /**
   * @param api the API
   * @param method the call
   * @param params its parameters
   * @returns the answer
   */
  public call(api: string, method: string, params: Record<string, string> = {}): Promise<unknown> {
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

  /** Nothing is open. */
  public reset(): void {}
  /** Nothing is open. */
  public close(): void {}
}

/** NZBVortex. */
export class NvClient {
  /**
   * @param resource the call
   * @returns the answer
   */
  public get(resource: string): Promise<Record<string, unknown>> {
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
    const [, key, verb] = resource.split("/");
    if (verb === "pause") {
      world.stop(key);
    } else if (verb === "resume") {
      world.start(key);
    }
    return resolve({ result: "ok" });
  }

  /** Nothing is open. */
  public reset(): void {}
  /** Nothing is open. */
  public close(): void {}
}

/** The Freebox. */
export class FbxClient {
  /** @returns the API version */
  public apiVersion(): Promise<Record<string, unknown>> {
    return resolve({ api_version: "16.0" });
  }

  /**
   * @param method the HTTP method
   * @param resource the call
   * @param body its body
   * @param body.json the task's new state
   * @param body.json.status `stopped` or `downloading`
   * @returns the answer
   */
  public call(method: string, resource: string, body?: { json?: { status?: string } }): Promise<unknown> {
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
    const key = resource.split("/").pop() ?? "";
    world[body?.json?.status === "stopped" ? "stop" : "start"](key);
    return resolve({});
  }

  /** Nothing is open. */
  public reset(): void {}
  /** Nothing is open. */
  public close(): void {}
}
