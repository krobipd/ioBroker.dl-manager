import { recordIn, recordMapIn } from "../../core/answer";
import { ProtocolError } from "../../core/errors";
import { RATIO_INFINITE, type DownloadItem, type ProgramSnapshot, type Status } from "../../core/model";
import { heldStatus, loadingStatus, statusFrom } from "../../core/status";
import { asRecord, asText, epochMs, eta, nonNegative, sizeOf } from "../../core/units";

/** A torrent of `sync/maindata` — only the fields the adapter reads. */
export interface QbTorrent {
  /** Display name. */
  name?: unknown;
  /** State string (§ 1.4). */
  state?: unknown;
  /** Size of the selected files, bytes. */
  size?: unknown;
  /** Bytes done. */
  completed?: unknown;
  /** Download speed, B/s. */
  dlspeed?: unknown;
  /** Upload speed, B/s. */
  upspeed?: unknown;
  /** Seconds left, 8640000 = unknown. */
  eta?: unknown;
  /** Upload ratio, −1 = ≥ 9999. */
  ratio?: unknown;
  /** Added, Unix seconds. */
  added_on?: unknown;
  /** Finished, Unix seconds; −1 (5.x) or 0 (4.x) while not finished. */
  completion_on?: unknown;
  /** Category. */
  category?: unknown;
  /** Force started. */
  force_start?: unknown;
}

/** Every state of qBittorrent 4.6–5.3 (api-torrent.md § 1.4) and the status it maps to. */
export const statusTable = [
  ["downloading", "downloading"],
  ["forcedDL", "downloading"],
  ["metaDL", "checking"],
  ["forcedMetaDL", "checking"],
  ["checkingDL", "checking"],
  ["checkingUP", "checking"],
  ["checkingResumeData", "checking"],
  ["allocating", "checking"],
  ["stalledDL", "waiting"],
  ["queuedDL", "queued"],
  ["stoppedDL", "paused"],
  ["pausedDL", "paused"],
  ["uploading", "seeding"],
  ["stalledUP", "seeding"],
  ["forcedUP", "seeding"],
  ["queuedUP", "seeding"],
  ["stoppedUP", "completed"],
  ["pausedUP", "completed"],
  ["moving", "postprocessing"],
  ["error", "failed"],
  ["missingFiles", "failed"],
  ["unknown", "queued"],
] as const satisfies readonly (readonly [string, Status])[];

const KNOWN: ReadonlyMap<string, Status> = new Map(statusTable);
const STOPPED = /^(stopped|paused)(DL|UP)$/;

/**
 * @param raw qBittorrent's `state`
 * @param debug debug log, names a state the adapter does not know
 * @returns the common status
 */
export function mapQbState(raw: string | number, debug: (msg: string) => void): Status {
  return statusFrom(KNOWN, String(raw), "qbittorrent", debug);
}

/**
 * @param text `app/version`, e.g. `v5.2.3`
 * @returns major, minor, patch — zeros when unreadable
 */
export function parseQbVersion(text: unknown): [number, number, number] {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(asText(text));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : [0, 0, 0];
}

/** The fields of `sync/maindata` the driver reads, with their type. */
const MAINDATA_FIELDS = [
  ["rid", "number"],
  ["full_update", "boolean"],
  ["server_state", "object"],
  ["torrents", "object"],
  ["torrents_removed", "object"],
] as const;

/** The merged picture of `sync/maindata`: a full update replaces, a partial one changes fields. */
export class MaindataState {
  /** Response id to send with the next request. */
  public rid = 0;
  /** Torrents by hash. */
  public torrents: Record<string, QbTorrent> = {};
  /** Program-wide values. */
  public serverState: Record<string, unknown> = {};

  /**
   * @param raw one answer of `sync/maindata` — refused whole, before anything changes, when a field it carries has
   *   lost its type
   */
  public apply(raw: unknown): void {
    const r = recordIn(raw, "qBittorrent's maindata");
    for (const [field, type] of MAINDATA_FIELDS) {
      if (r[field] !== undefined && (typeof r[field] !== type || r[field] === null)) {
        throw new ProtocolError(`qBittorrent's maindata with a ${field} that is no ${type} — answer refused`);
      }
    }
    const changed = r.torrents === undefined ? [] : recordMapIn(r.torrents, "qBittorrent's torrents");
    if (typeof r.rid === "number") {
      this.rid = r.rid;
    }
    if (r.full_update === true) {
      this.torrents = {};
      this.serverState = {};
    }
    for (const [hash, fields] of changed) {
      this.torrents[hash] = { ...this.torrents[hash], ...fields };
    }
    if (Array.isArray(r.torrents_removed)) {
      for (const hash of r.torrents_removed) {
        delete this.torrents[String(hash)];
      }
    }
    this.serverState = { ...this.serverState, ...asRecord(r.server_state) };
  }

  /** Forgets everything — the next request asks for a full update. */
  public reset(): void {
    this.rid = 0;
    this.torrents = {};
    this.serverState = {};
  }
}

/**
 * What the emulated pause stops. qBittorrent names a check and a move before it names a stop (torrentimpl.cpp
 * `updateState`, 4.6.7): such a torrent may have been stopped before and is left alone until it runs.
 *
 * @param m the merged state
 * @returns hashes of the torrents that load, wait or seed (not stopped, not failed, not only checked or moved)
 */
export function qbRunning(m: MaindataState): Set<string> {
  return new Set(
    Object.entries(m.torrents)
      .filter(([, t]) => {
        const s = asText(t.state);
        return !STOPPED.test(s) && !s.startsWith("checking") && !["moving", "error", "missingFiles"].includes(s);
      })
      .map(([hash]) => hash),
  );
}

/**
 * @param version `app/version`
 * @returns whether this version has a real session pause (5.3, WebAPI 2.16.2)
 */
export function hasSessionPause(version: string): boolean {
  const [major, minor] = parseQbVersion(version);
  return major > 5 || (major === 5 && minor >= 3);
}

/**
 * @param version `app/version`
 * @param m the merged maindata
 * @returns whether the session is paused, undefined where qBittorrent has no session pause
 */
export function sessionPaused(version: string, m: MaindataState): boolean | undefined {
  const session = m.serverState.session_state;
  return hasSessionPause(version) && typeof session === "boolean" ? session : undefined;
}

/**
 * What a torrent shows while the session is paused: the pause leaves the torrent's own state as it was. A state the
 * adapter does not know stays queued (core decision K3).
 *
 * @param raw the torrent's `state`
 * @param status the status of that state
 * @returns the status it shows
 */
function inPausedSession(raw: string, status: Status): Status {
  if (raw === "checkingResumeData" || !KNOWN.has(raw)) {
    return status;
  }
  return raw === "checkingUP" ? "completed" : heldStatus(status);
}

/**
 * One poll into the common model.
 *
 * @param version `app/version`
 * @param m the merged maindata
 * @param paused the program is paused (session pause from 5.3, the adapter-made pause below)
 * @param debug debug log
 * @returns the snapshot
 */
export function toSnapshot(
  version: string,
  m: MaindataState,
  paused: boolean,
  debug: (msg: string) => void,
): ProgramSnapshot {
  const held = sessionPaused(version, m) === true;
  const items: DownloadItem[] = Object.entries(m.torrents).map(([hash, t]) => {
    const raw = String(t.state);
    // a forced torrent keeps its state without a rate, where qBittorrent calls every other one stalledDL
    const own = raw === "forcedDL" ? loadingStatus(nonNegative(t.dlspeed)) : mapQbState(raw, debug);
    const status = held ? inPausedSession(raw, own) : own;
    return {
      key: hash,
      name: typeof t.name === "string" ? t.name : hash,
      status,
      sizeBytes: sizeOf(t.size),
      doneBytes: nonNegative(t.completed),
      speedBps: nonNegative(t.dlspeed),
      uploadBps: nonNegative(t.upspeed),
      ratio: t.ratio === -1 ? RATIO_INFINITE : nonNegative(t.ratio),
      etaSeconds: eta(t.eta, [8640000]),
      addedMs: epochMs(t.added_on),
      finishedMs: epochMs(t.completion_on),
      category: asText(t.category),
      // qBittorrent names no error of its own — the status says failed (no itemError capability)
      error: "",
      extra: { forceStart: t.force_start === true },
    };
  });
  const ss = m.serverState;
  return {
    status: {
      version: version.replace(/^v/, ""),
      paused,
      downloadBps: nonNegative(ss.dl_info_speed),
      uploadBps: nonNegative(ss.up_info_speed),
      speedLimitBps: nonNegative(ss.dl_rate_limit) ?? 0,
      uploadLimitBps: nonNegative(ss.up_rate_limit) ?? 0,
      altSpeed: ss.use_alt_speed_limits === true,
      freeSpaceBytes: nonNegative(ss.free_space_on_disk),
    },
    items,
    complete: true,
  };
}
