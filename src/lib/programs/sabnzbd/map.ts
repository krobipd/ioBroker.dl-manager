import type { DownloadItem, ProgramSnapshot, Status } from "../../core/model";
import { heldStatus, statusFrom } from "../../core/status";
import { asRecord, asRecords, asText, doneOf, epochMs, num } from "../../core/units";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** Raw key `q:<queue slot status>` or `h:<history slot status>`. */
export const statusTable = [
  ["q:Downloading", "downloading"],
  ["q:Fetching", "downloading"],
  ["q:Grabbing", "checking"], // fetches the NZB, as a torrent its metadata
  ["q:Propagating", "waiting"],
  ["q:Checking", "checking"],
  ["q:Queued", "queued"],
  ["q:Paused", "paused"],
  ["h:Queued", "postprocessing"],
  ["h:QuickCheck", "postprocessing"],
  ["h:Verifying", "postprocessing"],
  ["h:Repairing", "postprocessing"],
  ["h:Fetching", "postprocessing"],
  ["h:Extracting", "postprocessing"],
  ["h:Moving", "postprocessing"],
  ["h:Running", "postprocessing"],
  ["h:Completed", "completed"],
  ["h:Failed", "failed"],
  ["q:Idle", "queued"],
] as const satisfies readonly (readonly [string, Status])[];

/** The table as a lookup — a Map, so an inherited name like `constructor` is no status. */
const BY_RAW = new Map<string, Status>(statusTable);

/**
 * @param raw a key of the status table
 * @param debug debug log, names an unknown slot status
 * @returns the status
 */
export function mapSabStatus(raw: string | number, debug: (msg: string) => void): Status {
  return statusFrom(BY_RAW, String(raw), "sabnzbd", debug);
}

const scaled = (v: unknown, unit: number): number | null => {
  const n = num(v);
  return n !== null && n >= 0 ? Math.round(n * unit) : null;
};
const category = (v: unknown): string => {
  const c = asText(v);
  return c === "*" ? "" : c;
};

/**
 * SABnzbd's `paused` is true for the user's pause and for its own while it post-processes, and only the slots tell
 * them apart (api.py `build_queue`, SABnzbd 4.5.5 and 5.2.0): under the user's pause a waiting job is `Queued`, under
 * its own it stays `Downloading` or `Propagating`. A job with priority Force loads under both and is no sign.
 *
 * @param queue `mode=queue` → `queue`
 * @param history the history entries — `loaded` marks the job SABnzbd post-processes
 * @param before the answer of the last poll or the adapter's own last command, undefined before both
 * @returns whether the user paused SABnzbd
 */
export function userPause(
  queue: Record<string, unknown>,
  history: readonly unknown[],
  before: boolean | undefined,
): boolean {
  if (queue.paused !== true) {
    return false;
  }
  const waiting = asRecords(queue.slots)
    .filter(s => s.priority !== "Force")
    .map(s => asText(s.status));
  if (waiting.includes("Queued")) {
    return true;
  }
  if (waiting.includes("Downloading") || waiting.includes("Propagating")) {
    return false;
  }
  return history.some(h => asRecord(h).loaded === true) ? (before ?? true) : true;
}

/**
 * One poll into the common model: queue slots, then history entries (an id in both is a job that moved on — the
 * history entry wins).
 *
 * @param queue `mode=queue` → `queue`
 * @param history `mode=history` → `history.slots` (the last full list when SABnzbd reported no change)
 * @param debug debug log
 * @param paused the user paused SABnzbd (`userPause`)
 * @returns the snapshot
 */
export function toSnapshot(
  queue: Record<string, unknown>,
  history: readonly unknown[],
  debug: (msg: string) => void,
  paused = queue.paused === true,
): ProgramSnapshot {
  // the header is paused without the user: SABnzbd holds the queue itself while it post-processes
  const ownHold = queue.paused === true && !paused;
  const byKey = new Map<string, DownloadItem>();
  let firstDownloading = true;
  for (const s of asRecords(queue.slots)) {
    const key = asText(s.nzo_id);
    if (!key) {
      continue;
    }
    const rawStatus = asText(s.status);
    let status = mapSabStatus(`q:${rawStatus}`, debug);
    if (paused && !(s.priority === "Force" && (status === "downloading" || rawStatus === "Grabbing"))) {
      // a status the adapter does not know stays queued (core decision K3)
      status = BY_RAW.has(`q:${rawStatus}`) ? heldStatus(status) : status;
    } else if (status === "downloading") {
      // SABnzbd calls every running slot "Downloading" — it works on the first one, and on none while it holds itself
      status = firstDownloading && !ownHold ? "downloading" : "queued";
      firstDownloading = false;
    }
    const size = scaled(s.mb, MiB);
    const left = scaled(s.mbleft, MiB);
    byKey.set(key, {
      key,
      name: asText(s.filename) || key,
      status,
      sizeBytes: size,
      doneBytes: doneOf(size, left),
      speedBps: null,
      etaSeconds: null,
      addedMs: epochMs(s.time_added),
      finishedMs: null,
      category: category(s.cat),
      error: "",
    });
  }
  for (const raw of history) {
    const h = asRecord(raw);
    const key = asText(h.nzo_id);
    if (!key) {
      continue;
    }
    const rawStatus = asText(h.status);
    const status = mapSabStatus(`h:${rawStatus}`, debug);
    const bytes = scaled(h.bytes, 1);
    byKey.set(key, {
      key,
      name: asText(h.name) || key,
      status,
      sizeBytes: bytes,
      doneBytes: scaled(h.downloaded, 1) ?? bytes,
      speedBps: null,
      etaSeconds: null,
      addedMs: epochMs(h.time_added),
      finishedMs: status === "completed" || status === "failed" ? epochMs(h.completed) : null,
      category: category(h.category),
      error: status === "failed" ? asText(h.fail_message) : "",
    });
  }
  return {
    status: {
      version: asText(queue.version),
      paused,
      downloadBps: scaled(queue.kbpersec, 1024),
      speedLimitBps: scaled(queue.speedlimit_abs, 1) ?? 0,
      freeSpaceBytes: scaled(queue.diskspace1, GiB),
    },
    items: [...byKey.values()],
    complete: true,
  };
}
