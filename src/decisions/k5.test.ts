// Core decision K5 (accepted 2026-10-22, krobi: "alle soweit ok"): after a rejected login the adapter asks the program
// no more until the user changes its card — some programs block an IP after several wrong logins, so the adapter does
// not try again every minute; one warning points at the card.
import { describe, expect, it, vi } from "vitest";
import { AuthError } from "../lib/core/errors";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { ProgramEntry } from "../lib/core/model";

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

const ROW = { id: "qbittorrent-nas", type: "qbittorrent", name: "NAS", host: "nas", username: "admin" };

/** One program that takes only the password "right". */
interface World extends Instance {
  /** The password of every query the program got. */
  asked: string[];
  /** Every command the program got. */
  commands: string[];
  /** What the program calls when something changes there. */
  push: (() => void)[];
}

/** @returns an instance whose program has just rejected the login of its card */
async function rejected(): Promise<World> {
  const asked: string[] = [];
  const commands: string[] = [];
  const push: (() => void)[] = [];
  const entry: ProgramEntry = {
    type: "qbittorrent",
    needs: ["host"],
    create: cfg => ({
      type: "qbittorrent",
      capabilities: new Set(["globalPause"]),
      extras: [],
      poll: () => {
        asked.push(cfg.password);
        return cfg.password === "right"
          ? Promise.resolve({ status: { version: "5", paused: false, downloadBps: 0 }, items: [], complete: true })
          : Promise.reject(new AuthError("login rejected"));
      },
      command: cmd => {
        commands.push(cmd.kind);
        return Promise.resolve();
      },
      subscribe: onChange => {
        push.push(onChange);
        return () => undefined;
      },
      close: () => Promise.resolve(),
    }),
  };
  const one = instance(() => entry);
  await one.manager.start([{ ...ROW, password: "wrong" }]);
  await settle();
  need(asked.length > 0, "the program was never asked");
  need(push.length > 0, "the program's push channel is not open");
  return { ...one, asked, commands, push };
}

/**
 * @param of an instance
 * @returns every warning its user got, from the log and from the problem reports
 */
const warnings = (of: Instance): string[] => [...of.a.lines.filter(l => l.startsWith("warn: ")), ...of.problems];

describe("K5 after a rejected login the program is not asked again until its card changes", () => {
  it("asks the program no more, whatever timer runs out and whatever the adapter takes over", async () => {
    const world = await rejected();
    for (let i = 0; i < 3; i++) {
      await pollAgain(world);
    }
    await world.manager.apply([{ ...ROW, password: "wrong" }]);
    await settle();
    expect(world.asked).toEqual(["wrong"]);
  });

  it("asks it no more when the program itself reports a change", async () => {
    const world = await rejected();
    for (const changed of world.push) {
      changed();
    }
    await settle();
    expect(world.asked).toEqual(["wrong"]);
  });

  it("sends it no command of the user either", async () => {
    const world = await rejected();
    await world.manager.onUserWrite(`${ROW.id}.paused`, true);
    await settle();
    expect(world.commands).toEqual([]);
    expect(world.asked).toEqual(["wrong"]);
  });

  it("gives one warning, and it points at the card", async () => {
    const world = await rejected();
    for (let i = 0; i < 3; i++) {
      await pollAgain(world);
    }
    expect(warnings(world)).toHaveLength(1);
    expect(warnings(world)[0]).toContain(ROW.id);
    expect(warnings(world)[0]).toMatch(/\bcard\b/);
  });

  it("asks it again once the user changed its card", async () => {
    const world = await rejected();
    await world.manager.apply([{ ...ROW, password: "right" }]);
    await settle();
    expect(world.asked).toEqual(["wrong", "right"]);
  });
});
