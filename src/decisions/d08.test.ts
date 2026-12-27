// Core decision D-08 (accepted 2026-10-22): the card shows, it controls nothing — no switch on the card that pauses all
// downloads; pausing goes through the datapoint `paused`, which stays. krobi 2026-09-29 23:04: "on the cards you still
// have a small symbol, and when you click it you can pause all downloads — away with it. in the admin we don't need such
// a control".
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { Command, ProgramDriver, ProgramEntry } from "../lib/core/model";
import { DlDeviceManagement, type DmHost } from "../lib/device-management";
import { CATALOG } from "../lib/programs/catalog";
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

interface Card {
  id: string;
  controls?: unknown;
  actions: { id: string; handler: (id: string, ctx: unknown) => Promise<unknown> }[];
}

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

/** A program that is set up as a user has it, for every program of the catalog. */
const ROWS = CATALOG.map(({ type, login }) => ({
  id: `${type}-nas`,
  enabled: true,
  type,
  name: type,
  ...(login === "account"
    ? { username: "me@example.com", password: "pw", device: "Cellar", deviceId: "aaaa1111" }
    : { host: `${type}.example`, username: "u", password: "pw", apiKey: "key" }),
}));

/** The instance with every program running, and its cards. */
interface World extends Instance {
  cards: Card[];
  /** Every command a program got, with the program. */
  got: { type: string; cmd: Command }[];
  /** The downloads that load at each program. */
  runs: Map<string, Set<string>>;
}

/** @returns the instance, every program with the capabilities of its real driver */
async function world(): Promise<World> {
  const got: World["got"] = [];
  const runs: World["runs"] = new Map(ROWS.map(({ type }) => [type, new Set(["k", "l"])]));
  const one = instance(type => {
    const real = findProgram(type);
    return (
      real && {
        ...real,
        create: (cfg, deps): ProgramDriver => ({
          type,
          capabilities: real.create(cfg, deps).capabilities,
          extras: [],
          poll: () =>
            Promise.resolve({
              status: { version: "1", paused: false, downloadBps: 0 },
              items: ["k", "l"].map(key => ({
                key,
                name: `download ${key}`,
                status: runs.get(type)?.has(key) ? "downloading" : "paused",
                sizeBytes: 100,
                doneBytes: 50,
                speedBps: 0,
                etaSeconds: null,
                error: "",
              })),
              complete: true,
            }),
          command: cmd => {
            got.push({ type, cmd });
            if (cmd.kind === "pauseAll") {
              runs.get(type)?.clear();
            } else if (cmd.kind === "pause") {
              runs.get(type)?.delete(cmd.key);
            }
            return Promise.resolve();
          },
          close: () => Promise.resolve(),
        }),
      }
    );
  });
  await one.manager.start(ROWS);
  await settle();
  let stored: Record<string, unknown>[] = structuredClone(ROWS);
  // the cards on the running instance: what a card stores, the manager takes over as the adapter does
  const host: DmHost = {
    readRows: () => Promise.resolve(structuredClone(stored)),
    updateRows: async change => {
      stored = structuredClone(change(structuredClone(stored)) ?? stored);
      await one.manager.apply(stored);
    },
    hasObject: id => Promise.resolve(one.a.knownObject(id) !== undefined),
    readState: id => Promise.resolve(one.a.knownValue(id)),
    test: () => Promise.resolve({ ok: true, version: "1" }),
    listJdDevices: () => Promise.resolve([]),
    icon: () => undefined,
    iobHost: () => "iobhost",
  };
  const adapter = {
    namespace: "dl-manager.0",
    on: () => undefined,
    log: { error: () => undefined, warn: () => undefined, info: () => undefined, debug: () => undefined },
    setTimeout: () => undefined,
    setState: (id: string, state: ioBroker.StateValue | ioBroker.SettableState) =>
      one.manager.onUserWrite(
        id.replace("dl-manager.0.", ""),
        state && typeof state === "object" ? (state.val ?? null) : state,
      ),
  };
  const dm = new DlDeviceManagement(adapter as never, host) as unknown as {
    loadDevices(ctx: { addDevice: (card: unknown) => void }): Promise<void>;
  };
  const cards: Card[] = [];
  await dm.loadDevices({ addDevice: card => cards.push(card as Card) });
  need(cards.length > 0, "no program has a card");
  return { ...one, cards, got, runs };
}

describe("D-08 the card shows, it controls nothing", () => {
  it("shows a card for every program", async () => {
    expect((await world()).cards).toHaveLength(ROWS.length);
  });

  it("draws no control on any card", async () => {
    for (const card of (await world()).cards) {
      expect(card.controls ?? [], card.id).toEqual([]);
    }
  });

  it("pauses no download through any button of a card", async () => {
    const ctx = {
      // every dialog is confirmed as it opened
      showForm: (_schema: unknown, options?: { data?: object }) => Promise.resolve(options?.data),
      showMessage: () => Promise.resolve(),
      showConfirmation: () => Promise.resolve(true),
      openProgress: () => Promise.resolve({ update: () => Promise.resolve(), close: () => Promise.resolve() }),
    };
    const buttons = Math.max(...(await world()).cards.map(card => card.actions.length));
    need(buttons > 0, "no card has a button");
    for (let i = 0; i < buttons; i++) {
      // each button on a fresh instance: one of them switches the program off, and then no other reaches it
      const { cards, got } = await world();
      for (const card of cards) {
        const action = card.actions[i];
        await action?.handler(card.id, ctx);
        await settle();
        expect(got, `${card.id} ${action?.id}`).toEqual([]);
      }
    }
  });

  it("pauses the downloads of every program through its datapoint paused", async () => {
    const { a, manager, runs } = await world();
    const beside = (type: string): unknown => [...runs].filter(([t]) => t !== type).map(([t, keys]) => [t, [...keys]]);
    for (const { id, type } of ROWS) {
      expect(a.objects.get(`dl-manager.0.${id}.paused`)?.type, type).toBe("state");
      const others = beside(type);
      need(runs.get(type)?.size, `nothing loads at ${type}`);
      await manager.onUserWrite(`${id}.paused`, true);
      await settle();
      // whatever the adapter sends for it: nothing of this program loads any more
      expect([...(runs.get(type) ?? [])], type).toEqual([]);
      expect(beside(type), `beside ${type}`).toEqual(others);
    }
  });
});
