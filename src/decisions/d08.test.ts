// Core decision D-08 (accepted 2026-10-22): the card shows, it controls nothing — no switch on the card that pauses all
// downloads; pausing goes through the datapoint `paused`, which stays. krobi 2026-09-29 23:04: "on the cards you still
// have a small symbol, and when you click it you can pause all downloads — away with it. in the admin we don't need such
// a control".
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

/** An element of a card's `controls`: the device manager runs its handler, and does nothing with one that has none. */
interface Control {
  id: string;
  handler?: (deviceId: string, controlId: string, newState: unknown, ctx: unknown) => unknown;
}
interface Card {
  id: string;
  controls?: Control[];
  /** A form of the card's own, drawn on the card. */
  customInfo?: unknown;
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
  /** The next polls, none of them run. */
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
  /** @returns the stored program rows */
  stored(): Record<string, unknown>[];
}

/**
 * @param rows the programs that are set up
 * @returns the instance, every program with the capabilities of its real driver
 */
async function world(rows: Record<string, unknown>[] = ROWS): Promise<World> {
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
  await one.manager.start(rows);
  await settle();
  let stored = structuredClone(rows);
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
  // what the device manager writes stands in the store, and the instance gets it as every write of a user
  const write = async (id: string, state: ioBroker.StateValue | ioBroker.SettableState): Promise<void> => {
    const val = state && typeof state === "object" ? (state.val ?? null) : state;
    await one.a.setState(id, { val });
    await one.manager.onUserWrite(id.replace("dl-manager.0.", ""), val);
  };
  const adapter = {
    namespace: "dl-manager.0",
    on: () => undefined,
    log: { error: () => undefined, warn: () => undefined, info: () => undefined, debug: () => undefined },
    setTimeout: () => undefined,
    setState: write,
    setStateAsync: write,
    setStateChanged: write,
    setStateChangedAsync: write,
    setForeignState: write,
    setForeignStateAsync: write,
  };
  const dm = new DlDeviceManagement(adapter as never, host) as unknown as {
    loadDevices(ctx: { addDevice: (card: unknown) => void }): Promise<void>;
  };
  const cards: Card[] = [];
  await dm.loadDevices({ addDevice: card => cards.push(card as Card) });
  return { ...one, cards, got, runs, stored: () => stored };
}

/** What a button or a control gets to talk to the user — every dialog is confirmed as it opened. */
const CONFIRMED = {
  showForm: (_schema: unknown, options?: { data?: object }) => Promise.resolve(options?.data),
  showMessage: () => Promise.resolve(),
  showConfirmation: () => Promise.resolve(true),
  openProgress: () => Promise.resolve({ update: () => Promise.resolve(), close: () => Promise.resolve() }),
};

type Element = Record<string, unknown>;
/** The datapoints every instance has from the start: they stand in the manifest, the programs' own in the store. */
const FIXED = (
  JSON.parse(readFileSync(join(process.cwd(), "io-package.json"), "utf8")) as {
    instanceObjects: { _id: string; common: Element }[];
  }
).instanceObjects;

/**
 * @param node a form
 * @returns every element of it, also those inside another one
 */
const elements = (node: unknown): Element[] =>
  node && typeof node === "object" ? [node as Element, ...Object.values(node).flatMap(elements)] : [];

/**
 * Whether the admin writes something for this element of a form. It writes for these three itself, past the adapter
 * (`@iobroker/json-config` 10.1.28: `ConfigSetState`, `ConfigSendto`, `ConfigState`).
 *
 * @param e an element of a form
 * @param a the store with the datapoints
 * @returns false for one that only shows
 */
function writes(e: Element, a: Memory): boolean {
  if (e.type !== "state") {
    return e.type === "setState" || e.type === "sendTo" || e.type === "sendto";
  }
  // `detectType` and `renderItem` of `ConfigState`: how it is drawn where the form does not say it
  if (e.readOnly === true || e.control === "text" || e.control === "html") {
    return false;
  }
  if (e.control !== undefined || e.controlled === true) {
    return true;
  }
  if (e.controlled === false) {
    return false;
  }
  const id = `${e.foreign ? "" : `${e.system ? "system.adapter." : ""}dl-manager.0.`}${String(e.oid)}`;
  const common =
    (a.objects.get(id)?.common as Element | undefined) ?? FIXED.find(o => `dl-manager.0.${o._id}` === id)?.common;
  // of a datapoint nobody here knows, nobody can say that it only shows
  return !common || common.write === true || (common.type === "boolean" && common.read === false);
}

describe("D-08 the card shows, it controls nothing", { timeout: 60_000 }, () => {
  it.each(ROWS)("neither writes nor sends anything through any control on the card of $type", async row => {
    const { cards } = await world([row]);
    // how many cards there are, the rule leaves open
    expect(cards.length).toBeGreaterThan(0);
    for (const [at, card] of cards.entries()) {
      for (const [n, { id, handler }] of (card.controls ?? []).entries()) {
        // an element without a handler does nothing
        if (!handler) {
          continue;
        }
        // each one on a fresh instance: one of them may switch the program off, and then no other reaches it
        const own = await world([row]);
        const rows = structuredClone(own.stored());
        const values = new Map(own.a.states);
        for (const newState of [true, false, 50, "text"]) {
          const what = `${card.id} ${id} ${JSON.stringify(newState)}`;
          try {
            await own.cards[at].controls?.[n].handler?.(card.id, id, newState, CONFIRMED);
          } catch {
            // a control that refuses a value has written nothing for it
          }
          await settle();
          expect(own.got, `${what}: commands`).toEqual([]);
          expect(own.stored(), `${what}: programs`).toEqual(rows);
          const written = [...own.a.states].filter(([dp, val]) => !values.has(dp) || values.get(dp) !== val);
          expect(written, `${what}: datapoints`).toEqual([]);
        }
      }
    }
  });

  it("shows no element in a form on any card that writes past the adapter", async () => {
    const { a, cards } = await world();
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(
        elements(card.customInfo).filter(e => writes(e, a)),
        card.id,
      ).toEqual([]);
    }
  });

  it("pauses no download through any button of a card", async () => {
    const shown = (await world()).cards;
    expect(shown.length).toBeGreaterThan(0);
    const buttons = Math.max(...shown.map(card => card.actions?.length ?? 0));
    need(buttons > 0, "no card has a button");
    for (let i = 0; i < buttons; i++) {
      // each button on a fresh instance: one of them switches the program off, and then no other reaches it
      const { cards, got } = await world();
      for (const card of cards) {
        const action = card.actions?.[i];
        await action?.handler(card.id, CONFIRMED);
        await settle();
        expect(got, `${card.id} ${action?.id}`).toEqual([]);
      }
    }
  });

  it("pauses the downloads of every program through its datapoint paused", async () => {
    const { a, manager, runs } = await world();
    for (const { id, type } of ROWS) {
      // what a program's pause does at the others, the rule leaves open — each one starts with its downloads loading
      runs.set(type, new Set(["k", "l"]));
      expect(a.objects.get(`dl-manager.0.${id}.paused`)?.type, type).toBe("state");
      await manager.onUserWrite(`${id}.paused`, true);
      await settle();
      // whatever the adapter sends for it: nothing of this program loads any more
      expect([...(runs.get(type) ?? [])], type).toEqual([]);
    }
  });
});
