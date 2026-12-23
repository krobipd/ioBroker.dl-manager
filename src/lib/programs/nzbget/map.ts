import { idIn, recordsIn } from "../../core/answer";
import type { DownloadItem, ProgramSnapshot, Status } from "../../core/model";
import { unknownStatus } from "../../core/status";
import { asRecord, asText, doneOf, epochMs, hiLo, num } from "../../core/units";

const PP = [
  "PP_QUEUED",
  "LOADING_PARS",
  "VERIFYING_SOURCES",
  "REPAIRING",
  "VERIFYING_REPAIRED",
  "RENAMING",
  "UNPACKING",
  "MOVING",
  "POST_UNPACK_RENAMING",
  "POST_DOWNLOAD_RENAMING",
  "EXECUTING_SCRIPT",
  "PP_FINISHED",
  "QS_QUEUED",
  "QS_EXECUTING",
] as const;
const DONE = [
  "SUCCESS/ALL",
  "SUCCESS/UNPACK",
  "SUCCESS/PAR",
  "SUCCESS/HEALTH",
  "SUCCESS/GOOD",
  "SUCCESS/MARK",
  "WARNING/SCRIPT",
] as const;
const FAILED = [
  "WARNING/SPACE",
  "WARNING/PASSWORD",
  "WARNING/DAMAGED",
  "WARNING/REPAIRABLE",
  "WARNING/HEALTH",
  "WARNING/SKIPPED",
  "FAILURE/PAR",
  "FAILURE/UNPACK",
  "FAILURE/MOVE",
  "FAILURE/SCAN",
  "FAILURE/BAD",
  "FAILURE/HEALTH",
  "FAILURE/FETCH",
  "FAILURE/INTERNAL_ERROR",
] as const;

/** Raw key `q:<listgroups Status>` or `h:<history Status>`; `q:*:globalPause` = download paused. */
export const statusTable = [
  ["q:QUEUED", "queued"],
  ["q:PAUSED", "paused"],
  ["q:DOWNLOADING", "downloading"],
  ["q:FETCHING", "downloading"],
  ["q:DOWNLOADING:globalPause", "paused"],
  ...PP.map(s => [`q:${s}`, "postprocessing"] as const),
  ...DONE.map(s => [`h:${s}`, "completed"] as const),
  ...FAILED.map(s => [`h:${s}`, "failed"] as const),
] as const satisfies readonly (readonly [string, Status])[];

/** From this priority on NZBGet loads a job through its pause (`FORCE_PRIORITY`, daemon/queue/DownloadInfo.h). */
const FORCE_PRIORITY = 900;

/** The table as a lookup (the globalPause row is decided in {@link mapNzbStatus}). */
const BY_RAW: ReadonlyMap<string, Status> = new Map<string, Status>(statusTable);

/**
 * @param raw a key of the status table
 * @param debug debug log, names an unknown status
 * @returns the status
 */
export function mapNzbStatus(raw: string | number, debug: (msg: string) => void): Status {
  const [list, status, flag] = String(raw).split(":");
  const known = BY_RAW.get(`${list}:${status}`);
  if (known === undefined) {
    // an unknown history text still says SUCCESS/FAILURE/WARNING before the slash
    const prefix = list === "h" ? status.split("/")[0] : "";
    if (prefix === "SUCCESS" || prefix === "FAILURE" || prefix === "WARNING") {
      const done = prefix === "SUCCESS" ? "completed" : "failed";
      debug(`nzbget: unknown status ${String(raw)} — shown as ${done}`);
      return done;
    }
    return unknownStatus("nzbget", raw, debug);
  }
  if (flag === "globalPause" && (known === "queued" || known === "downloading")) {
    return "paused";
  }
  return known;
}

/**
 * One poll into the common model. A job deleted by the user (history DELETED/*) is not shown.
 *
 * @param version `version()`
 * @param status `status()`
 * @param groups `listgroups(0)`
 * @param history `history(false)`
 * @param debug debug log
 * @returns the snapshot
 */
export function toSnapshot(
  version: string,
  status: unknown,
  groups: unknown,
  history: unknown,
  debug: (msg: string) => void,
): ProgramSnapshot {
  const st = asRecord(status);
  const paused = st.DownloadPaused === true;
  const items: DownloadItem[] = [];
  for (const g of recordsIn(groups, "NZBGet's listgroups")) {
    const id = idIn(g, "NZBID", "NZBGet's listgroups", "number");
    const raw = asText(g.Status);
    // repair files NZBGet holds back count in its sizes but are loaded only when needed — its own web interface leaves
    // them out as well; a job paused as a whole is one the user holds
    const spare = raw === "PAUSED" ? 0 : (hiLo(g.PausedSizeHi, g.PausedSizeLo) ?? 0);
    const without = (bytes: number | null): number | null => (bytes === null ? null : Math.max(0, bytes - spare));
    const size = without(hiLo(g.FileSizeHi, g.FileSizeLo));
    const left = without(hiLo(g.RemainingSizeHi, g.RemainingSizeLo));
    // any other job NZBGet still lists as DOWNLOADING only lets its last articles run out
    const forced = raw === "DOWNLOADING" && (num(g.MaxPriority) ?? 0) >= FORCE_PRIORITY;
    items.push({
      key: String(id),
      name: asText(g.NZBName) || String(id),
      status: mapNzbStatus(`q:${raw}${paused && !forced ? ":globalPause" : ""}`, debug),
      sizeBytes: size,
      doneBytes: doneOf(size, left),
      speedBps: null,
      etaSeconds: null,
      category: asText(g.Category),
      error: "",
    });
  }
  for (const h of recordsIn(history, "NZBGet's history")) {
    const id = idIn(h, "NZBID", "NZBGet's history", "number");
    const raw = asText(h.Status);
    if (raw.startsWith("DELETED/")) {
      continue;
    }
    const s = mapNzbStatus(`h:${raw}`, debug);
    const size = hiLo(h.FileSizeHi, h.FileSizeLo);
    const done = hiLo(h.DownloadedSizeHi, h.DownloadedSizeLo);
    items.push({
      key: String(id),
      name: asText(h.Name) || String(id),
      status: s,
      // a finished job never loaded the repair files it did not need: what it loaded is its size
      sizeBytes: s === "completed" && size !== null && done ? Math.min(size, done) : size,
      doneBytes: done,
      speedBps: null,
      etaSeconds: null,
      finishedMs: epochMs(h.HistoryTime),
      category: asText(h.Category),
      error: s === "failed" ? raw : "",
    });
  }
  return {
    status: {
      version,
      paused,
      downloadBps: hiLo(st.DownloadRateHi, st.DownloadRateLo) ?? num(st.DownloadRate),
      speedLimitBps: num(st.DownloadLimit) ?? 0,
      freeSpaceBytes: hiLo(st.FreeDiskSpaceHi, st.FreeDiskSpaceLo),
    },
    items,
    complete: true,
  };
}
