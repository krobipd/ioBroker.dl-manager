// Core decision K3 (accepted 2026-10-22, krobi: "alle soweit ok"): an unknown raw status becomes "queued" with a debug
// line — when a program update brings a new status, the download shows "queued" instead of an error, and the debug log
// names the raw value so it can be added.
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { ProgramEntry } from "../lib/core/model";
import type * as statusModule from "../lib/core/status";
import type { ProgramType } from "../lib/programs/catalog";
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

/**
 * rTorrent forms its raw status from flags of 0 and 1, so no answer of today carries an unknown one. While `on` holds, the
 * raw status it formed counts as one no table knows; `raw` is that status.
 */
const unlisted = vi.hoisted(() => ({ on: false, raw: "" }));
vi.mock("../lib/core/status", async original => {
  const real = await original<typeof statusModule>();
  return {
    ...real,
    statusFrom: (...[table, raw, ...rest]: Parameters<typeof real.statusFrom>) => {
      unlisted.raw = raw;
      return real.statusFrom(unlisted.on ? new Map() : table, raw, ...rest);
    },
  };
});

type Row = Record<string, unknown>;
/** What the program behind the clients below answers. */
const program = vi.hoisted(() => ({
  /** Its downloads, one row each, in its own words — SABnzbd and NZBGet list the ones with `past` in their history. */
  rows: [] as Record<string, unknown>[],
  /** Its own pause of the whole program holds. */
  held: false,
}));

// Each program's client is replaced by one that answers as the program's API does — the driver is the real one.
const jd = vi.hoisted(
  () =>
    class {
      call(path: string): Promise<unknown> {
        const state = program.held ? "STOPPED_STATE" : "RUNNING";
        const own = { enabled: true, bytesTotal: 100, bytesLoaded: 25, speed: 10 };
        switch (path) {
          case "/jd/version":
            return Promise.resolve(50000);
          case "/toolbar/getStatus":
            return Promise.resolve({ state, speed: 0, limit: false });
          case "/downloadcontroller/getCurrentState":
            return Promise.resolve(state);
          case "/downloadsV2/queryLinks":
            return Promise.resolve(program.rows.map(r => ({ ...own, ...r, packageUUID: r.uuid })));
          case "/downloadsV2/queryPackages":
            return Promise.resolve(program.rows.map(r => ({ ...own, ...r })));
        }
        // its event channel stays silent
        return path.startsWith("/events/") ? new Promise(() => undefined) : Promise.resolve(true);
      }
      close(): void {}
    },
);
vi.mock("../lib/programs/jdownloader/client", async original => ({
  ...(await original<object>()),
  JdLocalTransport: jd,
}));
vi.mock("../lib/programs/jdownloader/cloud", async original => ({
  ...(await original<object>()),
  JdCloudTransport: jd,
}));
vi.mock("../lib/programs/qbittorrent/client", () => ({
  QbClient: class {
    needsLogin = false;
    get(path: string): Promise<{ text: string; json: () => unknown }> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.name, r]));
      const all = { full_update: true, rid: 1, torrents, server_state: { session_state: program.held } };
      return Promise.resolve(
        path === "app/version" ? { text: "v5.3.1", json: () => ({}) } : { text: "", json: () => all },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/transmission/client", () => ({
  TrClient: class {
    call(method: string): Promise<Record<string, unknown>> {
      const session = { version: "4.1.5 (abc)", az_version: "5.7.6.0", download_dir: "" };
      return Promise.resolve(
        method === "torrent_get" ? { torrents: program.rows } : method === "session_get" ? session : {},
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/deluge/client", () => ({
  DlClient: class {
    readonly version = "2.2.0";
    call(method: string): Promise<unknown> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.name, r]));
      return Promise.resolve(
        method === "web.update_ui"
          ? { connected: true, stats: {}, torrents }
          : method === "core.is_session_paused"
            ? program.held
            : {},
      );
    }
    reset(): void {}
    close(): void {}
  },
}));
vi.mock("../lib/programs/sabnzbd/client", () => ({
  SabClient: class {
    readonly apiKey = "key";
    call({ mode }: Record<string, string>): Promise<Record<string, unknown>> {
      const slots = program.rows.filter(r => (r.past === true) === (mode === "history"));
      return Promise.resolve(
        mode === "queue"
          ? { queue: { version: "5.2.0", paused: program.held, slots } }
          : mode === "history"
            ? { history: { slots, last_history_update: 1 } }
            : { status: true },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/nzbget/client", () => ({
  NzbClient: class {
    call(method: string): Promise<unknown> {
      const answers: Record<string, unknown> = {
        version: "26.3",
        status: { DownloadPaused: program.held, DownloadRate: 0 },
        listgroups: program.rows.filter(r => r.past !== true),
        history: program.rows.filter(r => r.past === true),
      };
      return Promise.resolve(answers[method] ?? true);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/pyload/client", () => ({
  PyClient: class {
    get(fn: string): Promise<unknown> {
      const answers: Record<string, unknown> = {
        get_server_version: "0.5.0b3.dev102",
        status_server: { pause: program.held, speed: 0 },
        get_queue_data: program.rows.map(r => ({ pid: r.fid, name: r.name, links: [r] })),
        status_downloads: [],
      };
      return Promise.resolve(answers[fn] ?? 0);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/aria2/client", () => ({
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
  AriaClient: class {
    multicall(): Promise<unknown[]> {
      const waits = (r: Record<string, unknown>): boolean => r.status === "waiting" || r.status === "paused";
      const ended = (r: Record<string, unknown>): boolean => r.status === "complete" || r.status === "error";
      const active = program.rows.filter(r => !waits(r) && !ended(r));
      const lists = [active, program.rows.filter(waits), program.rows.filter(ended)];
      return Promise.resolve([{ version: "1.37.0" }, ...lists, {}, {}]);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/rqbit/client", () => ({
  RqClient: class {
    get(path: string): Promise<unknown> {
      const rates = { download_speed: { mbps: 0 }, upload_speed: { mbps: 0 } };
      const torrents = program.rows.map(({ info_hash, name, ...stats }) => ({ info_hash, name, stats }));
      return Promise.resolve(path === "/" ? { version: "9.1.0" } : path === "/stats" ? rates : { torrents });
    }
    getIfServed(): Promise<unknown> {
      return Promise.resolve(undefined);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/rtorrent/client", () => ({
  RtClient: class {
    call(method: string): Promise<unknown> {
      return Promise.resolve(method === "system.client_version" ? "0.16.31" : 0);
    }
    multicall(): Promise<unknown[]> {
      // the driver's columns: hash, name, state, is_open, is_active, complete, hashing, is_hash_checking, size, done,
      // down, up, uploaded, ratio, …, message
      const rows = program.rows.map(r => [
        ...[r.hash, r.name, r.state ?? 0, r.open ?? 1, r.active ?? 0, r.complete ?? 0, r.hashing ?? 0, r.checks ?? 0],
        ...[100, 25, r.down ?? 0, 0, 0, 0, 0, r.message ?? "", "", 0, 0, ""],
      ]);
      return Promise.resolve([0, 0, 0, 0, rows]);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/tribler/client", () => ({
  TblClient: class {
    send(_method: string, path: string): Promise<unknown> {
      return Promise.resolve(
        path === "/api/versioning/versions/current"
          ? { version: "8.4.3" }
          : path === "/api/settings"
            ? { settings: {} }
            : { downloads: program.rows },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/flood/client", () => ({
  FloodClient: class {
    version(): Promise<string | null> {
      return Promise.resolve("4.20.1");
    }
    send(_method: string, path: string): Promise<unknown> {
      const torrents = Object.fromEntries(program.rows.map(r => [r.hash, r]));
      const limits = { throttleGlobalDownSpeed: -1, throttleGlobalUpSpeed: -1 };
      const settings = { ...limits, networkMaxOpenFiles: -1, piecesMemoryMax: -1 };
      return Promise.resolve(path === "/client/settings" ? settings : { torrents });
    }
    close(): void {}
  },
}));
/** The columns µTorrent and Hadouken list a torrent with: hash, status bits, name, size, progress, …, download rate. */
const columns = vi.hoisted(() => (r: Record<string, unknown>) => [
  r.hash,
  r.bits,
  r.name,
  100,
  r.progress ?? 250,
  0,
  0,
  0,
  0,
  r.down ?? 0,
  0,
  "",
]);
vi.mock("../lib/programs/utorrent/client", () => ({
  UtClient: class {
    tryCall(): Promise<Record<string, unknown>> {
      return Promise.resolve({ version: { major_version: 3, minor_version: 5, tiny_version: 5 }, build: 46348 });
    }
    call(query: string): Promise<Record<string, unknown>> {
      return Promise.resolve(
        query === "list=1" ? { build: 46348, torrents: program.rows.map(columns) } : { settings: [] },
      );
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/hadouken/client", () => ({
  HkClient: class {
    call(method: string): Promise<unknown> {
      const answers: Record<string, unknown> = {
        "core.getSystemInfo": { versions: { hadouken: "5.2.0" } },
        "webui.getSettings": { settings: [] },
        "webui.getProperties": { props: [{ auto_managed: true }] },
        "webui.list": { torrents: program.rows.map(columns) },
      };
      return Promise.resolve(answers[method] ?? null);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/downloadstation/client", async original => ({
  ...(await original<object>()),
  DsClient: class {
    call(api: string, method: string): Promise<unknown> {
      return Promise.resolve(
        api !== "SYNO.DownloadStation.Info"
          ? { tasks: program.rows }
          : method === "getinfo"
            ? { version_string: "4.1.2-5012", is_manager: true }
            : { bt_max_upload: 0 },
      );
    }
    reset(): void {}
    close(): void {}
  },
}));
vi.mock("../lib/programs/nzbvortex/client", () => ({
  NvClient: class {
    get(resource: string): Promise<Record<string, unknown>> {
      const answers: Record<string, Record<string, unknown>> = {
        "app/appversion": { appversion: "3.5.0" },
        speedlimit: { speedlimit_enabled: false },
        nzb: { nzbs: program.rows },
      };
      return Promise.resolve(answers[resource] ?? { result: "ok" });
    }
    reset(): void {}
    close(): void {}
  },
}));
vi.mock("../lib/programs/freebox/client", () => ({
  FbxClient: class {
    apiVersion(): Promise<Record<string, unknown>> {
      return Promise.resolve({ api_version: "16.0" });
    }
    call(_method: string, resource: string): Promise<unknown> {
      const config = { throttling: { normal: { rx_rate: 0, tx_rate: 0 } } };
      return Promise.resolve(resource === "downloads/config/" ? config : program.rows);
    }
    reset(): void {}
    close(): void {}
  },
}));

/** What stands in every row of a program beside its status: how it names the download. */
const NAMED: Readonly<Record<ProgramType, (n: number) => Row>> = {
  jdownloader: n => ({ uuid: n, name: String(n) }),
  "jdownloader-cloud": n => ({ uuid: n, name: String(n) }),
  qbittorrent: n => ({ name: String(n) }),
  transmission: n => ({ hash_string: String(n), name: String(n) }),
  deluge: n => ({ name: String(n) }),
  sabnzbd: n => ({ nzo_id: String(n), filename: String(n), name: String(n) }),
  nzbget: n => ({ NZBID: n, NZBName: String(n), Name: String(n), Kind: "NZB" }),
  aria2: n => ({ gid: String(n), bittorrent: { info: { name: String(n) } } }),
  pyload: n => ({ fid: n, name: String(n) }),
  rqbit: n => ({ info_hash: String(n), name: String(n) }),
  rtorrent: n => ({ hash: String(n), name: String(n) }),
  tribler: n => ({ infohash: String(n), name: String(n) }),
  flood: n => ({ hash: String(n), name: String(n), tags: [] }),
  vuze: n => ({ hash_string: String(n), name: String(n) }),
  utorrent: n => ({ hash: String(n), name: String(n) }),
  hadouken: n => ({ hash: String(n), name: String(n) }),
  downloadstation: n => ({ id: String(n), title: String(n), type: "bt" }),
  nzbvortex: n => ({ id: n, uiTitle: String(n) }),
  freebox: n => ({ id: n, name: String(n), type: "bt" }),
};

/** The object and state store of an instance, in memory — this guard's own copy (a guard imports no test code). */
class Memory implements ManagerAdapter {
  readonly namespace = "dl-manager.0";
  readonly objects = new Map<string, ioBroker.Object>();
  readonly states = new Map<string, ioBroker.StateValue>();
  /** Every log line, `<level>: <text>`. */
  readonly lines: string[] = [];
  readonly log = {
    debug: (m: string): void => void this.lines.push(`debug: ${m}`),
    info: (m: string): void => void this.lines.push(`info: ${m}`),
    warn: (m: string): void => void this.lines.push(`warn: ${m}`),
  };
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

/** The instance's program manager on the in-memory store. */
interface Instance {
  a: Memory;
  manager: ProgramManager;
  /** The next polls, run by hand ({@link pollAgain}). */
  planned: (() => void)[];
  /** Every problem reported to the user, title and action. */
  problems: string[];
}

/**
 * @param find the registry lookup
 * @param opts the settings of the instance that are not the usual ones
 * @returns the instance, nothing started yet
 */
function instance(find: (type: string) => ProgramEntry | undefined, opts: Partial<ManagerOptions> = {}): Instance {
  const a = new Memory();
  const planned: (() => void)[] = [];
  const problems: string[] = [];
  const manager = new ProgramManager(
    {
      adapter: a,
      timers: { setTimeout: (fn: () => void) => void planned.push(fn), clearTimeout: () => undefined },
      find,
      problems: { report: (_key, title, action) => void problems.push(`${title} ${action}`), forget: () => undefined },
      moveDevice: () => Promise.resolve(),
    },
    { intervalMs: 10_000, scope: "all", limit: 0, ...opts },
  );
  return { a, manager, planned, problems };
}

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

/** One download as the object tree shows it. */
interface Shown {
  status: ioBroker.StateValue | undefined;
  error: ioBroker.StateValue;
}

/**
 * Asks a program once, through its own driver.
 *
 * @param type the program
 * @param rows the raw status of each download, in the program's own words
 * @param held whether the program's own pause holds
 * @returns each download as the object tree shows it, in the order of `rows`, and the adapter's log
 */
async function asked(
  type: ProgramType,
  rows: readonly Row[],
  held = false,
): Promise<{ shown: Shown[]; log: string[] }> {
  program.rows = rows.map((r, i) => ({ ...NAMED[type](i + 1), ...r }));
  program.held = held;
  const { a, manager } = instance(findProgram);
  const account = { username: "me@example.com", device: "Cellar", deviceId: "aaaa1111" };
  await manager.start([{ id: "p", type, name: "P", host: "192.0.2.1", password: "pw", apiKey: "key", ...account }]);
  await settle();
  need(a.states.get("dl-manager.0.p.online") === true, `${type} did not answer: ${a.lines.join(" | ")}`);
  const shown = rows.map((_r, i) => {
    const at = [...a.objects].find(([, o]) => o.type === "channel" && o.common.name === String(i + 1))?.[0];
    need(at, `${type} shows no download ${i + 1}`);
    // a program that tells no error text has no datapoint for one
    return { status: a.states.get(`${at}.status`), error: a.states.get(`${at}.error`) ?? "" };
  });
  return { shown, log: a.lines };
}

/** Raw statuses no program reports today, in the form each one writes its own — and the value a debug line has to name. */
const UNKNOWN: Readonly<Record<ProgramType, readonly { raw: Row; value: string }[]>> = {
  jdownloader: [{ raw: { advancedStatus: { FinalLinkState: { id: "BRANDNEW" } } }, value: "BRANDNEW" }],
  "jdownloader-cloud": [{ raw: { advancedStatus: { FinalLinkState: { id: "BRANDNEW" } } }, value: "BRANDNEW" }],
  qbittorrent: [{ raw: { state: "brandNew" }, value: "brandNew" }],
  transmission: [{ raw: { status: 77, metadata_percent_complete: 1 }, value: "77" }],
  deluge: [{ raw: { state: "Brandnew" }, value: "Brandnew" }],
  sabnzbd: [
    { raw: { status: "Brandnew" }, value: "Brandnew" },
    { raw: { past: true, status: "Completely new" }, value: "Completely new" },
  ],
  // in the queue and in the history
  nzbget: [
    { raw: { Status: "BRANDNEW" }, value: "BRANDNEW" },
    { raw: { past: true, Status: "COMPLETELY NEW" }, value: "COMPLETELY NEW" },
  ],
  aria2: [{ raw: { status: "brandnew" }, value: "brandnew" }],
  pyload: [{ raw: { status: 77, size: 100 }, value: "77" }],
  rqbit: [{ raw: { state: "brandnew" }, value: "brandnew" }],
  // it tells its state in flags of 0 and 1, so no answer of today carries an unknown one — see the case below
  rtorrent: [],
  tribler: [{ raw: { status: "BRANDNEW" }, value: "BRANDNEW" }],
  flood: [{ raw: { status: ["brandnew"] }, value: "brandnew" }],
  vuze: [{ raw: { status: 77, metadata_percent_complete: 1 }, value: "77" }],
  utorrent: [{ raw: { bits: 256 }, value: "256" }],
  hadouken: [{ raw: { bits: 256 }, value: "256" }],
  downloadstation: [{ raw: { status: "brandnew" }, value: "brandnew" }],
  nzbvortex: [{ raw: { state: 77, isPaused: false }, value: "77" }],
  freebox: [{ raw: { status: "brandnew" }, value: "brandnew" }],
};
const TYPES = Object.keys(UNKNOWN) as ProgramType[];

describe("K3 an unknown raw status becomes queued, with a debug line", () => {
  it("shows a download with an unknown raw status as queued, whatever the program", async () => {
    for (const type of TYPES) {
      const { shown } = await asked(
        type,
        UNKNOWN[type].map(u => u.raw),
      );
      expect(
        shown.map(s => s.status),
        type,
      ).toEqual(UNKNOWN[type].map(() => "queued"));
    }
  });

  it("shows no error for it", async () => {
    for (const type of TYPES) {
      const { shown } = await asked(
        type,
        UNKNOWN[type].map(u => u.raw),
      );
      expect(
        shown.map(s => s.error),
        type,
      ).toEqual(UNKNOWN[type].map(() => ""));
    }
  });

  it("names the raw value in the adapter's debug log", async () => {
    for (const type of TYPES) {
      const { log } = await asked(
        type,
        UNKNOWN[type].map(u => u.raw),
      );
      for (const { value } of UNKNOWN[type]) {
        expect(log.filter(l => l.startsWith("debug: ")).join("\n"), type).toContain(value);
      }
    }
  });

  it("does the same at rTorrent with a state its flags do not form today", async () => {
    unlisted.on = true;
    try {
      const { shown, log } = await asked("rtorrent", [{ state: 1, active: 1, down: 10 }]);
      need(unlisted.raw, "rTorrent forms no raw status");
      expect(shown).toEqual([{ status: "queued", error: "" }]);
      expect(log.filter(l => l.startsWith("debug: ")).join("\n")).toContain(unlisted.raw);
    } finally {
      unlisted.on = false;
    }
  });
});
