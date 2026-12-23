import type { Status } from "./model";

/** What a download shows that its program lists as loading. */
export type Loading = Extract<Status, "downloading" | "waiting" | "checking">;

/**
 * A download its program only lists as loading shows the same whatever the program (core decision K2), by qBittorrent's
 * own rule (torrentimpl.cpp `updateState`): a torrent without its metadata is checking, one without a rate waits —
 * connected peers or not —, every other one loads. A program that names its waits itself (JDownloader, pyLoad and the
 * Usenet programs) is taken at its word: pyLoad's rate reads 0 while bytes come in (recordings `running`, `limited`).
 *
 * @param rate bytes per second, null where the program names none
 * @param metadata the torrent's metadata is there — true for everything that is no torrent
 * @returns the status
 */
export function loadingStatus(rate: number | null, metadata = true): Loading {
  if (!metadata) {
    return "checking";
  }
  return rate === 0 ? "waiting" : "downloading";
}

/** What a download that does not run shows while its program is paused — every status not named here stays. */
const HELD: Partial<Record<Status, Status>> = {
  queued: "paused",
  downloading: "paused",
  waiting: "paused",
  checking: "paused",
  seeding: "completed",
};

/**
 * A program with a pause of its own often leaves its downloads their old status while the pause holds. They show the
 * same as in every other program (core decision K2): stopped, like the ones an emulated pause stops.
 *
 * @param status the status of a download that does not run while the program is paused
 * @returns the status it shows
 */
export function heldStatus(status: Status): Status {
  return HELD[status] ?? status;
}

/**
 * A raw status the adapter does not know shows as queued, and a debug line names it so it can be added (design
 * decision 5, core decision K3).
 *
 * @param program the program, e.g. `qbittorrent`
 * @param raw the raw status as the program reported it
 * @param debug debug log
 * @returns queued
 */
export function unknownStatus(program: string, raw: unknown, debug: (msg: string) => void): Status {
  debug(`${program}: unknown status ${String(raw)} — shown as queued`);
  return "queued";
}

/**
 * @param table the program's status table — a Map, so an inherited name like `constructor` is no status
 * @param raw the raw status, written as the table's keys
 * @param program the program, e.g. `qbittorrent`
 * @param debug debug log
 * @returns the table's status, queued for a raw status the table does not hold
 */
export function statusFrom(
  table: ReadonlyMap<string, Status>,
  raw: string,
  program: string,
  debug: (msg: string) => void,
): Status {
  return table.get(raw) ?? unknownStatus(program, raw, debug);
}
