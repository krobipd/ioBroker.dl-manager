import { RATIO_INFINITE, type DownloadItem, type ProgramSnapshot, type Status } from "../../core/model";
import { loadingStatus, unknownStatus } from "../../core/status";
import { asRecord, asText, doneOf, epochMs, eta, fromKiB, nonNegative, num, sizeOf } from "../../core/units";

/** A torrent of `torrent_get`, keys in snake_case (legacy answers are converted by snakeKeys). */
export interface TrTorrent {
  /** Stable id (the numeric `id` changes on a daemon restart). */
  hash_string?: unknown;
  /** Display name. */
  name?: unknown;
  /** 0 stopped · 1 check wait · 2 check · 3 download wait · 4 download · 5 seed wait · 6 seed. */
  status?: unknown;
  /** 0 ok · 1 tracker warning · 2 tracker error · 3 local error. */
  error?: unknown;
  /** The program's error text. */
  error_string?: unknown;
  /** 0..1 — 1 is "done" (a magnet without metadata reports left 0). */
  percent_done?: unknown;
  /** Bytes of the wanted files. */
  size_when_done?: unknown;
  /** Bytes still to load. */
  left_until_done?: unknown;
  /** Download rate, B/s. */
  rate_download?: unknown;
  /** Upload rate, B/s. */
  rate_upload?: unknown;
  /** Seconds, −1 not available, −2 unknown. */
  eta?: unknown;
  /** Ratio, −1 not available, −2 infinite. */
  upload_ratio?: unknown;
  /** Added, Unix seconds. */
  added_date?: unknown;
  /** Done, Unix seconds, 0 while not done. */
  done_date?: unknown;
  /** Labels (Transmission's categories). */
  labels?: unknown;
  /** 0..1 — below 1 a magnet without its metadata (Vuze: 0). */
  metadata_percent_complete?: unknown;
  /** Seed ratio reached — NOT "download finished". */
  is_finished?: unknown;
}

/**
 * Keys of an answer in snake_case: legacy (≤ 4.0) camelCase and kebab-case become the 4.1 names.
 *
 * @param v any JSON value
 * @returns the same value with converted object keys
 */
export function snakeKeys(v: unknown): unknown {
  if (Array.isArray(v)) {
    return v.map(snakeKeys);
  }
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v).map(([k, val]) => [
        k
          .replace(/-/g, "_")
          .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
          .toLowerCase(),
        snakeKeys(val),
      ]),
    );
  }
  return v;
}

/**
 * Raw key `<status>:<error>:<detail>` (detail: left, done, stalled = no rate, metadata = a magnet without its metadata)
 * and the status it maps to. Transmission's own `is_stalled` comes only after `queue_stalled_minutes` without traffic,
 * and never while that switch is off (torrent.cc 4.1.5 `IsStalled`).
 */
export const statusTable = [
  ["0:0:left", "paused"],
  ["0:0:done", "completed"],
  ["1:0:left", "checking"],
  ["2:0:left", "checking"],
  ["3:0:left", "queued"],
  ["4:0:left", "downloading"],
  ["4:0:stalled", "waiting"],
  ["4:0:metadata", "checking"],
  ["5:0:done", "seeding"],
  ["6:0:done", "seeding"],
  ["4:1:left", "downloading"],
  ["4:2:left", "downloading"],
  ["6:2:done", "seeding"],
  ["0:2:left", "paused"],
  ["0:2:done", "completed"],
  ["4:3:left", "failed"],
  ["0:3:done", "failed"],
] as const satisfies readonly (readonly [string, Status])[];

/**
 * @param raw a key of the status table
 * @returns the torrent it stands for
 */
export function trTorrentFromRaw(raw: string): TrTorrent {
  const [status, error, detail] = raw.split(":");
  const done = detail === "done";
  return {
    status: Number(status),
    error: Number(error),
    percent_done: done ? 1 : 0.5,
    left_until_done: done ? 0 : 1000,
    rate_download: detail === "stalled" ? 0 : 1000,
    metadata_percent_complete: detail === "metadata" ? 0 : 1,
  };
}

/**
 * @param t a torrent
 * @returns whether its metadata is there — it is where the answer does not say
 */
const hasMetadata = (t: TrTorrent): boolean => (num(t.metadata_percent_complete) ?? 1) >= 1;

/**
 * @param t a torrent
 * @param debug debug log, names an unknown status number
 * @returns status and the program's text
 */
export function trStatus(t: TrTorrent, debug: (msg: string) => void): { status: Status; error: string } {
  const code = num(t.status);
  const err = num(t.error) ?? 0;
  const text = asText(t.error_string);
  // only a local error stops the torrent — a tracker's (1, 2) leaves it as it is, a stopped one as the user stopped it
  if (err === 3) {
    return { status: "failed", error: text };
  }
  const note = err === 1 || err === 2 ? text : "";
  switch (code) {
    case 0:
      return { status: t.percent_done === 1 ? "completed" : "paused", error: note };
    case 1:
    case 2:
      return { status: "checking", error: note };
    case 3:
      return { status: "queued", error: note };
    case 4:
      return { status: loadingStatus(nonNegative(t.rate_download), hasMetadata(t)), error: note };
    case 5:
    case 6:
      return { status: "seeding", error: note };
    default:
      return { status: unknownStatus("transmission", t.status, debug), error: note };
  }
}

/**
 * The map layer as the contract suite sees it.
 *
 * @param raw key of the status table
 * @param debug debug log
 * @returns the status
 */
export function mapTrStatus(raw: string | number, debug: (msg: string) => void): Status {
  return trStatus(trTorrentFromRaw(String(raw)), m => debug(`${m} (raw ${raw})`)).status;
}

/**
 * @param session `session_get`
 * @returns bytes per "kB" of the speed limits (1000 or 1024)
 */
export function speedUnit(session: Record<string, unknown>): number {
  const u = num(asRecord(session.units).speed_bytes);
  return u === 1024 ? 1024 : 1000;
}

/**
 * One poll into the common model.
 *
 * @param version the program version
 * @param torrents `torrent_get.torrents` (snake_case)
 * @param session `session_get`
 * @param stats `session_stats`
 * @param free `free_space(download_dir)`
 * @param paused the adapter holds the program paused
 * @param debug debug log
 * @param unit bytes per "kB" of the speed limits — Transmission says it in `units`, Vuze always means 1024
 * @param etaUnknown ETA values that mean "no estimate" beyond Transmission's negative ones (Vuze's overflowed infinity)
 * @returns the snapshot
 */
export function toSnapshot(
  version: string,
  torrents: readonly unknown[],
  session: Record<string, unknown>,
  stats: Record<string, unknown>,
  free: Record<string, unknown>,
  paused: boolean,
  debug: (msg: string) => void,
  unit = speedUnit(session),
  etaUnknown: readonly number[] = [],
): ProgramSnapshot {
  const limit = (value: unknown, enabled: unknown): number => (enabled === true ? fromKiB(value, unit) : 0);
  const items: DownloadItem[] = [];
  for (const raw of torrents) {
    const t = asRecord(raw) as TrTorrent;
    if (typeof t.hash_string !== "string") {
      continue;
    }
    const { status, error } = trStatus(t, debug);
    // Vuze lists a magnet without its metadata with 16384 bytes of its own making (recording `running`)
    const size = hasMetadata(t) ? sizeOf(t.size_when_done) : null;
    const left = nonNegative(t.left_until_done);
    items.push({
      key: t.hash_string,
      name: typeof t.name === "string" ? t.name : t.hash_string,
      status,
      sizeBytes: size,
      doneBytes: doneOf(size, left),
      speedBps: nonNegative(t.rate_download),
      uploadBps: nonNegative(t.rate_upload),
      // TR_RATIO_INF -2 is infinite, TR_RATIO_NA -1 is no ratio at all
      ratio: t.upload_ratio === -2 ? RATIO_INFINITE : nonNegative(t.upload_ratio),
      etaSeconds: eta(t.eta, etaUnknown),
      addedMs: epochMs(t.added_date),
      finishedMs: epochMs(t.done_date),
      category: Array.isArray(t.labels) ? t.labels.filter(l => typeof l === "string").join(", ") : "",
      error,
    });
  }
  return {
    status: {
      version,
      paused,
      downloadBps: nonNegative(stats.download_speed),
      uploadBps: nonNegative(stats.upload_speed),
      speedLimitBps: limit(session.speed_limit_down, session.speed_limit_down_enabled),
      uploadLimitBps: limit(session.speed_limit_up, session.speed_limit_up_enabled),
      altSpeed: session.alt_speed_enabled === true,
      freeSpaceBytes: nonNegative(free.size_bytes) ?? nonNegative(session.download_dir_free_space),
    },
    items,
    complete: true,
  };
}
