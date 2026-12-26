// Core decision K1 (accepted 2026-10-22, krobi: "alle soweit ok"): a download is the unit the user added — a
// JDownloader or pyLoad package with 20 files is one channel, not 20; likewise a torrent, an NZB job, an aria2 download
// (its top GID).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { ProgramEntry } from "../lib/core/model";
import { findProgram } from "../lib/programs/registry";

/** What the program answers, by its call — each case sets the calls its driver makes; any other one is refused. */
const replies = vi.hoisted(() => new Map<string, unknown>());
const reply = vi.hoisted(() => (call: string): Promise<unknown> => {
  return replies.has(call)
    ? Promise.resolve(replies.get(call))
    : Promise.reject(new Error(`the program was asked ${call}, which this case does not answer`));
});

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

// Each program's client is replaced by one that answers as the program's API does — the driver is the real one.
vi.mock("../lib/programs/jdownloader/client", async importOriginal => ({
  ...(await importOriginal<object>()),
  JdLocalTransport: class {
    call(path: string): Promise<unknown> {
      // its event channel stays silent
      return path.startsWith("/events/") ? new Promise(() => undefined) : reply(path);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/qbittorrent/client", () => ({
  QbClient: class {
    readonly needsLogin = false;
    async get(path: string): Promise<{ status: number; text: string; json: () => unknown }> {
      const body = await reply(path);
      return { status: 200, text: typeof body === "string" ? body : JSON.stringify(body), json: () => body };
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/pyload/client", () => ({
  PyClient: class {
    get(fn: string, query: Record<string, string> = {}): Promise<unknown> {
      return reply(`${fn}${Object.keys(query).length ? ` ${new URLSearchParams(query).toString()}` : ""}`);
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/aria2/client", () => ({
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
  AriaClient: class {
    multicall(calls: readonly (readonly [string, unknown[]])[]): Promise<unknown[]> {
      return Promise.all(calls.map(([method]) => reply(method)));
    }
    close(): void {}
  },
}));
vi.mock("../lib/programs/nzbget/client", () => ({
  NzbClient: class {
    call(method: string): Promise<unknown> {
      return reply(method);
    }
    close(): void {}
  },
}));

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

/**
 * Asks a program once.
 *
 * @param type a program type of the catalog
 * @param answers what the program answers, by its call
 * @returns the channels of its downloads in the object tree
 */
async function channels(type: string, answers: Record<string, unknown>): Promise<string[]> {
  for (const [call, answer] of Object.entries(answers)) {
    replies.set(call, answer);
  }
  const { a, manager } = instance(findProgram);
  await manager.start([{ id: "p", type, name: "P", host: "192.0.2.1", username: "user", password: "pw", apiKey: "k" }]);
  await settle();
  need(a.states.get("dl-manager.0.p.online") === true, `${type} did not answer: ${a.lines.join(" | ")}`);
  const downloads = [...a.objects.keys()]
    .filter(id => id.endsWith(".status"))
    .map(id => id.slice(0, -".status".length));
  return downloads.filter(id => a.objects.get(id)?.type === "channel");
}

/** How many files a download holds — the second one of each program holds two. */
const FILES = [20, 2];

describe("K1 a download is the unit the user added", () => {
  beforeEach(() => replies.clear());

  it("makes one channel of a JDownloader package, not one of each link", async () => {
    const pkg = (uuid: number, childCount: number): Record<string, unknown> => ({
      uuid,
      name: `package ${uuid}`,
      childCount,
      bytesTotal: 300,
      bytesLoaded: 100,
      enabled: true,
      finished: false,
    });
    const links = (packageUUID: number, count: number): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, i) => ({
        uuid: packageUUID * 100 + i,
        packageUUID,
        name: `part${i}.rar`,
        bytesTotal: 100,
        bytesLoaded: 0,
        enabled: true,
        finished: false,
      }));
    const found = await channels("jdownloader", {
      "/jd/version": 48637,
      "/toolbar/getStatus": { running: true, pause: false, state: "RUNNING", speed: 0, limit: false, limitspeed: 0 },
      "/downloadsV2/queryPackages": FILES.map((n, i) => pkg(i + 1, n)),
      "/downloadsV2/queryLinks": FILES.flatMap((n, i) => links(i + 1, n)),
    });
    expect(found).toHaveLength(FILES.length);
  });

  it("makes one channel of a pyLoad package, not one of each file", async () => {
    const found = await channels("pyload", {
      get_server_version: "0.5.0",
      status_server: { pause: false, active: 0, queue: 22, total: 22, speed: 0, download: true },
      get_queue_data: FILES.map((n, i) => ({
        pid: i + 1,
        name: `package ${i + 1}`,
        links: Array.from({ length: n }, (_, f) => ({ fid: i * 100 + f, name: `part${f}.rar`, size: 100, status: 3 })),
      })),
      status_downloads: [],
      free_space: 1_000_000_000,
      "get_config_value category=download&option=limit_speed": false,
      "get_config_value category=download&option=max_speed": -1,
    });
    expect(found).toHaveLength(FILES.length);
  });

  it("makes one channel of a torrent, not one of each file", async () => {
    const found = await channels("qbittorrent", {
      "app/version": "v5.0.0",
      // qBittorrent's list names a torrent once; how many files it holds stands nowhere in it
      "sync/maindata?rid=0": {
        rid: 1,
        full_update: true,
        torrents: Object.fromEntries(
          FILES.map((_n, i) => [
            String(i).repeat(40),
            {
              name: `torrent ${i}`,
              state: "downloading",
              content_path: `/downloads/torrent ${i}`,
              root_path: `/downloads/torrent ${i}`,
              size: 900,
              completed: 300,
              dlspeed: 1000,
            },
          ]),
        ),
        server_state: {},
      },
    });
    expect(found).toHaveLength(FILES.length);
  });

  it("makes one channel of an NZB job, not one of each file", async () => {
    // one group of NZBGet's listgroups is one NZB job; its files are FirstID…LastID
    const found = await channels("nzbget", {
      version: "24.8",
      status: { DownloadPaused: false, DownloadRate: 0, DownloadLimit: 0 },
      listgroups: FILES.map((n, i) => ({
        NZBID: i + 1,
        NZBName: `job ${i + 1}`,
        Kind: "NZB",
        Status: "DOWNLOADING",
        FirstID: i * 100,
        LastID: i * 100 + n - 1,
        FileCount: n,
        FileSizeLo: 2_000_000_000,
        FileSizeHi: 0,
        RemainingSizeLo: 2_000_000_000,
        RemainingSizeHi: 0,
      })),
      history: [],
    });
    expect(found).toHaveLength(FILES.length);
  });

  it("makes one channel of an aria2 download, not one of each file", async () => {
    const found = await channels("aria2", {
      "aria2.getVersion": { version: "1.37.0" },
      "aria2.tellActive": FILES.map((n, i) => ({
        gid: `gid${i}`,
        status: "active",
        totalLength: "900",
        completedLength: "0",
        downloadSpeed: "10",
        uploadSpeed: "0",
        bittorrent: { info: { name: `download ${i}` } },
        files: Array.from({ length: n }, (_, f) => ({ index: String(f + 1), path: `/downloads/${i}/${f}.iso` })),
      })),
      "aria2.tellWaiting": [],
      "aria2.tellStopped": [],
      "aria2.getGlobalStat": { downloadSpeed: "10", uploadSpeed: "0", numActive: "2", numWaiting: "0" },
      "aria2.getGlobalOption": { "max-overall-download-limit": "0", "max-overall-upload-limit": "0" },
    });
    expect(found).toHaveLength(FILES.length);
  });
});
