import type { DownloadItem, ProgramSnapshot, Status } from "./model";
import { sizeOf } from "./units";
import { DONE } from "./visibility";

/** Statuses in which nothing comes in, whatever rate the program still names. */
const LOADS_NOTHING: ReadonlySet<Status> = new Set<Status>(["queued", "paused", "seeding", "completed", "failed"]);
/** Statuses in which nothing goes out. */
const GIVES_NOTHING: ReadonlySet<Status> = new Set<Status>(["queued", "paused", "completed", "failed"]);

/**
 * What a download shows is decided here, once for every program (core decision D-13, `programs/uniform.test.ts`): the
 * programs keep the last rate of a paused download, a finish time after a recheck or a tracker's message on a healthy
 * torrent, each in its own way.
 *
 * @param i a download as its program tells it
 * @returns the same download as every program shows it
 */
export function shownItem(i: DownloadItem): DownloadItem {
  // 0 is every program's "not known yet"
  const size = sizeOf(i.sizeBytes);
  // never more than the size: NZBGet counts the transfer's overhead
  const done = Math.min(i.doneBytes ?? 0, size ?? Number.MAX_SAFE_INTEGER);
  return {
    ...i,
    sizeBytes: size,
    doneBytes: done,
    speedBps: LOADS_NOTHING.has(i.status) ? 0 : (i.speedBps ?? 0),
    uploadBps: GIVES_NOTHING.has(i.status) ? 0 : (i.uploadBps ?? 0),
    // nothing loaded, nothing to divide by: the programs say 0, infinite or not available there — a 0 would claim a
    // measurement (fleet rule: null where there is no value)
    ratio: done > 0 ? i.ratio : null,
    // only a loading download has an end to count to — a seeding torrent's program counts to its seed goal
    // (Transmission RPC spec), a paused one's keeps its last estimate
    etaSeconds: i.status === "downloading" ? i.etaSeconds : null,
    // only a finished download has a finish: SABnzbd and NZBGet name one for a failed job, a torrent keeps its old one
    // when a recheck finds pieces missing
    finishedMs: DONE.has(i.status) ? (i.finishedMs ?? null) : null,
    // only a failed download has an error — a tracker that does not answer stops no torrent; `Unknown` where the
    // program names no reason (fleet rule: empty means that all is well)
    error: i.status === "failed" ? i.error || "Unknown" : "",
  };
}

/**
 * The rates of a program that tells none for the whole: the sum of what its downloads show — never the last rate a
 * program keeps beside a stopped or finished one.
 *
 * @param items the downloads as the program tells them
 * @returns bytes per second down and up
 */
export function totalRates(items: readonly DownloadItem[]): { downloadBps: number; uploadBps: number } {
  const shown = items.map(shownItem);
  return {
    downloadBps: shown.reduce((total, i) => total + (i.speedBps ?? 0), 0),
    uploadBps: shown.reduce((total, i) => total + (i.uploadBps ?? 0), 0),
  };
}

/**
 * @param snapshot a poll as the driver read it
 * @returns it with every download as every program shows it
 */
export const shownSnapshot = (snapshot: ProgramSnapshot): ProgramSnapshot => ({
  ...snapshot,
  items: snapshot.items.map(shownItem),
});
