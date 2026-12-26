// Core decision D-01 (accepted 2026-10-22, its program list dropped 2026-11-19 18:54): one adapter for every download
// program; a new program joins as one more driver behind the same interface, the core stays. krobi 2026-09-28 21:10:
// "of course one adapter that can do all of them, not several — that was always the concept" · 21:13: "it is basically
// about the right structure, so that new downloaders can simply be added later".
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { Command, DriverDeps, ProgramConfig, ProgramDriver, ProgramEntry } from "../lib/core/model";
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

const CFG: ProgramConfig = {
  type: "",
  name: "guard",
  host: "192.0.2.1",
  port: 0,
  https: false,
  path: "",
  username: "user@example.com",
  password: "pw",
  apiKey: "key",
  device: "dev",
  deviceId: "dev1",
};
const DEPS: DriverDeps = {
  setTimeout: () => undefined,
  clearTimeout: () => undefined,
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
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

describe("D-01 one adapter for every download program", () => {
  for (const { type } of CATALOG) {
    it(`reaches ${type} through a driver behind the one driver interface`, () => {
      const driver = findProgram(type)?.create({ ...CFG, type }, DEPS);
      expect(driver?.type).toBe(type);
      for (const method of ["poll", "command", "close"] as const) {
        expect(typeof driver?.[method], method).toBe("function");
      }
    });
  }

  it("takes a new program as one more driver, the core unchanged", async () => {
    // a program no line of the core knows: its registry entry and its driver are all there is of it
    const type = "invented-loader";
    need(!CATALOG.some(p => (p.type as string) === type), "the invented program is a real one");
    const got: Command[] = [];
    const driver: ProgramDriver = {
      type,
      capabilities: new Set(["globalPause"]),
      extras: [],
      poll: () =>
        Promise.resolve({
          status: { version: "1", paused: false, downloadBps: 0 },
          items: [
            {
              key: "k1",
              name: "the new program's download",
              status: "downloading",
              sizeBytes: 100,
              doneBytes: 50,
              speedBps: 0,
              etaSeconds: null,
              error: "",
            },
          ],
          complete: true,
        }),
      command: cmd => {
        got.push(cmd);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    };
    const { a, manager } = instance(t => (t === type ? { type, needs: [], create: () => driver } : undefined));
    await manager.start([{ id: "invented-nas", type, name: "Invented", host: "nas" }]);
    await settle();
    const below = "dl-manager.0.invented-nas";
    expect(a.objects.get(below)?.type).toBe("device");
    // its download stands in the tree
    expect(
      [...a.objects].filter(([id, o]) => id.startsWith(`${below}.`) && o.common?.name === "the new program's download"),
    ).toHaveLength(1);
    // what the user writes there reaches its driver
    for (const [id, o] of [...a.objects]) {
      if (id.startsWith(`${below}.`) && o.type === "state" && o.common.write) {
        await manager.onUserWrite(id.slice("dl-manager.0.".length), true);
      }
    }
    expect(got.length).toBeGreaterThan(0);
  });

  it("keeps the core free of program code — it knows the programs only through the catalog", () => {
    const core = join(process.cwd(), "src", "lib", "core");
    const sources = readdirSync(core).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    need(sources.length > 0, "no source file in the core");
    for (const file of sources) {
      // every way to load a module names it in quotes
      const named = [...readFileSync(join(core, file), "utf8").matchAll(/["'`]((?:\.\.?\/)+programs\/[^"'`]+)["'`]/g)];
      expect(
        named.map(m => m[1]).filter(p => p !== "../programs/catalog"),
        file,
      ).toEqual([]);
    }
  });
});
