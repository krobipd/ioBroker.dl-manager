// Core decision D-02 (accepted 2026-10-22): all download programs run in the same dl-manager instance, each one a device
// (not one adapter per downloader — see D-01); every download is its own channel with typed single datapoints (status,
// progress, speed …) usable in Blockly, never a JSON list instead of that subtree. krobi 2026-09-28 21:11, asked "one
// instance with all programs? downloads as sums plus a JSON list instead of a subtree per download?": "yes, what else?
// one adapter = one instance! of course. what is a user supposed to do with a JSON list???" · 2026-10-22 22:51: "one
// adapter = one instance means here that we run several downloaders in one adapter instance" — "and not build 10
// adapters with one downloader each".
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { DownloadItem, ProgramDriver, ProgramEntry } from "../lib/core/model";
import { CATALOG } from "../lib/programs/catalog";

// adapter-core's I18n needs a running adapter; a text is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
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
 * @param n the n-th download of a program
 * @returns it, loading
 */
const download = (n: number): DownloadItem => ({
  key: `k${n}`,
  name: `film ${n}`,
  status: "downloading",
  sizeBytes: 200,
  doneBytes: 50,
  speedBps: 1_000_000,
  etaSeconds: 60,
  error: "",
});

/** One instance with every program of the catalog. */
interface All {
  a: Memory;
  /** The programs that were asked. */
  asked: Set<string>;
  /**
   * Lets a program list one download more.
   *
   * @returns the objects that came with it
   */
  more(type: string): Promise<[string, ioBroker.Object][]>;
}

/**
 * Starts one instance with every program of the catalog — the driver behind each is a stand-in that lists nothing yet.
 *
 * @returns the instance
 */
async function oneInstance(): Promise<All> {
  const asked = new Set<string>();
  const lists = new Map<string, DownloadItem[]>(CATALOG.map(({ type }) => [type, []]));
  const one = instance(type => ({
    type,
    needs: [],
    create: (): ProgramDriver => ({
      type,
      capabilities: new Set(["itemSpeed"]),
      extras: [],
      poll: () => {
        asked.add(type);
        return Promise.resolve({
          status: { version: "1", paused: false, downloadBps: 0 },
          items: structuredClone(lists.get(type) ?? []),
          complete: true,
        });
      },
      command: () => Promise.resolve(),
      close: () => Promise.resolve(),
    }),
  }));
  await one.manager.start(
    CATALOG.map(({ type }) => ({ id: `${type}-nas`, type, name: type, host: `${type}.example`, username: "user" })),
  );
  const pollAgain = async (): Promise<void> => {
    await settle();
    one.planned.splice(0).forEach(poll => poll());
    await settle();
  };
  await pollAgain();
  return {
    a: one.a,
    asked,
    more: async type => {
      const before = new Set(one.a.objects.keys());
      lists.get(type)?.push(download(lists.get(type)?.length ?? 0));
      await pollAgain();
      return [...one.a.objects].filter(([id]) => !before.has(id));
    },
  };
}

/**
 * @param came the objects that came with a download
 * @returns the id of its channel — the outermost one, undefined when none came
 */
const channelOf = (came: [string, ioBroker.Object][]): string | undefined =>
  came
    .filter(([, o]) => o.type === "channel")
    .map(([id]) => id)
    .sort((x, y) => x.length - y.length)[0];

describe("D-02 all programs in one instance, every download a channel of single datapoints", () => {
  it("runs every program in the one instance, each one a device", async () => {
    const { a, asked } = await oneInstance();
    expect([...asked].sort()).toEqual(CATALOG.map(p => p.type).sort());
    const devices = [...a.objects].filter(([, o]) => o.type === "device").map(([id]) => id);
    expect(devices).toHaveLength(CATALOG.length);
    expect(devices.filter(id => !id.startsWith("dl-manager.0."))).toEqual([]);
  });

  it("gives every download a channel of its own instead of a JSON list", async () => {
    const all = await oneInstance();
    for (const { type } of CATALOG) {
      // two downloads one after the other: with each one a channel comes
      for (const which of ["first", "second"]) {
        expect(channelOf(await all.more(type)), `${type}, its ${which} download`).toBeDefined();
      }
    }
  });

  it("shows a download in typed single datapoints below its own channel", async () => {
    const all = await oneInstance();
    for (const { type } of CATALOG) {
      const came = await all.more(type);
      const channel = channelOf(came);
      expect(channel, `${type}: the channel of the download`).toBeDefined();
      // nothing beside the channel counts: the datapoints of a download stand below its own one
      const below = came.filter(([own, o]) => o.type === "state" && own.startsWith(`${channel}.`));
      for (const dp of ["status", "progress", "speed"]) {
        const [id, obj] = below.find(([own]) => own.endsWith(`.${dp}`)) ?? [];
        expect(id, `${type}: ${dp} of the download`).toBeDefined();
        // a single value: of the type the datapoint names
        const named = (obj as ioBroker.StateObject).common.type;
        expect(["string", "number", "boolean"], id).toContain(named);
        expect(typeof all.a.states.get(id ?? ""), id).toBe(named);
      }
    }
  });
});
