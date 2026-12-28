import { baseUrl, programInfo, retiredProgram, type RetiredProgram } from "../programs/catalog";
import { SettingsError } from "../start-failure";
import type { ProgramConfig, ProgramEntry, RequiredField } from "./model";
import { programId, sanitize } from "./ids";
import type { TreeScope } from "./tree";

/** One program row after reading. */
export interface ProgramRow {
  /** Device id, stored in the row (`device-id.ts`). */
  id: string;
  /** The id follows the id scheme — false for a My.JDownloader row whose instance id is not known yet. */
  scheme: boolean;
  /** Switched on on its card — never for a retired program. */
  enabled: boolean;
  /** Cleaned values. */
  cfg: ProgramConfig;
  /** Why the row cannot run, empty when it can (always empty for a disabled row). */
  problem: string;
  /** Its own choice to delete a download's files when removing it (core decision D-04) — the general switch overrules it. */
  deleteFiles: boolean;
  /** Set for a program that loads nothing itself: it never runs and has no device (core decision D-14). */
  retired?: RetiredProgram;
  /** The program's registry entry — present exactly when the row is enabled and can run. */
  entry?: ProgramEntry;
}

const FIELD_TEXT: Readonly<Record<RequiredField, string>> = {
  host: "host missing",
  username: "user missing",
  password: "password missing",
  apiKey: "API key missing",
  device: "device missing",
};

/**
 * @param v a stored field
 * @returns the text without surrounding blanks, empty for anything else
 */
export const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * @param v a stored port
 * @returns the port, 0 (the program's default) for anything that is no port
 */
export function portOf(v: unknown): number {
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v < 65536 ? v : 0;
}

/**
 * @param id a stored device id
 * @returns it when it is a valid id segment, "" otherwise
 */
const sanitizeId = (id: string): string => (id === sanitize(id) ? id : "");

/**
 * The device id a row had up to 0.2.0: `<type>-<key>` from the row's ID column.
 *
 * @param raw a stored row
 * @returns its old device id
 */
export function legacyId(raw: Record<string, unknown>): string {
  return programId(sanitize(str(raw.type)) || "program", str(raw.key));
}

/**
 * @param raw a stored row
 * @returns its device id: the stored one, else the one a row up to 0.2.0 had
 */
export function rowId(raw: Record<string, unknown>): string {
  return sanitizeId(str(raw.id)) || legacyId(raw);
}

/**
 * Reads the program rows (secrets readable, see `store.ts`). Every row that has a type becomes a row here — an
 * unusable one carries its problem, so its device can show it.
 *
 * @param raw the rows
 * @param find registry lookup
 * @returns the rows in stored order
 */
export function parsePrograms(raw: unknown, find: (type: string) => ProgramEntry | undefined): ProgramRow[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const rows: ProgramRow[] = [];
  const seen = new Set<string>();
  for (const r of raw as unknown[]) {
    if (!r || typeof r !== "object") {
      continue;
    }
    const o = r as Record<string, unknown>;
    const port = portOf(o.port);
    const cfg: ProgramConfig = {
      type: str(o.type),
      name: str(o.name),
      host: str(o.host),
      port,
      https: o.https === true,
      path: str(o.path),
      username: str(o.username),
      password: str(o.password),
      apiKey: str(o.apiKey),
      device: str(o.device),
      deviceId: str(o.deviceId),
    };
    const id = rowId(o);
    const retired = retiredProgram(cfg.type);
    const enabled = o.enabled !== false && !retired;
    let problem = "";
    let entry: ProgramEntry | undefined;
    if (enabled) {
      entry = cfg.type ? find(cfg.type) : undefined;
      if (!cfg.type) {
        problem = "program type missing";
      } else if (!entry) {
        problem = `unknown program type: ${cfg.type}`;
      } else if (seen.has(id)) {
        problem = `device id ${id} is used twice`;
      } else {
        const missing = entry.needs.find(f => !cfg[f]);
        const twin = missing ? undefined : twinOf(cfg, rows);
        problem = missing ? FIELD_TEXT[missing] : twin ? `same program as ${twin.id}` : "";
      }
    }
    seen.add(id);
    rows.push({
      id,
      scheme: o.idPending !== true,
      enabled,
      cfg,
      problem,
      deleteFiles: o.deleteFiles === true,
      ...(retired ? { retired } : {}),
      ...(entry && !problem ? { entry } : {}),
    });
  }
  return rows;
}

/**
 * What identifies a program besides its device id — shown on its card, stored at its device and compared to find a
 * program configured twice.
 *
 * @param cfg the row
 * @returns the URL the program is reached at (its default port and path filled in), or `<account>/<device>` for a
 *   program reached through a cloud account
 */
export function addressOf(
  cfg: Pick<ProgramConfig, "type" | "host" | "port" | "https" | "path" | "username" | "device">,
): string {
  if (!cfg.host) {
    return `${cfg.username}/${cfg.device}`;
  }
  return baseUrl(cfg, programInfo(cfg.type) ?? { port: 0, path: "" }).replace(/:0(?=\/|$)/, "");
}

/** The fields of a row that say which program it reaches. */
type Target = Pick<ProgramConfig, "type" | "host" | "port" | "https" | "path" | "username" | "device">;

/**
 * @param cfg a row
 * @returns what two rows share when they reach the same program: the address without its scheme (TLS or not, it is the
 *   same program), lower case — the settings dialog embeds these to refuse a second entry for one program
 */
export function programKey(cfg: Target): string {
  return addressOf(cfg)
    .replace(/^[a-z]+:\/\//, "")
    .toLowerCase();
}

/**
 * Two rows that reach the same program — the same host, port and path or the same account and device. The adapter would
 * ask it twice and build two devices for it.
 *
 * @param a one row
 * @param b the other
 * @returns whether both reach the same program
 */
export function sameProgram(a: Target, b: Target): boolean {
  return programKey(a) === programKey(b);
}

/**
 * @param cfg a row that is to run
 * @param others the rows parsed so far
 * @returns the row that already holds the same program (decision 15), if any
 */
export function twinOf(cfg: Target, others: readonly ProgramRow[]): ProgramRow | undefined {
  return others.find(o => blocksAddress(o) && sameProgram(o.cfg, cfg));
}

/**
 * A row that holds its program for itself: it is switched on and can run. A switched-off row or one with a problem
 * asks nothing, so a second entry for the same program may run (decision 15).
 *
 * @param row a parsed row
 * @returns whether no other enabled row may reach the same program
 */
export function blocksAddress(row: ProgramRow): boolean {
  return row.enabled && !row.problem;
}

/**
 * The setting a start refuses (start-failure standard): a poll interval that is set but is no number — only a script or
 * a hand-edited instance object writes one. A missing or empty one runs at 10 s, a number outside 10 s to 1 h at the
 * nearest bound (a value stored before 0.3.1 below 10 s among them).
 *
 * @param raw `native.pollInterval`
 * @throws {SettingsError} when it is set but no number
 */
export function checkPollInterval(raw: unknown): void {
  if (raw !== undefined && raw !== null && intervalSeconds(raw) === undefined) {
    throw new SettingsError(
      `The poll interval ${JSON.stringify(raw)} is no number of seconds — enter 10 to 3600 in the adapter settings`,
    );
  }
}

/**
 * @param raw `native.pollInterval`
 * @returns the seconds it holds — a number or a numeric text, an empty text as 0 —, undefined when it holds none
 */
function intervalSeconds(raw: unknown): number | undefined {
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    return undefined;
  }
  return n;
}

/**
 * @param raw `native.pollInterval` in seconds
 * @returns the poll interval in ms, 10 s to 1 h (a stored value below 10 s runs at 10 s), 10 s when unusable
 */
export function parsePollInterval(raw: unknown): number {
  const n = intervalSeconds(raw);
  return n === undefined ? 10_000 : Math.min(3600, Math.max(10, Math.round(n))) * 1000;
}

const TREE_SCOPES: readonly TreeScope[] = ["all", "withoutCompleted", "unfinished"];

/**
 * @param raw `native.treeScope`
 * @returns which downloads the object tree shows, `all` when unknown
 */
export function parseTreeScope(raw: unknown): TreeScope {
  return TREE_SCOPES.find(s => s === raw) ?? "all";
}

/**
 * @param raw `native.maxDownloads`
 * @returns how many downloads per program the object tree shows, 0 to 1000 (0 = all), 100 when unusable
 */
export function parseMaxDownloads(raw: unknown): number {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    return 100;
  }
  return Math.min(1000, Math.max(0, Math.floor(n)));
}
