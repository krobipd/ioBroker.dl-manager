import { idIn, recordsIn } from "../../core/answer";
import type { DownloadItem, ProgramSnapshot, Status } from "../../core/model";
import { heldStatus } from "../../core/status";
import { asRecord, asText, eta, nonNegative, sizeOf } from "../../core/units";

/** One entry of `advancedStatus` — only the machine-readable id is read. */
interface JdStatusEntry {
  /** Enum name, e.g. `FINISHED`, `DOWNLOAD`, `RUNNING`. */
  id?: unknown;
}

/** A link of `downloadsV2/queryLinks`. JD leaves every false boolean out. */
export interface JdLink {
  /** Link id. */
  uuid: number;
  /** Package id. */
  packageUUID: number;
  /** File name. */
  name: string;
  /** Link is enabled (absent = false). */
  enabled?: boolean;
  /** A download controller works on it (absent = false). */
  running?: boolean;
  /** Finished (absent = false). */
  finished?: boolean;
  /** Skipped (absent = false). */
  skipped?: boolean;
  /** Localized text — shown as an error, never parsed. */
  status?: string;
  /** Machine-readable state (api-jdownloader.md § 3.3). */
  advancedStatus?: Partial<Record<string, JdStatusEntry>>;
  /** Added, ms since epoch. */
  addedDate?: number;
  /** Finished, ms since epoch. */
  finishedDate?: number;
}

/** JDownloader's hash checks, each a `FINISHED_…` and a `FAILED_…` (FinalLinkState.java). */
const HASHES = ["CRC32", "CRC32C", "MD5", "SHA1", "SHA224", "SHA256", "SHA384", "SHA512", "WHIRLPOOL"];
const FINAL_OK: ReadonlySet<string> = new Set(["FINISHED", "FINISHED_MIRROR", ...HASHES.map(h => `FINISHED_${h}`)]);
const FINAL_FAILED: ReadonlySet<string> = new Set([
  "FAILED",
  "FAILED_EXISTS",
  "FAILED_FATAL",
  "OFFLINE",
  "PLUGIN_DEFECT",
  ...HASHES.map(h => `FAILED_${h}`),
]);
const PLUGIN_TASKS = new Set([
  "CAPTCHA",
  "DOWNLOAD",
  "EXTRACTION",
  "FFMPEG_INSTALLATION",
  "PHANTOMJS_INSTALLATION",
  "FFMPEG",
  "FLV_FIXER",
  "HASH",
  "WAIT",
  "DECRYPTING",
  "CONVERT",
  "PLUGIN",
  "USERIO",
  "MOVE_FILE",
  "WAIT_CAPTCHA_SLOT",
]);
/** What JDownloader does with a file that is loaded — its hash check (HTTPDownloader.java) and MEGA's decryption too. */
const POST_TASKS = new Set(["EXTRACTION", "FFMPEG", "FLV_FIXER", "CONVERT", "MOVE_FILE", "HASH", "DECRYPTING"]);
const WAIT_TASKS = new Set(["WAIT", "CAPTCHA", "USERIO", "WAIT_CAPTCHA_SLOT"]);
/** The failed extractions — JDownloader itself writes `ERRROR` (ExtractionStatus.java). */
const EXTRACT_FAILED: ReadonlySet<string> = new Set([
  "ERROR",
  "ERROR_PW",
  "ERROR_CRC",
  "ERROR_NOT_ENOUGH_SPACE",
  "ERRROR_FILE_NOT_FOUND",
]);
const EXTRACTION: ReadonlySet<string> = new Set(["NA", "IDLE", "RUNNING", "SUCCESSFUL", ...EXTRACT_FAILED]);

const idOf = (l: JdLink, key: string): string => {
  const id = l.advancedStatus?.[key]?.id;
  return asText(id);
};

/**
 * The status of a package from its links. The localized `status` text is only handed on as the error. A link whose state
 * the adapter does not know decides nothing: the other links do, and a package without such a link is queued (core
 * decision K3). `finished` is JDownloader's own word and holds without the id beside it.
 *
 * @param links the package's links
 * @param debug debug log, names a state id the adapter does not know
 * @returns status and error text; `unknown` where the package is queued only because of an unknown state
 */
export function packageStatus(
  links: readonly JdLink[],
  debug: (msg: string) => void,
): { status: Status; error: string; unknown?: true } {
  const strange = new Set<JdLink>();
  for (const l of links) {
    const final = idOf(l, "FinalLinkState");
    const task = idOf(l, "PluginProgress");
    const extraction = idOf(l, "ExtractionStatus");
    if (final && !FINAL_OK.has(final) && !FINAL_FAILED.has(final)) {
      debug(`jdownloader: unknown state FinalLinkState:${final} (${l.name}) — not mapped`);
      if (l.finished !== true) {
        strange.add(l);
      }
    }
    if (task && !PLUGIN_TASKS.has(task)) {
      debug(`jdownloader: unknown state PluginProgress:${task} (${l.name}) — not mapped`);
      if (l.running === true) {
        strange.add(l);
      }
    }
    if (extraction && !EXTRACTION.has(extraction)) {
      debug(`jdownloader: unknown state ExtractionStatus:${extraction} (${l.name}) — not mapped`);
      strange.add(l);
    }
  }
  const known = links.filter(l => !strange.has(l));
  const running = links.some(l => l.running === true);
  const task = (ids: ReadonlySet<string>): boolean =>
    known.some(l => l.running === true && ids.has(idOf(l, "PluginProgress")));
  // what still loads counts more than an archive already unpacked beside it
  if (task(new Set(["DOWNLOAD"]))) {
    return { status: "downloading", error: "" };
  }
  if (known.some(l => idOf(l, "ExtractionStatus") === "RUNNING") || task(POST_TASKS)) {
    return { status: "postprocessing", error: "" };
  }
  const extractError = known.find(l => EXTRACT_FAILED.has(idOf(l, "ExtractionStatus")));
  if (extractError && !running) {
    return { status: "failed", error: asText(extractError.status) };
  }
  const all = (is: (l: JdLink) => boolean): boolean => links.length > 0 && strange.size === 0 && links.every(is);
  if (all(l => l.finished === true)) {
    return { status: "completed", error: "" };
  }
  const failed = known.find(l => FINAL_FAILED.has(idOf(l, "FinalLinkState")));
  if (failed && !running) {
    return { status: "failed", error: asText(failed.status) };
  }
  if (task(WAIT_TASKS)) {
    return { status: "waiting", error: "" };
  }
  if (all(l => l.enabled !== true || l.skipped === true)) {
    return { status: "paused", error: "" };
  }
  // the reason itself says that the link waits — JDownloader sends some without an id (DownloadsAPIV2Impl.java)
  if (known.some(l => l.advancedStatus?.ConditionalSkipReason !== undefined)) {
    return { status: "waiting", error: "" };
  }
  if (known.some(l => l.running === true)) {
    return { status: "downloading", error: "" };
  }
  return { status: "queued", error: "", ...(strange.size > 0 ? { unknown: true } : {}) };
}

/**
 * A single-link package from a key of the status table (`<fact>:<value>`).
 *
 * @param raw e.g. `FinalLinkState:OFFLINE`, `enabled:false`, `none`
 * @returns the link
 */
export function jdLinkFromRaw(raw: string): JdLink {
  const [fact, value = ""] = raw.split(/:(.*)/s);
  const base: JdLink = { uuid: 1, packageUUID: 10, name: "a.bin", enabled: true };
  switch (fact) {
    case "FinalLinkState":
      return {
        ...base,
        finished: FINAL_OK.has(value) || undefined,
        advancedStatus: { FinalLinkState: { id: value } },
      };
    case "ExtractionStatus":
      return {
        ...base,
        finished: true,
        advancedStatus: { FinalLinkState: { id: "FINISHED" }, ExtractionStatus: { id: value } },
      };
    case "PluginProgress":
      return { ...base, running: true, advancedStatus: { PluginProgress: { id: value } } };
    case "ConditionalSkipReason":
      return { ...base, advancedStatus: { ConditionalSkipReason: { id: value } } };
    case "enabled":
      return { uuid: 1, packageUUID: 10, name: "a.bin" };
    case "skipped":
      return { ...base, skipped: true };
    case "status-text-only":
      return { ...base, status: value };
    default:
      return base;
  }
}

/**
 * The map layer as the contract suite sees it: one raw fact → status.
 *
 * @param raw key of the status table
 * @param debug debug log
 * @returns the status
 */
export function mapJdStatus(raw: string | number, debug: (msg: string) => void): Status {
  return packageStatus([jdLinkFromRaw(String(raw))], debug).status;
}

/** Every researched fact (api-jdownloader.md § 3.3) and the status it maps to. */
export const statusTable = [
  ["FinalLinkState:FINISHED", "completed"],
  ["FinalLinkState:FINISHED_MIRROR", "completed"],
  ["FinalLinkState:FINISHED_SHA256", "completed"],
  ["FinalLinkState:FAILED", "failed"],
  ["FinalLinkState:FAILED_CRC32", "failed"],
  ["FinalLinkState:OFFLINE", "failed"],
  ["FinalLinkState:PLUGIN_DEFECT", "failed"],
  ["ExtractionStatus:RUNNING", "postprocessing"],
  ["ExtractionStatus:ERROR_PW", "failed"],
  ["ExtractionStatus:ERROR_CRC", "failed"],
  ["ExtractionStatus:SUCCESSFUL", "completed"],
  ["PluginProgress:DOWNLOAD", "downloading"],
  ["PluginProgress:WAIT", "waiting"],
  ["PluginProgress:CAPTCHA", "waiting"],
  ["PluginProgress:HASH", "postprocessing"],
  ["PluginProgress:EXTRACTION", "postprocessing"],
  ["enabled:false", "paused"],
  ["skipped:true", "paused"],
  ["ConditionalSkipReason:WaitingSkipReason", "waiting"],
  ["none", "queued"],
  ["status-text-only:Fertig", "queued"],
] as const satisfies readonly (readonly [string, Status])[];

const PAUSED_STATES = new Set(["PAUSE", "STOPPING", "STOPPED_STATE"]);

/**
 * @param state `downloadcontroller/getCurrentState`
 * @returns whether the download controller is held (paused or stopped)
 */
export function isHeld(state: unknown): boolean {
  return typeof state === "string" && PAUSED_STATES.has(state);
}

/**
 * The coarse status from the package's own booleans — only when its link list is missing.
 *
 * @param p the package of `queryPackages`
 * @returns the status
 */
function fromPackage(p: Record<string, unknown>): Status {
  if (p.finished === true) {
    return "completed";
  }
  if (p.running === true) {
    return "downloading";
  }
  return p.enabled === true ? "queued" : "paused";
}

/**
 * One poll into the common model. A download is a JD package (design decision 3).
 *
 * @param version `jd/version`
 * @param toolbar `toolbar/getStatus`
 * @param packages `downloadsV2/queryPackages`
 * @param links `downloadsV2/queryLinks`, null when that list failed
 * @param debug debug log
 * @returns the snapshot
 */
export function toSnapshot(
  version: string,
  toolbar: unknown,
  packages: unknown,
  links: unknown,
  debug: (msg: string) => void,
): ProgramSnapshot {
  const t = asRecord(toolbar);
  const state = asText(t.state);
  const paused = isHeld(state);
  const linkList = Array.isArray(links) ? (links as JdLink[]).filter(l => l && typeof l === "object") : null;
  const items: DownloadItem[] = [];
  for (const p of recordsIn(packages, "JDownloader's queryPackages")) {
    const key = idIn(p, "uuid", "JDownloader's queryPackages", "number");
    const own = linkList?.filter(l => l.packageUUID === p.uuid) ?? null;
    const read: ReturnType<typeof packageStatus> = own
      ? packageStatus(own, debug)
      : { status: fromPackage(p), error: "" };
    // a held controller starts nothing new, what runs it lets finish
    const runs = p.running === true || own?.some(l => l.running === true);
    const status = paused && !runs && !read.unknown ? heldStatus(read.status) : read.status;
    const added = (own ?? []).map(l => l.addedDate).filter((v): v is number => typeof v === "number" && v > 0);
    const done = (own ?? []).map(l => l.finishedDate).filter((v): v is number => typeof v === "number" && v > 0);
    items.push({
      key,
      name: asText(p.name),
      status,
      sizeBytes: sizeOf(p.bytesTotal),
      doneBytes: nonNegative(p.bytesLoaded),
      speedBps: p.running === true ? (nonNegative(p.speed) ?? 0) : 0,
      etaSeconds: eta(p.eta, []),
      addedMs: added.length ? Math.min(...added) : null,
      finishedMs: status === "completed" && done.length ? Math.max(...done) : null,
      error: read.error,
    });
  }
  return {
    status: {
      version,
      paused,
      downloadBps: nonNegative(t.speed),
      speedLimitBps: state !== "PAUSE" && t.limit === true ? (nonNegative(t.limitspeed) ?? 0) : 0,
    },
    items,
    complete: linkList !== null,
  };
}
