// Core decision D-09 (accepted 2026-10-22): the "last" values — last finished, when, last failed, when — stand in a
// channel `last` of their own, below every program and below the summary: last.finished, last.finishedTime, last.failed,
// last.failedTime. krobi 2026-09-29 22:46: "maybe put all these lasterror, lastfinish etc. into a subcategory" · 22:49 on
// the tree before/after: "about the tree, it is good like this".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { DownloadItem, ProgramDriver, ProgramEntry, Status } from "../lib/core/model";
import { CATALOG } from "../lib/programs/catalog";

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

/** The four values: last finished, when, last failed, when. */
const LAST = ["finished", "finishedTime", "failed", "failedTime"];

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

const item = (name: string, status: Status): DownloadItem => ({
  key: name,
  name,
  status,
  sizeBytes: 1,
  doneBytes: 1,
  speedBps: 0,
  etaSeconds: null,
  finishedMs: null,
  error: "",
});

/**
 * Runs every program of the catalog: at each of them one download finishes and one fails.
 *
 * @returns the instance's tree afterwards
 */
async function ended(): Promise<Memory> {
  const now: { good: Status; bad: Status } = { good: "downloading", bad: "downloading" };
  const one = instance(type => ({
    type,
    needs: [],
    create: (): ProgramDriver => ({
      type,
      capabilities: new Set(),
      extras: [],
      poll: () =>
        Promise.resolve({
          status: { version: "1", paused: false, downloadBps: 0 },
          items: [item(`good of ${type}`, now.good), item(`bad of ${type}`, now.bad)],
          complete: true,
        }),
      command: () => Promise.resolve(),
      close: () => Promise.resolve(),
    }),
  }));
  await one.manager.start(CATALOG.map(({ type }) => ({ id: `${type}-nas`, type, name: type, host: type })));
  await settle();
  Object.assign(now, { good: "completed", bad: "failed" });
  await pollAgain(one);
  return one.a;
}
const devices = CATALOG.map(({ type }) => `dl-manager.0.${type}-nas`);

describe("D-09 the last values stand in the channel last", () => {
  it("has the channel with the four values below every program", async () => {
    const a = await ended();
    for (const device of devices) {
      expect(a.objects.get(`${device}.last`)?.type, device).toBe("channel");
      for (const id of LAST) {
        expect(a.objects.get(`${device}.last.${id}`)?.type, `${device} ${id}`).toBe("state");
      }
    }
  });

  it("has the channel with the four values below the summary", () => {
    const { instanceObjects } = JSON.parse(readFileSync(join(process.cwd(), "io-package.json"), "utf8")) as {
      instanceObjects: { _id: string; type: string }[];
    };
    const type = (id: string): string | undefined => instanceObjects.find(o => o._id === id)?.type;
    expect(type("summary.last")).toBe("channel");
    for (const id of LAST) {
      expect(type(`summary.last.${id}`), id).toBe("state");
    }
  });

  it("writes the values there, below every program and below the summary", async () => {
    const a = await ended();
    for (const base of [...devices, "dl-manager.0.summary"]) {
      for (const id of LAST) {
        expect(a.states.get(`${base}.last.${id}`) ?? null, `${base} ${id}`).not.toBeNull();
      }
    }
  });

  it("has them nowhere else — no other datapoint names what finished or failed last", async () => {
    const a = await ended();
    const names = CATALOG.flatMap(({ type }) => [`good of ${type}`, `bad of ${type}`]);
    const naming = [...a.states].filter(([, value]) => names.some(n => String(value).includes(n))).map(([id]) => id);
    need(naming.length > 0, "nothing names a download that ended");
    expect(naming.filter(id => id.split(".").at(-2) !== "last")).toEqual([]);
  });
});
