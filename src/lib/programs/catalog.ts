/**
 * What the adapter knows about each program type besides its driver — the one list the registry, the clients, the
 * duplicate check and the settings dialogs read. Types only from the core: nothing here pulls a driver in.
 */
import type { RequiredField } from "../core/model";

/** Program family — one pictogram per family (`admin/icons/<family>.svg`). */
export type Family = "jdownloader" | "torrent" | "usenet" | "aria2" | "pyload" | "downloadstation" | "freebox";

/**
 * How a program is logged into, which decides the fields of its settings dialog:
 * - `none` — no login (JDownloader's local API)
 * - `account` — My.JDownloader: e-mail, password, the JDownloader instance of the account
 * - `password` — a password only (Deluge's web interface), required
 * - `apiKey` — an API key, required (SABnzbd, Tribler)
 * - `secret` — an optional RPC secret in the API key field (aria2)
 * - `user` — user and password, both optional (NZBGet, rqbit, rTorrent, µTorrent, Hadouken)
 * - `requiredUser` — user and password, the user required (Download Station: a DSM account — an empty login would only
 *   count toward DSM's block of the address)
 * - `optionalUser` — user and password behind a switch (Transmission, Vuze)
 * - `userOrKey` / `keyOrUser` — user and password OR an API key, the first one preselected (qBittorrent / pyLoad)
 * - `pairing` — no field: the dialog asks the program for an app token, which the user grants on the device itself, and
 *   stores it in the API key (Freebox)
 */
export type Login =
  | "none"
  | "account"
  | "password"
  | "apiKey"
  | "secret"
  | "user"
  | "requiredUser"
  | "optionalUser"
  | "userOrKey"
  | "keyOrUser"
  | "pairing";

/** Every program type the catalog carries. */
export type ProgramType =
  | "jdownloader"
  | "jdownloader-cloud"
  | "qbittorrent"
  | "transmission"
  | "deluge"
  | "sabnzbd"
  | "nzbget"
  | "aria2"
  | "pyload"
  | "rqbit"
  | "rtorrent"
  | "tribler"
  | "vuze"
  | "utorrent"
  | "hadouken"
  | "downloadstation"
  | "nzbvortex"
  | "freebox";

/** One program type. */
export interface ProgramInfo {
  /** Program type as stored in the program store (`programs.json`, `rows[].type`). */
  readonly type: ProgramType;
  /** Product name, the same in every language. */
  readonly label: string;
  /** Pictogram family. */
  readonly family: Family;
  /** The program's default port — used when the settings leave the port empty (0 for a cloud account). */
  readonly port: number;
  /** The default path below the host, "" for the root. */
  readonly path: string;
  /** How the program is logged into. */
  readonly login: Login;
  /** The program answers over HTTPS out of the box — a new settings dialog starts with HTTPS on. */
  readonly tls?: boolean;
  /**
   * The program can delete the files of a download it removes, through its API (core decisions D-04 and D-13) — its card
   * offers the switch. aria2, pyLoad and rTorrent remove only the entry; which download a program cannot remove as the
   * switch says, its driver refuses.
   */
  readonly deletesFiles: boolean;
}

/** THE list of program types, in the order the settings dialog offers them. */
export const CATALOG: readonly ProgramInfo[] = [
  {
    type: "jdownloader",
    label: "JDownloader 2",
    family: "jdownloader",
    port: 3128,
    path: "",
    login: "none",
    deletesFiles: true,
  },
  {
    type: "jdownloader-cloud",
    label: "JDownloader 2",
    family: "jdownloader",
    port: 0,
    path: "",
    login: "account",
    deletesFiles: true,
  },
  {
    type: "qbittorrent",
    label: "qBittorrent",
    family: "torrent",
    port: 8080,
    path: "",
    login: "userOrKey",
    deletesFiles: true,
  },
  {
    type: "transmission",
    label: "Transmission",
    family: "torrent",
    port: 9091,
    path: "/transmission/rpc",
    login: "optionalUser",
    deletesFiles: true,
  },
  { type: "deluge", label: "Deluge", family: "torrent", port: 8112, path: "", login: "password", deletesFiles: true },
  { type: "sabnzbd", label: "SABnzbd", family: "usenet", port: 8080, path: "", login: "apiKey", deletesFiles: true },
  { type: "nzbget", label: "NZBGet", family: "usenet", port: 6789, path: "", login: "user", deletesFiles: true },
  {
    type: "aria2",
    label: "aria2",
    family: "aria2",
    port: 6800,
    path: "/jsonrpc",
    login: "secret",
    deletesFiles: false,
  },
  { type: "pyload", label: "pyLoad", family: "pyload", port: 8000, path: "", login: "keyOrUser", deletesFiles: false },
  { type: "rqbit", label: "rqbit", family: "torrent", port: 3030, path: "", login: "user", deletesFiles: true },
  {
    type: "rtorrent",
    label: "rTorrent",
    family: "torrent",
    port: 8080,
    path: "/RPC2",
    login: "user",
    deletesFiles: false,
  },
  { type: "tribler", label: "Tribler", family: "torrent", port: 20100, path: "", login: "apiKey", deletesFiles: true },
  // the Web Remote plugin (xmwebui) speaks Transmission's RPC under Transmission's path (Sonarr `Vuze : TransmissionBase`)
  {
    type: "vuze",
    label: "Vuze",
    family: "torrent",
    port: 9091,
    path: "/transmission/rpc",
    login: "optionalUser",
    deletesFiles: true,
  },
  // the Web UI API under /gui/ (Sonarr UTorrentProxy.cs: resource "/gui/", port 8080 as µTorrent Server's ut_webui_port)
  {
    type: "utorrent",
    label: "µTorrent",
    family: "torrent",
    port: 8080,
    path: "/gui",
    login: "user",
    deletesFiles: true,
  },
  // JSON-RPC under <root>api (Sonarr HadoukenProxy.cs; Hadouken 5.2.0 hadouken.json.template: port 7070, root "/")
  {
    type: "hadouken",
    label: "Hadouken",
    family: "torrent",
    port: 7070,
    path: "/api",
    login: "user",
    deletesFiles: true,
  },
  // Synology's Web API below /webapi/ on DSM's own port (Sonarr DownloadStationSettings.cs: port 5000, no URL base)
  {
    type: "downloadstation",
    label: "Download Station",
    family: "downloadstation",
    port: 5000,
    path: "",
    login: "requiredUser",
    deletesFiles: true,
  },
  // HTTPS on port 4321 with a self-signed certificate out of the box (Sonarr NzbVortexSettings.cs and NzbVortexProxy.cs;
  // Network API documentation p. 6), the API below /api/
  {
    type: "nzbvortex",
    label: "NZBVortex",
    family: "usenet",
    port: 4321,
    path: "",
    login: "apiKey",
    tls: true,
    deletesFiles: true,
  },
  // Freebox OS: HTTPS at mafreebox.freebox.fr with a certificate of Free's own CA, the API below /api/v8/ (documentation,
  // index; v8 carries every download call of API 16.0, the objects are those of v1) — plain HTTP answers on port 80
  {
    type: "freebox",
    label: "Freebox",
    family: "freebox",
    port: 443,
    path: "/api/v8",
    login: "pairing",
    tls: true,
    deletesFiles: true,
  },
];

/**
 * @param type program type from outside (settings, device object)
 * @returns its catalog entry, undefined for a type the adapter does not know
 */
export function programInfo(type: string): ProgramInfo | undefined {
  return CATALOG.find(p => p.type === type);
}

/** A program an earlier version offered although it loads nothing itself (core decision D-14). */
export interface RetiredProgram {
  /** Product name, the same in every language. */
  readonly label: string;
  /** The programs of the catalog that load behind it — one of them takes its place. */
  readonly behind: string;
}

/** The retired program types: a card of one gets no device and says what takes its place. */
export const RETIRED: Readonly<Record<string, RetiredProgram>> = {
  // the torrent clients Flood 4.17.0 connects to (jesec/flood@687f19d581b5 README.md:9–18)
  flood: { label: "Flood", behind: "rTorrent, qBittorrent, Transmission, Deluge" },
};

/**
 * @param type program type of a stored row
 * @returns what stands for a retired program, undefined for every other type
 */
export function retiredProgram(type: string): RetiredProgram | undefined {
  return Object.hasOwn(RETIRED, type) ? RETIRED[type] : undefined;
}

/**
 * @param type a program type the code names itself
 * @returns its catalog entry
 */
export function catalogEntry(type: ProgramType): ProgramInfo {
  const info = programInfo(type);
  if (!info) {
    throw new Error(`catalog: no entry for ${type}`);
  }
  return info;
}

/**
 * @param info the program
 * @returns the fields a settings row must fill for it
 */
export function needsOf(info: Pick<ProgramInfo, "login">): RequiredField[] {
  switch (info.login) {
    case "account":
      return ["username", "password", "device"];
    case "password":
      return ["host", "password"];
    case "apiKey":
      return ["host", "apiKey"];
    case "requiredUser":
      return ["host", "username"];
    case "pairing":
      return ["host", "apiKey"];
    default:
      return ["host"];
  }
}

/** The address part of a settings row. */
export interface Endpoint {
  /** Host name or IP address. */
  host: string;
  /** Port, 0 = the program's default. */
  port: number;
  /** Use TLS. */
  https: boolean;
  /** Path below the host, "" = the program's default. */
  path: string;
}

/**
 * @param cfg the row's address
 * @param info the program's defaults
 * @returns the port and path the program is actually reached at — the path with a leading and no trailing `/`, "" for
 *   the root
 */
export function effectiveEndpoint(
  cfg: Endpoint,
  info: Pick<ProgramInfo, "port" | "path">,
): { port: number; path: string } {
  const own = cfg.path.trim().replace(/\/+$/, "");
  const path = own || info.path;
  return { port: cfg.port || info.port, path: path && !path.startsWith("/") ? `/${path}` : path };
}

/**
 * @param cfg the row's address
 * @param info the program's defaults
 * @param scheme `http` (→ `https` with TLS) or `ws` (→ `wss`)
 * @returns `<scheme>://<host>:<port><path>` — the base every client appends its own endpoint to
 */
export function baseUrl(
  cfg: Endpoint,
  info: Pick<ProgramInfo, "port" | "path">,
  scheme: "http" | "ws" = "http",
): string {
  const { port, path } = effectiveEndpoint(cfg, info);
  // an IPv6 address goes in brackets — its colons would read as the port
  const host = cfg.host.includes(":") && !cfg.host.startsWith("[") ? `[${cfg.host}]` : cfg.host;
  return `${scheme}${cfg.https ? "s" : ""}://${host}:${port}${path}`;
}
