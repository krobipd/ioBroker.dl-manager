// Core decision D-13 (accepted 2026-11-19 18:54): every decision of the dl-manager holds for every download program
// the adapter drives, today and in future, with the same result for the user. Where a program behaves differently, the
// adapter adapts only its handling of this program until the result is the same; what cannot be reached there that way,
// it does not offer at this program. A decision, exception or question of its own for a single program does not exist;
// what the user is to choose himself becomes a setting in the admin that offers every program the same choice.
// krobi 2026-11-19 17:38: "you are showing me this now? I am confused, the same decisions hold for every downloader,
// why should I make a decision of its own for one downloader only? what is the general decision for all downloaders" ·
// 2026-10-22 22:24, on K8 (a new link in a paused program): "k8 is a specific answer, … if at all, such a decision is
// better placed in the admin, where the user can set this behaviour".
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter } from "../lib/core/manager";
import type { Capability, ProgramEntry, Status } from "../lib/core/model";
import { CATALOG } from "../lib/programs/catalog";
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

// The programs, for reading (`d13-use.test.ts` operates them): the same download in the same situation, told in each
// program's own words. Each class answers as its program's client does; nothing is sent to it.

/** The situations the one download can be in, whatever the program. */
type Situation = "loading" | "stopped" | "finished" | "failed";

const SIZE = 1_000_000_000;
const RATE = 2_000_000;
const UP = 500_000;
const UPLOADED = 125_000_000;
/** What is free on the disk — 50 GiB. */
const FREE = 50 * 1024 ** 3;
/** When the download was added and finished, in seconds since 1970. */
const ADDED_S = 1_690_000_000;
const FINISHED_S = 1_700_000_000;
/** The download every program shows, in bytes and seconds. */
const f = { s: "loading" as Situation, done: 0, left: 0, eta: 0, ratio: 0 };
/** The version qBittorrent reports. */
let qbVersion = "";

/**
 * @param words the program's word for each situation
 * @returns the word for the situation of now
 */
const say = <T>(words: Record<Situation, T>): T => words[f.s];
/**
 * @param failed the program's words for the reason
 * @param fine what it says otherwise
 * @returns what it says now
 */
const ifFailed = <T, U>(failed: T, fine: U): T | U => (f.s === "failed" ? failed : fine);
const answer = <T>(v: T): Promise<T> => Promise.resolve(v);

/** @returns what goes in and out of the whole program: what its one download does, a rate a download only keeps is none */
const total = (): { down: number; up: number } => (f.s === "loading" ? { down: RATE, up: UP } : { down: 0, up: 0 });

/** What every stand-in has beside its program's answers. */
class Client {
  reset(): void {}
  close(): void {}
}

/** JDownloader, over either transport. */
class JdTransport extends Client {
  call(path: string): Promise<unknown> {
    const words = say<Record<string, unknown>>({
      loading: { running: true, advancedStatus: { PluginProgress: { id: "DOWNLOAD" } } },
      stopped: { enabled: false },
      finished: { finished: true, advancedStatus: { FinalLinkState: { id: "FINISHED" } } },
      failed: { status: "Disk full", advancedStatus: { FinalLinkState: { id: "FAILED" } } },
    });
    const { enabled = true, running, finished } = words;
    const times = { addedDate: ADDED_S * 1000, finishedDate: FINISHED_S * 1000 };
    const bytes = { bytesTotal: SIZE, bytesLoaded: f.done, speed: RATE, eta: f.eta };
    switch (path) {
      case "/jd/version":
        return answer(50000);
      case "/toolbar/getStatus":
        return answer({ state: "RUNNING", speed: total().down, limit: false });
      case "/downloadcontroller/getCurrentState":
        return answer("RUNNING");
      case "/downloadsV2/queryLinks":
        return answer([{ uuid: 101, packageUUID: 1, name: "1", enabled, ...times, ...words }]);
      case "/downloadsV2/queryPackages":
        return answer([{ uuid: 1, name: "1", enabled, running, finished, ...bytes }]);
    }
    // its event channel stays silent
    return path.startsWith("/events/") ? new Promise(() => undefined) : answer(true);
  }
}

/** qBittorrent. */
class QbClient extends Client {
  needsLogin = false;

  get(path: string): Promise<{ text: string; json: () => unknown }> {
    if (path === "app/version") {
      return answer({ text: qbVersion, json: () => ({}) });
    }
    const state = say({ loading: "downloading", stopped: "stoppedDL", finished: "stoppedUP", failed: "error" });
    const times = { eta: f.eta, added_on: ADDED_S, completion_on: FINISHED_S };
    const bytes = { size: SIZE, completed: f.done, dlspeed: RATE, upspeed: UP, ratio: f.ratio };
    const torrents = { 1: { name: "1", state, ...bytes, ...times } };
    const { down: dl_info_speed, up: up_info_speed } = total();
    const server_state = { dl_info_speed, up_info_speed, free_space_on_disk: FREE };
    return answer({ text: "", json: () => ({ full_update: true, rid: 1, torrents, server_state }) });
  }
}

/** Transmission and Vuze. */
class TrClient extends Client {
  call(method: string): Promise<Record<string, unknown>> {
    if (method === "session_get") {
      const session = { version: "4.1.5 (abc)", az_version: "5.7.6.0", download_dir: "" };
      return answer({ ...session, download_dir_free_space: FREE });
    }
    if (method === "session_stats") {
      return answer({ download_speed: total().down, upload_speed: total().up });
    }
    const torrent = {
      hash_string: "1",
      name: "1",
      status: say({ loading: 4, stopped: 0, finished: 0, failed: 0 }),
      // a tracker that does not answer is no failure of the download, running or stopped
      error: ifFailed(3, 2),
      error_string: ifFailed("Disk full", "Tracker gone"),
      percent_done: f.done / SIZE,
      metadata_percent_complete: 1,
      size_when_done: SIZE,
      left_until_done: f.left,
      rate_download: RATE,
      rate_upload: UP,
      eta: f.eta,
      upload_ratio: f.ratio,
      added_date: ADDED_S,
      done_date: FINISHED_S,
    };
    return answer(method === "torrent_get" ? { torrents: [torrent] } : {});
  }
}

/** Deluge. */
class DlClient extends Client {
  readonly version = "2.2.0";

  call(method: string): Promise<unknown> {
    if (method === "core.get_config_values") {
      return answer({ max_download_speed: -1, max_upload_speed: -1 });
    }
    const torrent = {
      name: "1",
      state: say({ loading: "Downloading", stopped: "Paused", finished: "Paused", failed: "Error" }),
      progress: (100 * f.done) / SIZE,
      total_wanted: SIZE,
      total_done: f.done,
      download_payload_rate: RATE,
      upload_payload_rate: UP,
      eta: f.eta,
      ratio: f.ratio,
      time_added: ADDED_S,
      completed_time: FINISHED_S,
      message: ifFailed("Disk full", "OK"),
    };
    const stats = { download_rate: total().down, upload_rate: total().up, free_space: FREE };
    return answer(method === "web.update_ui" ? { connected: true, stats, torrents: { 1: torrent } } : false);
  }
}

/** SABnzbd. */
class SabClient extends Client {
  readonly apiKey = "key";

  call({ mode }: Record<string, string>): Promise<Record<string, unknown>> {
    const mib = (v: number): string => String(v / 1024 / 1024);
    const past = f.s === "finished" || f.s === "failed";
    const status = say({ loading: "Downloading", stopped: "Paused", finished: "Completed", failed: "Failed" });
    const own = { nzo_id: "1", filename: "1", name: "1", status, time_added: ADDED_S };
    if (mode === "queue") {
      const slots = past ? [] : [{ ...own, mb: mib(SIZE), mbleft: mib(f.left) }];
      const whole = { kbpersec: String(total().down / 1024), diskspace1: "50.00" };
      return answer({ queue: { version: "5.2.0", paused: false, slots, ...whole } });
    }
    const old = { bytes: SIZE, downloaded: f.done, completed: FINISHED_S, fail_message: ifFailed("Disk full", "") };
    return answer({ history: { slots: past ? [{ ...own, ...old }] : [], last_history_update: 1 } });
  }
}

/** NZBGet — its sizes count the repair files it does not load (`PausedSize` in the queue). */
class NzbClient extends Client {
  call(method: string): Promise<unknown> {
    const spare = 100_000_000;
    const past = f.s === "finished" || f.s === "failed";
    const lo = (name: string, v: number): Record<string, number> => ({ [`${name}Hi`]: 0, [`${name}Lo`]: v });
    const Status = say({ loading: "DOWNLOADING", stopped: "PAUSED", finished: "SUCCESS/ALL", failed: "FAILURE/PAR" });
    const stopped = f.s === "stopped";
    const group = {
      ...{ NZBID: 1, NZBName: "1", Status },
      ...lo("FileSize", stopped ? SIZE : SIZE + spare),
      ...lo("RemainingSize", stopped ? f.left : f.left + spare),
      ...lo("PausedSize", stopped ? f.left : spare),
    };
    const old = {
      ...{ NZBID: 1, Name: "1", Kind: "NZB", Status, DeleteStatus: "NONE", HistoryTime: FINISHED_S },
      ParStatus: ifFailed("FAILURE", "SUCCESS"),
      UnpackStatus: ifFailed("NONE", "SUCCESS"),
      ...lo("FileSize", f.s === "finished" ? SIZE + spare : SIZE),
      ...lo("DownloadedSize", f.done),
    };
    switch (method) {
      case "version":
        return answer("26.3");
      case "status":
        return answer({
          DownloadPaused: false,
          DownloadRate: total().down,
          FreeDiskSpaceHi: 12,
          FreeDiskSpaceLo: 2 ** 31,
        });
      case "listgroups":
        return answer(past ? [] : [group]);
      case "history":
        return answer(past ? [old] : []);
    }
    return answer(true);
  }
}

/** pyLoad. */
class PyClient extends Client {
  get(fn: string): Promise<unknown> {
    const status = say({ loading: 12, stopped: 9, finished: 0, failed: 8 });
    // two files: what is loaded already and the rest
    const rest = { fid: 11, status, size: f.left, error: "Disk full" };
    const links = [{ fid: 10, status: f.left ? 0 : status, size: f.done, error: "" }, ...(f.left ? [rest] : [])];
    switch (fn) {
      case "get_server_version":
        return answer("0.5.0b3.dev102");
      case "status_server":
        return answer({ pause: false, speed: total().down });
      case "get_queue_data":
        return answer([{ pid: 1, name: "1", links }]);
      case "status_downloads":
        return answer(f.s === "loading" ? [{ fid: 11, bleft: f.left, speed: RATE, eta: f.eta }] : []);
      case "free_space":
        return answer(FREE);
    }
    return answer(1);
  }
}

/** aria2. */
class AriaClient extends Client {
  multicall(): Promise<unknown[]> {
    const entry = {
      gid: "1",
      status: say({ loading: "active", stopped: "paused", finished: "paused", failed: "error" }),
      seeder: String(!f.left),
      totalLength: String(SIZE),
      completedLength: String(f.done),
      uploadLength: String(UPLOADED),
      downloadSpeed: String(RATE),
      uploadSpeed: String(UP),
      bittorrent: { info: { name: "1" } },
      errorMessage: "Disk full",
    };
    const of = (status: string): unknown[] => (entry.status === status ? [entry] : []);
    const stat = { downloadSpeed: String(total().down), uploadSpeed: String(total().up) };
    return answer([{ version: "1.37.0" }, of("active"), of("paused"), of("error"), stat, {}]);
  }
}

/** rqbit. */
class RqClient extends Client {
  get(path: string): Promise<unknown> {
    const speed = (v: number): { mbps: number } => ({ mbps: v / 1024 / 1024 });
    if (path === "/") {
      return answer({ version: "9.1.0" });
    }
    if (path === "/stats") {
      return answer({ download_speed: speed(total().down), upload_speed: speed(total().up) });
    }
    const state = say({ loading: "live", stopped: "paused", finished: "paused", failed: "error" });
    const time_remaining = { duration: { secs: f.eta } };
    const live = { download_speed: speed(RATE), upload_speed: speed(UP), time_remaining };
    const bytes = { total_bytes: SIZE, progress_bytes: f.done, uploaded_bytes: UPLOADED };
    const error = ifFailed("Disk full", null);
    const stats = { state, finished: f.left === 0, ...bytes, error, live: state === "live" ? live : null };
    return answer({ torrents: [{ info_hash: "1", name: "1", stats }] });
  }

  getIfServed(): Promise<unknown> {
    return answer({ download_bps: null, upload_bps: null });
  }
}

/** rTorrent. */
class RtClient extends Client {
  call(method: string): Promise<unknown> {
    return answer(method === "system.client_version" ? "0.16.31" : 0);
  }

  multicall(calls: { method: string }[]): Promise<unknown[]> {
    if (!calls.some(c => c.method === "d.multicall2")) {
      return answer([]);
    }
    const on = say({ loading: 1, stopped: 0, finished: 0, failed: 0 });
    const flags = [on, 1, on, f.left ? 0 : 1, 0, 0];
    const bytes = [SIZE, f.done, RATE, UP, UPLOADED, Math.round(f.ratio * 1000), 0];
    const message = ifFailed("Disk full", "Tracker: [Timed out]");
    return answer([
      total().down,
      total().up,
      0,
      0,
      [["1", "1", ...flags, ...bytes, message, "", ADDED_S, FINISHED_S, ""]],
    ]);
  }
}

/** Tribler. */
class TblClient extends Client {
  send(_method: string, path: string): Promise<unknown> {
    if (path === "/api/versioning/versions/current") {
      return answer({ version: "8.4.3" });
    }
    if (path === "/api/settings") {
      return answer({ settings: { libtorrent: { max_download_rate: 0, max_upload_rate: 0 } } });
    }
    const status = say({
      loading: "DOWNLOADING",
      stopped: "STOPPED",
      finished: "STOPPED",
      failed: "STOPPED_ON_ERROR",
    });
    const bytes = { progress: f.done / SIZE, size: SIZE, speed_down: RATE, speed_up: UP, all_time_ratio: f.ratio };
    const times = { eta: f.eta, time_added: ADDED_S, time_finished: FINISHED_S };
    const error = ifFailed("'Disk full'", "");
    return answer({ downloads: [{ infohash: "1", name: "1", status, error, ...bytes, ...times }] });
  }
}

/**
 * @param bits the download's status bits
 * @returns the row µTorrent and Hadouken list it with
 */
function webUiRow(bits: number): unknown[] {
  const row: unknown[] = Array.from({ length: 30 }, () => 0);
  row.splice(0, 5, "1", bits, "1", SIZE, (1000 * f.done) / SIZE);
  row.splice(7, 5, Math.round(f.ratio * 1000), UP, RATE, f.eta, "");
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
class UtClient extends Client {
  tryCall(): Promise<Record<string, unknown>> {
    return answer({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
  }

  call(query: string): Promise<Record<string, unknown>> {
    const row = webUiRow(say({ loading: 129, stopped: 128, finished: 128, failed: 144 }));
    return answer(query === "list=1" ? { build: 46348, torrents: [row] } : { settings: NO_LIMITS });
  }
}

/** Hadouken. */
class HkClient extends Client {
  call(method: string): Promise<unknown> {
    switch (method) {
      case "core.getSystemInfo":
        return answer({ versions: { hadouken: "5.2.0" } });
      case "webui.getSettings":
        return answer({ settings: NO_LIMITS });
      case "webui.getProperties":
        return answer({ props: [{ auto_managed: true }] });
    }
    return answer({ torrents: [webUiRow(say({ loading: 129, stopped: 160, finished: 160, failed: 176 }))] });
  }
}

/** Download Station. */
class DsClient extends Client {
  call(api: string, method: string): Promise<unknown> {
    if (api === "SYNO.DownloadStation.Info") {
      return answer(method === "getinfo" ? { version_string: "4.1.2-5012", is_manager: true } : { bt_max_upload: 0 });
    }
    const status = say({ loading: "downloading", stopped: "paused", finished: "paused", failed: "error" });
    const bytes = { size_downloaded: f.done, size_uploaded: UPLOADED, speed_download: RATE, speed_upload: UP };
    const additional = { detail: { create_time: ADDED_S, completed_time: FINISHED_S }, transfer: bytes };
    const own = { id: "1", title: "1", type: "bt", size: SIZE, status, status_extra: { error_detail: "Disk full" } };
    return answer({ tasks: [{ ...own, additional }] });
  }
}

/** NZBVortex. */
class NvClient extends Client {
  get(resource: string): Promise<Record<string, unknown>> {
    if (resource === "app/appversion") {
      return answer({ appversion: "3.5.0" });
    }
    if (resource === "speedlimit") {
      return answer({ speedlimit_enabled: false });
    }
    const state = say({ loading: 1, stopped: 1, finished: 20, failed: 22 });
    const bytes = { totalDownloadSize: SIZE, downloadedSize: f.done, transferedSpeed: RATE };
    const own = { id: 1, uiTitle: "1", state, isPaused: f.s === "stopped", statusText: "Disk full" };
    return answer({ nzbs: [{ ...own, ...bytes }] });
  }
}

/** The Freebox. */
class FbxClient extends Client {
  apiVersion(): Promise<Record<string, unknown>> {
    return answer({ api_version: "16.0" });
  }

  call(_method: string, resource: string): Promise<unknown> {
    if (resource === "downloads/config/") {
      return answer({ throttling: { normal: { rx_rate: 0, tx_rate: 0 } } });
    }
    const status = say({ loading: "downloading", stopped: "stopped", finished: "stopped", failed: "error" });
    const down = { rx_pct: (10_000 * f.done) / SIZE, rx_bytes: f.done / 2, rx_rate: RATE };
    const own = { id: 1, name: "1", type: "bt", status, size: SIZE, error: ifFailed("disk_full", "none") };
    return answer([{ ...own, ...down, tx_bytes: UPLOADED, tx_rate: UP, eta: f.eta, created_ts: ADDED_S }]);
  }
}

for (const [name, client] of Object.entries({
  ...{ JdTransport, QbClient, TrClient, DlClient, SabClient, NzbClient, AriaClient, PyClient, RqClient },
  ...{ RtClient, TblClient, UtClient, HkClient, DsClient, NvClient, FbxClient },
})) {
  clients.set(name, client);
}

/** A program of tomorrow: no catalog, no registry and no core file knows it, only the lookup handed to the adapter. */
const INVENTED: ProgramEntry = {
  type: "tomorrow",
  needs: [],
  create: () => ({
    type: "tomorrow",
    capabilities: new Set<Capability>(["globalPause", "itemPause", "itemRemove", "add", "itemSpeed", "itemEta"]),
    extras: [],
    poll: () =>
      answer({
        status: { version: "1", paused: false, downloadBps: total().down },
        items: [
          {
            key: "1",
            name: "1",
            status: say<Status>({
              loading: "downloading",
              stopped: "paused",
              finished: "completed",
              failed: "failed",
            }),
            sizeBytes: SIZE,
            doneBytes: f.done,
            speedBps: RATE,
            etaSeconds: f.eta,
            error: ifFailed("Disk full", ""),
          },
        ],
        complete: true,
      }),
    command: () => Promise.resolve(),
    close: () => Promise.resolve(),
  }),
};

/** Every program of the catalog — qBittorrent also without a pause of its own — and the one of tomorrow. */
const CASES: readonly { name: string; type: string; version?: string }[] = [
  ...CATALOG.map(({ type }) => ({ name: type, type })),
  { name: "qbittorrent 5.2", type: "qbittorrent", version: "v5.2.3" },
  { name: "tomorrow", type: "tomorrow" },
];

/** One program under the adapter's manager. */
interface Program {
  a: Memory;
  /** The program's device. */
  device: string;
  /** The channel of its download, if it shows it. */
  channel: string | undefined;
}

/**
 * Starts the adapter's manager with one program, its own driver behind it.
 *
 * @param c the program
 * @param situation what its download is doing
 * @returns the program
 */
async function open(c: (typeof CASES)[number], situation: Situation): Promise<Program> {
  const done = situation === "finished" ? SIZE : SIZE / 4;
  Object.assign(f, { s: situation, done, left: SIZE - done, eta: (SIZE - done) / RATE, ratio: UPLOADED / done });
  qbVersion = c.version ?? "v5.3.1";
  const a = new Memory();
  const manager = new ProgramManager(
    {
      adapter: a,
      timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
      // how a program is signed in to is not what this guard checks
      find: type => {
        const entry = type === INVENTED.type ? INVENTED : findProgram(type);
        return entry && { ...entry, needs: [] };
      },
      problems: { report: () => undefined, forget: () => undefined },
      moveDevice: () => Promise.resolve(),
    },
    { intervalMs: 10_000, scope: "all", limit: 0 },
  );
  await manager.start([{ id: `${c.type}-nas`, type: c.type, name: c.name, host: "nas" }]);
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const device = `${a.namespace}.${c.type}-nas`;
  const channel = [...a.objects].find(
    ([id, o]) => id.startsWith(`${device}.`) && o.type === "channel" && o.common.name === "1",
  )?.[0];
  return { a, device, channel };
}

/** Holds what one program shows against the first one that shows the same — never against a value of this guard. */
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

describe("D-13 what the user reads is the same at every program", { timeout: 60_000 }, () => {
  it("gives every program that offers a datapoint the same datapoint in the same form", async () => {
    const same = new Same();
    for (const c of CASES) {
      const { a, device, channel } = await open(c, "loading");
      same.check(c.name, "whether the download is shown", channel !== undefined);
      for (const [id, o] of a.objects) {
        if (o.type === "state" && id.startsWith(`${device}.`)) {
          const { name: _name, desc: _desc, ...form } = o.common;
          const own = id.startsWith(`${channel}.`);
          same.check(c.name, own ? `downloads.*.${id.slice(`${channel}.`.length)}` : id.slice(device.length + 1), form);
        }
      }
    }
    same.end();
  });

  it("shows the same values for the same download, whatever the program", async () => {
    const same = new Same();
    for (const situation of ["loading", "stopped", "finished", "failed"] as const) {
      for (const c of CASES) {
        const { a, device, channel } = await open(c, situation);
        same.check(c.name, `${situation}, whether the download is shown`, channel !== undefined);
        for (const [id, value] of a.states) {
          const at = id.startsWith(`${channel}.`)
            ? `downloads.*.${id.slice(`${channel}.`.length)}`
            : id.startsWith(`${device}.`)
              ? id.slice(device.length + 1)
              : "version";
          // the version is the program's own, and so are the words of an error; that there is one is not
          if (at !== "version") {
            same.check(c.name, `${situation}, ${at}`, /(^|\.)error$/.test(at) ? value !== "" : value);
          }
        }
      }
    }
    same.end();
  });
});
