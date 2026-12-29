// Core decision D-05 (accepted 2026-10-22, amended 2026-11-19 19:41): what is the same for all downloads is set once for
// the whole instance — never per download or per program, except the switch "Also delete the files when removing" of
// D-04. krobi 2026-09-28 22:03: "removing the finished ones from iobroker I would rather make an adapter option, one
// general option for all and done. otherwise you have the same option 1000 times" · 2026-11-19 19:41, on the answer
// that D-05 forbids a setting per program and so does not fit his switch per program: "Yes, but that is my new decision
// now".
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { forCapabilities, ITEM_DATAPOINTS, PROGRAM_DATAPOINTS } from "../lib/core/datapoints";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type {
  Capability,
  Command,
  DownloadItem,
  DriverDeps,
  ProgramConfig,
  ProgramDriver,
  ProgramEntry,
} from "../lib/core/model";
import { emptyForm, formToRow, OFFERED, programForm, type DialogType, type ProgramForm } from "../lib/dm-forms";
import type { ProgramStore } from "../lib/core/store";
import { CATALOG } from "../lib/programs/catalog";
import { findProgram } from "../lib/programs/registry";
import * as mainModule from "../main";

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

/** The instance's data folder. */
const folder = vi.hoisted(() => ({ at: "" }));
afterAll(() => rmSync(folder.at, { recursive: true, force: true }));
// The adapter base without js-controller is the fleet's FakeAdapter; the dialog's labels stay their text keys.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("../lib/adapter-fake.js");
  return {
    Adapter: class extends FakeAdapter {},
    getAbsoluteInstanceDataDir: () => folder.at,
    I18n: {
      init: () => Promise.resolve(),
      getTranslatedObject: (key: string) => ({ en: key }),
      translate: (key: string) => key,
    },
  };
});

const json = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(process.cwd(), file), "utf8")) as Record<string, unknown>;
const de = json("admin/i18n/de.json");

/** The switch of D-04, as the rule names it. */
const SWITCH = "Beim Entfernen auch die Dateien löschen";

/**
 * @param label a field's label: a text key of the settings page, or a translated text of a dialog
 * @returns its German text
 */
const german = (label: unknown): unknown =>
  de[typeof label === "string" ? label : String((label as { en?: unknown } | undefined)?.en)];

/**
 * @param items the fields of a page
 * @returns every field, also those inside a panel, with its key
 */
function fieldsOf(items: Record<string, Record<string, unknown>>): [string, Record<string, unknown>][] {
  return Object.entries(items).flatMap(([k, f]) => [
    [k, f] as [string, Record<string, unknown>],
    ...(f.items ? fieldsOf(f.items as Record<string, Record<string, unknown>>) : []),
  ]);
}

/** The instance settings page. */
const PAGE = fieldsOf((json("admin/jsonConfig.json").items ?? {}) as Record<string, Record<string, unknown>>);
/** What the instance holds for itself: one value of each setting. */
const NATIVE = (json("io-package.json").native ?? {}) as Record<string, unknown>;
const SETTINGS = Object.keys(NATIVE);
/** The German label of each setting on the settings page. */
const LABELS = new Map(SETTINGS.map(key => [key, german(PAGE.find(([k]) => k === key)?.[1].label)]));
/** The switch of D-04 among the settings. */
const GENERAL = SETTINGS.find(key => LABELS.get(key) === SWITCH);

/**
 * @param type a program of the admin's choice
 * @returns the settings its dialog asks — by key or by the label of the settings page
 */
function askedAt(type: DialogType): string[] {
  const items = (programForm(type, { takenKeys: [] }) as unknown as { items: Record<string, Record<string, unknown>> })
    .items;
  return Object.entries(items).flatMap(([k, f]) => {
    const label = german(f.label);
    const key = SETTINGS.find(s => s === k || (label !== undefined && LABELS.get(s) === label));
    return key ? [key] : [];
  });
}

/**
 * @param type a program of the admin's choice
 * @returns the settings its stored row carries
 */
function storedAt(type: DialogType): string[] {
  const row = formToRow(type, { ...emptyForm(type), name: "x", host: "h" }, "id");
  return Object.keys(row).filter(k => SETTINGS.includes(k));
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
  /** How long each program waits for its next poll. */
  waits: number[];
  /** The next polls, run by hand. */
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
  const waits: number[] = [];
  const planned: (() => void)[] = [];
  const problems: string[] = [];
  const manager = new ProgramManager(
    {
      adapter: a,
      timers: {
        setTimeout: (fn: () => void, ms: number): undefined => {
          waits.push(ms);
          planned.push(fn);
        },
        clearTimeout: () => undefined,
      },
      find,
      problems: { report: (_key, title, action) => void problems.push(`${title} ${action}`), forget: () => undefined },
      moveDevice: () => Promise.resolve(),
    },
    { intervalMs: 10_000, scope: "all", limit: 0, ...opts },
  );
  return { a, manager, waits, planned, problems };
}

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

const item = (key: string, status: DownloadItem["status"], ms: number): DownloadItem => ({
  key,
  name: key,
  status,
  sizeBytes: 100,
  doneBytes: 50,
  speedBps: 0,
  etaSeconds: null,
  addedMs: ms,
  error: "",
});

/** A program that can all that the settings of the instance rule. */
const ABLE: ReadonlySet<Capability> = new Set(["globalPause", "itemRemove", "add"]);
/** The settings of the instance at one end and at the other. */
const ENDS: readonly Partial<ManagerOptions>[] = [
  { intervalMs: 10_000, scope: "all", limit: 0, addResumes: false, deleteFiles: false },
  { intervalMs: 60_000, scope: "unfinished", limit: 1, addResumes: true, deleteFiles: false },
];

/**
 * Runs a program as its dialog stores it, at both ends of the instance's settings.
 *
 * @param type a program of the admin's choice
 * @param change the answer that differs from an untouched dialog
 * @returns all that the settings of the instance rule at it: when it is asked again, which downloads stand in the tree,
 *   and what a removal and a link added during its pause send
 */
async function ruled(type: DialogType, change: Partial<ProgramForm> = {}): Promise<unknown> {
  const row = formToRow(type, { ...emptyForm(type), name: "x", host: "h", ...change }, "dev");
  return Promise.all(
    ENDS.map(async opts => {
      const sent: Command[] = [];
      const { a, manager, waits } = instance(
        own => ({
          type: own,
          needs: [],
          create: (): ProgramDriver => ({
            type: own,
            capabilities: ABLE,
            extras: [],
            poll: () =>
              Promise.resolve({
                status: { version: "1", paused: true, downloadBps: 0 },
                items: [item("old", "paused", 1), item("new", "paused", 2), item("done", "completed", 3)],
                complete: true,
              }),
            command: cmd => {
              sent.push(cmd);
              return Promise.resolve();
            },
            close: () => Promise.resolve(),
          }),
        }),
        opts,
      );
      await manager.start([row]);
      await settle();
      const shown = [...a.objects].filter(([, o]) => o.type === "channel" && o.native?.key !== undefined);
      const wait = waits.at(-1);
      const id = shown.find(([, o]) => o.native.key === "new")?.[0] ?? "";
      await manager.onUserWrite(`${id.replace("dl-manager.0.", "")}.remove`, true);
      await manager.onUserWrite("dev.add", "magnet:?xt=urn:btih:0");
      return [wait, shown.map(([, o]) => String(o.native.key)).sort(), sent];
    }),
  );
}

/**
 * @param type a program of the admin's choice
 * @returns the fields of its dialog that set at this program what a setting of the instance rules for all
 */
async function overruledAt(type: DialogType): Promise<string[]> {
  const form = emptyForm(type);
  const { items } = programForm(type, { takenKeys: [] }) as unknown as { items: Record<string, unknown> };
  const untouched = JSON.stringify(await ruled(type));
  const found: string[] = [];
  // a program that is not asked shows nothing of the settings — whether it is asked concerns this program alone
  for (const key of (Object.keys(items) as (keyof ProgramForm)[]).filter(k => k !== "enabled")) {
    const now = form[key];
    const other = key === "mode" ? "cloud" : key === "login" ? (now === "key" ? "user" : "key") : `1${String(now)}`;
    const change = { [key]: typeof now === "boolean" ? !now : other };
    if (JSON.stringify(await ruled(type, change)) !== untouched) {
      found.push(key);
    }
  }
  return found;
}

const DEPS: DriverDeps = {
  setTimeout: () => undefined,
  clearTimeout: () => undefined,
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
};
/** The driver of every program, asked nothing. */
const DRIVERS: ReadonlyMap<string, ProgramDriver> = new Map(
  CATALOG.map(({ type }): [string, ProgramDriver] => {
    const texts = { path: "", username: "u", password: "p", apiKey: "k", device: "d", deviceId: "i" };
    const cfg: ProgramConfig = { type, name: type, host: "192.0.2.1", port: 0, https: false, ...texts };
    return [type, findProgram(type)!.create(cfg, DEPS)];
  }),
);

/**
 * @param d a driver
 * @param level the program itself, or each of its downloads
 * @returns the datapoints the user can write there, by id, with a value of each one's type
 */
function writable(d: ProgramDriver, level: "program" | "item"): [string, ioBroker.StateValue][] {
  const table =
    level === "item"
      ? forCapabilities(ITEM_DATAPOINTS, d.capabilities)
      : forCapabilities(PROGRAM_DATAPOINTS, d.capabilities);
  const all: readonly { id: string; type: string; write?: boolean }[] = [
    ...table,
    ...d.extras.filter(e => e.level === level),
  ];
  return all.filter(x => x.write).map(x => [x.id, x.type === "boolean" ? true : x.type === "number" ? 1 : "text"]);
}

/** What this guard uses of the running adapter: its tree in memory, its settings, events and timers, its program store. */
interface Adapter {
  objects: Map<string, ioBroker.Object>;
  config: Record<string, unknown>;
  timers: { callback: () => void; ms: number; cleared: boolean; fired: boolean }[];
  programs: ProgramStore;
  emit(event: string, ...args: unknown[]): Promise<void>;
  runTimers(): number;
}
const { DownloadManagerAdapter } = mainModule as unknown as {
  DownloadManagerAdapter: new (options: object, find: (type: string) => ProgramEntry) => Adapter;
};

/**
 * Starts the adapter with every program of the catalog in one instance, each with the same three downloads and paused.
 * The user removes one of them everywhere and adds a link everywhere.
 *
 * @param settings the settings of the instance that are not a new instance's
 * @returns per program all that the settings rule at it: which downloads stand in the tree, what the user's deeds send,
 *   and how long the adapter waits before it asks the program again
 */
async function everywhere(settings: Record<string, unknown>): Promise<Map<string, unknown>> {
  const sent = new Map<string, Command[]>(CATALOG.map(({ type }) => [type, []]));
  const asked: string[] = [];
  const a = new DownloadManagerAdapter({}, type => ({
    type,
    needs: [],
    create: (): ProgramDriver => ({
      type,
      capabilities: ABLE,
      extras: [],
      poll: () => {
        asked.push(type);
        return Promise.resolve({
          status: { version: "1", paused: true, downloadBps: 0 },
          // the names differ from program to program: how far a removal reaches, the rule leaves open
          items: [item("old", "paused", 1), item("new", "paused", 2), item("done", "completed", 3)].map(i => ({
            ...i,
            name: `${i.name} of ${type}`,
          })),
          complete: true,
        });
      },
      command: cmd => {
        sent.get(type)?.push(cmd);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    }),
  }));
  folder.at ||= mkdtempSync(join(tmpdir(), "dl-manager-d05-"));
  a.config = { ...structuredClone(NATIVE), ...settings };
  await a.programs.write(
    CATALOG.map(({ type }) => ({ id: `${type}-nas`, type, name: type, host: `${type}.example`, idScheme: 3 })),
  );
  await a.emit("ready");
  await settle();
  // the first query may come only after the first interval
  a.runTimers();
  await settle();
  const shown = new Map<string, string[]>();
  for (const { type } of CATALOG) {
    const own = [...a.objects].filter(([id, o]) => id.includes(`.${type}-nas.`) && o.native?.key !== undefined);
    shown.set(type, own.map(([, o]) => String(o.native.key)).sort());
    const channel = own.find(([, o]) => o.native.key === "new")?.[0];
    await a.emit("stateChange", `${channel}.remove`, { val: true, ack: false });
    await a.emit("stateChange", `dl-manager.0.${type}-nas.add`, { val: "magnet:?xt=urn:btih:0", ack: false });
  }
  await settle();
  // whose query a timer is shows when it fires
  const waits = new Map<string, number>();
  for (const timer of a.timers.filter(t => !t.cleared && !t.fired)) {
    asked.length = 0;
    timer.fired = true;
    timer.callback();
    await settle();
    for (const type of asked) {
      waits.set(type, timer.ms);
    }
  }
  return new Map(CATALOG.map(({ type }) => [type, [shown.get(type), sent.get(type), waits.get(type)]]));
}

/**
 * @param key a setting of the instance
 * @returns the values from one end to the other: a switch off and on, each choice, a number's bounds and the step
 *   above the lower one (0 may stand for "no limit")
 */
function valuesOf(key: string): unknown[] {
  const field = PAGE.find(([k]) => k === key)?.[1] ?? {};
  if (typeof NATIVE[key] === "boolean") {
    return [false, true];
  }
  if (typeof NATIVE[key] === "number") {
    const min = Number(field.min ?? 0);
    return [min, min + 1, Number(field.max ?? 1000)];
  }
  return ((field.options ?? []) as { value: unknown }[]).map(o => o.value);
}

describe("D-05 what is the same for all downloads is set once for the whole instance", { timeout: 60_000 }, () => {
  it("asks every setting of the settings page there once", () => {
    for (const key of SETTINGS) {
      expect(PAGE.filter(([k]) => k === key).length, key).toBe(1);
    }
  });

  it.each(SETTINGS)("rules with %s every program of the instance alike, or none", async key => {
    for (const value of valuesOf(key)) {
      const [first, ...others] = await everywhere({ [key]: value });
      for (const [type, ruledThere] of others) {
        expect(ruledThere, `${key} ${String(value)} at ${type}, as at ${first[0]}`).toEqual(first[1]);
      }
    }
  });

  it("sets none of the instance's settings per download", () => {
    const labels = [...LABELS.values()];
    for (const d of ITEM_DATAPOINTS) {
      expect(SETTINGS, d.id).not.toContain(d.id);
      expect(labels, d.id).not.toContain(de[d.nameKey]);
    }
  });

  it("sets none of the instance's settings per program — but the switch of D-04", () => {
    for (const p of OFFERED) {
      expect(
        askedAt(p.type).filter(k => k !== GENERAL),
        `${p.type} dialog`,
      ).toEqual([]);
      expect(
        storedAt(p.type).filter(k => k !== GENERAL),
        `${p.type} row`,
      ).toEqual([]);
    }
  });

  it("asks at a program nothing that a setting of the instance rules for all — but the switch of D-04", async () => {
    for (const p of OFFERED) {
      expect(
        (await overruledAt(p.type)).filter(k => k !== GENERAL),
        p.type,
      ).toEqual([]);
    }
  });

  it("keeps at a download or a program only settings that act on this download or this program", async () => {
    const got: { type: string; cmd: Command }[] = [];
    // every program in one instance, each with two loading downloads
    const { a, manager, planned } = instance(type => {
      const real = DRIVERS.get(type);
      return (
        real && {
          type,
          needs: [],
          create: (): ProgramDriver => ({
            type,
            capabilities: real.capabilities,
            extras: real.extras,
            poll: () =>
              Promise.resolve({
                status: { version: "1", paused: false, downloadBps: 0 },
                items: [item("this one", "downloading", 1), item("another one", "downloading", 2)],
                complete: true,
              }),
            command: cmd => {
              got.push({ type, cmd });
              return Promise.resolve();
            },
            close: () => Promise.resolve(),
          }),
        }
      );
    });
    await manager.start(
      CATALOG.map(({ type }) => ({ id: `${type}-nas`, type, name: type, host: `${type}.example`, username: "u" })),
    );
    await settle();
    // no rule says when the first poll comes
    planned.splice(0).forEach(poll => poll());
    await settle();
    let sent = 0;
    for (const [type, driver] of DRIVERS) {
      const device = `${type}-nas`;
      const own = [...a.objects].find(([id, o]) => id.includes(`.${device}.`) && o.native?.key === "this one")?.[0];
      need(own, `${type} shows no download`);
      const channel = own.replace("dl-manager.0.", "");
      for (const [level, base] of [
        ["program", device],
        ["item", channel],
      ] as const) {
        for (const [dp, value] of writable(driver, level)) {
          // a setting keeps its value; a button or an order — remove, add — is none
          const common = a.objects.get(`dl-manager.0.${base}.${dp}`)?.common as ioBroker.StateCommon | undefined;
          if (!common?.read || /^button/.test(common.role)) {
            continue;
          }
          got.length = 0;
          await manager.onUserWrite(`${base}.${dp}`, value);
          await settle();
          sent += got.length;
          expect(
            got.filter(g => g.type !== type || (level === "item" && (g.cmd as { key?: string }).key !== "this one")),
            `${type} ${level} ${dp}`,
          ).toEqual([]);
        }
      }
    }
    need(sent > 0, "no write reached any program");
  });
});
