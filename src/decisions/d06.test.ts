// Core decision D-06 (accepted 2026-10-22): which downloads stand in the object tree is set by a scope (all / without
// finished / only unfinished — failed ones always stay) and a highest number per program (0–1000, 0 = all, default 100);
// above it the best ranked stay — running → failed → paused/waiting → queue → seeding → finished, the newest first within
// a rank; the sums count everything; at 0 or above 200 the settings page and the log warn clearly. krobi 2026-09-29
// 08:45: "that one has crazy many downloads and it would slow everything down … should go into an adapter setting" ·
// 08:48: "ok but that is very coarse, maybe I only want 5 or so" · 08:49: "number field is ok, but a clear warning must
// be there too" · 08:51 on the warning box, its text and the log line: "go".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { FakeAdapter } from "../lib/adapter-fake";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { DownloadItem, ProgramDriver, ProgramEntry, Status } from "../lib/core/model";
import { shownKeys } from "../lib/core/visibility";
import * as mainModule from "../main";

// The adapter base without js-controller is the fleet's FakeAdapter.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("../lib/adapter-fake.js");
  return {
    Adapter: class extends FakeAdapter {},
    I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
  };
});
const { DownloadManagerAdapter } = mainModule as unknown as {
  DownloadManagerAdapter: new (options: object, find: (type: string) => ProgramEntry | undefined) => FakeAdapter;
};

const json = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(process.cwd(), file), "utf8")) as Record<string, unknown>;
const page = json("admin/jsonConfig.json").items as Record<string, Record<string, unknown>>;
const native = json("io-package.json").native as Record<string, unknown>;

/**
 * @param key the download
 * @param status its status
 * @param ms when it was added and, if it is through, finished — the greater, the newer
 * @returns the download
 */
const item = (key: string, status: Status, ms = 0): DownloadItem => ({
  key,
  name: key,
  status,
  sizeBytes: 100,
  doneBytes: 50,
  speedBps: 0,
  etaSeconds: null,
  addedMs: ms,
  finishedMs: status === "completed" || status === "seeding" ? ms : null,
  error: "",
});
const many = (n: number): DownloadItem[] => Array.from({ length: n }, (_, i) => item(`k${i}`, "queued", i));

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

/** @param of an instance whose programs are asked once more */
async function pollAgain(of: Instance): Promise<void> {
  for (const poll of of.planned.splice(0)) {
    poll();
  }
  await settle();
}

/**
 * @param lists what every program lists, by its host
 * @returns the registry with a program that lists it
 */
const listing =
  (lists: Record<string, DownloadItem[]>) =>
  (type: string): ProgramEntry => ({
    type,
    needs: [],
    create: (cfg): ProgramDriver => ({
      type,
      capabilities: new Set(),
      extras: [],
      poll: () =>
        Promise.resolve({
          status: { version: "1", paused: false, downloadBps: 0 },
          items: lists[cfg.host],
          complete: true,
        }),
      command: () => Promise.resolve(),
      close: () => Promise.resolve(),
    }),
  });
const rowsOf = (lists: Record<string, DownloadItem[]>): Record<string, unknown>[] =>
  Object.keys(lists).map(host => ({ id: `qbittorrent-${host}`, type: "qbittorrent", name: host, host }));

/**
 * @param lists what every program lists, by its host
 * @param opts the tree settings
 * @returns the instance after every program was asked
 */
async function asked(lists: Record<string, DownloadItem[]>, opts: Partial<ManagerOptions>): Promise<Instance> {
  const one = instance(listing(lists), opts);
  await one.manager.start(rowsOf(lists));
  await settle();
  return one;
}

/**
 * @param objects the object tree
 * @param device a program's device
 * @returns the keys of its downloads that stand in the tree
 */
const inTree = (objects: ReadonlyMap<string, unknown>, device: string): unknown[] =>
  [...objects]
    .filter(([id]) => id.startsWith(`dl-manager.0.${device}.`))
    .map(([, o]) => o as { type?: string; native?: { key?: unknown } })
    .filter(o => o.type === "channel" && o.native?.key !== undefined)
    .map(o => o.native?.key)
    .sort();

const SCOPES = ["all", "withoutCompleted", "unfinished"] as const;

/**
 * @param lists what every program lists, by its host
 * @param config the instance's settings, the rest as after the installation
 * @returns the downloads of program a in the tree of the started adapter
 */
async function started(lists: Record<string, DownloadItem[]>, config: Record<string, unknown>): Promise<unknown[]> {
  const adapter = new DownloadManagerAdapter({}, listing(lists));
  Object.assign(adapter.config, native, config);
  await (adapter as unknown as { makeManager(): ProgramManager }).makeManager().start(rowsOf(lists));
  await settle();
  return inTree(adapter.objects, "qbittorrent-a");
}

describe(
  "D-06 scope and number per program decide which downloads stand in the tree, with a clear warning",
  { timeout: 60_000 },
  () => {
    it("takes 0 to 1000 downloads per program, 0 for all, 100 by default", async () => {
      expect(page.maxDownloads).toMatchObject({ min: 0, max: 1000, default: 100 });
      expect(native.maxDownloads).toBe(100);
      const lists = { a: many(1001) };
      for (const [limit, count] of [
        [0, 1001],
        [1, 1],
        [1000, 1000],
      ]) {
        expect(await started(lists, { treeScope: "all", maxDownloads: limit }), String(limit)).toHaveLength(count);
      }
    });

    it("offers the scopes all, without finished and only unfinished", async () => {
      expect((page.treeScope.options as { value: string }[]).map(o => o.value).sort()).toEqual([...SCOPES].sort());
      const lists = {
        a: [item("run", "downloading"), item("wait", "queued"), item("seed", "seeding"), item("done", "completed")],
      };
      const shown = async (scope: (typeof SCOPES)[number]): Promise<unknown[]> =>
        inTree((await asked(lists, { scope })).a.objects, "qbittorrent-a");
      expect(await shown("all")).toEqual(["done", "run", "seed", "wait"]);
      // a seeding download is not finished yet — it still works —, and nothing is left to load of it: if it stayed at
      // "only unfinished", that scope would show the same as "without finished", and the rule names three scopes
      expect(await shown("withoutCompleted")).toEqual(["run", "seed", "wait"]);
      expect(await shown("unfinished")).toEqual(["run", "wait"]);
    });

    it("keeps a failed download in every scope", async () => {
      for (const scope of SCOPES) {
        const { a } = await asked({ a: [item("bad", "failed")] }, { scope });
        expect(inTree(a.objects, "qbittorrent-a"), scope).toEqual(["bad"]);
      }
    });

    it("takes the scope and the number from the instance's settings", async () => {
      const waiting = [item("old", "queued", 1), item("new", "queued", 2)];
      const lists = { a: [item("done", "completed", 3), item("seed", "seeding", 4), ...waiting] };
      const shown = (config: Record<string, unknown>): Promise<unknown[]> => started(lists, config);
      expect(await shown({ treeScope: "all", maxDownloads: 0 })).toEqual(["done", "new", "old", "seed"]);
      expect(await shown({ treeScope: "withoutCompleted", maxDownloads: 0 })).toEqual(["new", "old", "seed"]);
      expect(await shown({ treeScope: "unfinished", maxDownloads: 0 })).toEqual(["new", "old"]);
      expect(await shown({ treeScope: "unfinished", maxDownloads: 1 })).toEqual(["new"]);
    });
    /** The ranks, the best first: running, failed, paused and waiting, queue, seeding, finished. */
    const RANKS: readonly (readonly Status[])[] = [
      ["downloading"],
      ["failed"],
      ["paused", "waiting"],
      ["queued"],
      ["seeding"],
      ["completed"],
    ];
    /**
     * @param one a download
     * @param other another one
     * @returns which of the two stays when only one may — in either order the program lists them
     */
    const stays = (one: DownloadItem, other: DownloadItem): string[] =>
      [
        [one, other],
        [other, one],
      ].map(list => [...shownKeys(list, { scope: "all", limit: 1 })].join());

    it("keeps the better ranked above the number: running, failed, paused and waiting, queue, seeding, finished", () => {
      for (const [i, better] of RANKS.entries()) {
        for (const worse of RANKS.slice(i + 1)) {
          for (const b of better) {
            for (const w of worse) {
              // the worse ranked one is the newer
              expect(stays(item("better", b, 1), item("worse", w, 2)), `${b} before ${w}`).toEqual([
                "better",
                "better",
              ]);
            }
          }
        }
      }
    });

    it("keeps the newest first within a rank", () => {
      for (const rank of RANKS) {
        for (const old of rank) {
          for (const fresh of rank) {
            expect(stays(item("old", old, 1), item("new", fresh, 2)), `${fresh} newer than ${old}`).toEqual([
              "new",
              "new",
            ]);
          }
        }
      }
    });

    it("applies the number to each program", async () => {
      const { a } = await asked({ a: many(3), b: many(2) }, { limit: 1 });
      expect(inTree(a.objects, "qbittorrent-a")).toHaveLength(1);
      expect(inTree(a.objects, "qbittorrent-b")).toHaveLength(1);
    });

    it("counts everything in the sums, whatever the scope and the number leave out", async () => {
      const lists = { a: [item("done", "completed"), ...many(3)], b: many(2) };
      for (const opts of [{ scope: "unfinished" }, { limit: 1 }, { scope: "unfinished", limit: 1 }] as const) {
        const { a } = await asked(lists, opts);
        const shown = [...inTree(a.objects, "qbittorrent-a"), ...inTree(a.objects, "qbittorrent-b")];
        expect(shown.length, `${JSON.stringify(opts)} leaves something out`).toBeLessThan(6);
        const sum = (id: string): unknown => a.states.get(`dl-manager.0.${id}`);
        expect(
          [sum("qbittorrent-a.total"), sum("qbittorrent-a.queued"), sum("summary.queued")],
          JSON.stringify(opts),
        ).toEqual([4, 3, 5]);
      }
    });

    it("shows a warning box on the settings page at 0 or above 200", () => {
      const shows = (maxDownloads: number): boolean =>
        Object.values(page).some(
          f =>
            f.boxType === "warning" &&
            !(new Function("data", `return ${String(f.hidden)}`) as (d: unknown) => boolean)({ maxDownloads }),
        );
      expect([0, 1, 100, 200, 201, 1000].map(shows)).toEqual([true, false, false, false, true, true]);
    });

    /**
     * @param lists what every program lists, by its host
     * @param limit the number per program
     * @returns the warnings of a start and two more polls, without those of the same programs at the same number with 200
     *   downloads each — what the log says about the number itself is none of this rule
     */
    const warnings = async (lists: Record<string, DownloadItem[]>, limit: number): Promise<number> => {
      const count = async (of: Record<string, DownloadItem[]>, n: number): Promise<number> => {
        const one = await asked(of, { limit: n });
        await pollAgain(one);
        await pollAgain(one);
        return one.a.lines.filter(l => l.startsWith("warn: ")).length;
      };
      const few = Object.fromEntries(Object.keys(lists).map(host => [host, many(200)]));
      return (await count(lists, limit)) - (await count(few, limit));
    };

    it("warns in the log once per start when a program shows more than 200 downloads in the tree", async () => {
      expect(await warnings({ a: many(201) }, 0)).toBe(1);
      expect(await warnings({ a: many(201) }, 201)).toBe(1);
    });

    it("warns for each such program on its own", async () => {
      expect(await warnings({ a: many(201), b: many(201), c: many(1) }, 0)).toBe(2);
    });

    it("counts for that warning what stands in the tree, not what the program lists", async () => {
      expect(await warnings({ a: many(201) }, 200)).toBe(0);
    });
  },
);
