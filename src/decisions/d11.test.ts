// Core decision D-11 (accepted 2026-10-22): the program list is no folder in the object tree but a file of the instance
// — programs.json in its data folder, which every ioBroker backup takes along; password and API key are stored encrypted
// with encrypt(); neither account nor password shows up in the object tree, and so in no object export. krobi 2026-09-30
// 21:19: "why is that actually a folder? dl-manager.0.programs — does it have to be stored in the object tree? can't it
// be stored differently? besides, the password is encrypted" · 21:23 on moving the programs into a file in the data
// folder, with dataFolder for the backup: "yes, absolutely".
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parsePrograms } from "../lib/core/config";
import { ProtocolError } from "../lib/core/errors";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { ProgramEntry } from "../lib/core/model";
import type { ProgramStore } from "../lib/core/store";
import { SECRET_FIELDS, STORE_FILE } from "../lib/core/store";
import { readDataFile, type DataFileCipher } from "../lib/data-file";
import { CATALOG } from "../lib/programs/catalog";
import { findProgram } from "../lib/programs/registry";
import * as mainModule from "../main";
const { DownloadManagerAdapter } = mainModule as unknown as { DownloadManagerAdapter: new () => ioBroker.Adapter };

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

// The adapter base without js-controller is the fleet's FakeAdapter (encrypt and decrypt from the master), with the
// adapter's folder and the instance's data folder the store needs.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("../lib/adapter-fake.js");
  return {
    Adapter: class extends FakeAdapter {
      constructor(options: ConstructorParameters<typeof FakeAdapter>[0]) {
        super({ ...options, dirname: "/opt/iobroker/node_modules/iobroker.dl-manager" });
      }
    },
    getAbsoluteInstanceDataDir: () => "/opt/iobroker/iobroker-data/dl-manager.0",
    I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
  };
});

const pkg = JSON.parse(readFileSync(join(process.cwd(), "io-package.json"), "utf8")) as {
  common: Record<string, unknown>;
  native: Record<string, unknown>;
  instanceObjects: { _id: string }[];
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

/** Every program of the catalog with an account, a password and an API key nothing else is called like. */
const ROWS = CATALOG.map(({ type, login }) => ({
  id: `${type}-nas`,
  type,
  name: `name of ${type}`,
  username: login === "account" ? "owner-7f3a@example.com" : "account-7f3a",
  password: "password-7f3a",
  apiKey: "apikey-7f3a",
  ...(login === "account" ? { device: "Office", deviceId: "bbbb2222" } : { host: `${type}.example` }),
}));
const REFUSED = "this link is refused";

/**
 * Starts one instance with every program — a stand-in behind each, which answers its query with an error that names
 * the whole address, login included.
 *
 * @returns the instance's tree
 */
async function tree(): Promise<Memory> {
  const { a, manager } = instance((type): ProgramEntry => ({
    type,
    needs: [],
    create: cfg => ({
      type,
      capabilities: new Set(["globalPause", "add"]),
      extras: [],
      poll: () =>
        Promise.reject(
          new ProtocolError(
            `${REFUSED}: http://${encodeURIComponent(cfg.username)}:${cfg.password}@${cfg.host || "nas"}/api?apikey=${cfg.apiKey}`,
          ),
        ),
      command: () => Promise.resolve(),
      close: () => Promise.resolve(),
    }),
  }));
  await manager.start(ROWS);
  await settle();
  for (const { id } of ROWS) {
    need(a.objects.get(`dl-manager.0.${id}`)?.type === "device", `${id} has no device`);
  }
  return a;
}

/**
 * @param node anything
 * @returns whether the adapter could run a program from it
 */
const isProgram = (node: unknown): boolean => parsePrograms([node], findProgram).some(row => row.entry !== undefined);

/**
 * @param node an object of the tree, or a part of it
 * @returns every program entry in it
 */
const programsIn = (node: unknown): unknown[] =>
  node && typeof node === "object"
    ? [...(isProgram(node) ? [node] : []), ...Object.values(node).flatMap(programsIn)]
    : [];

describe("D-11 the programs live in a file of the data folder, secrets encrypted, nothing of them in the object tree", () => {
  it("keeps the programs in programs.json in the instance's data folder", () => {
    const adapter = new DownloadManagerAdapter() as unknown as { storeFile: string };
    expect(adapter.storeFile).toBe(join("/opt/iobroker/iobroker-data/dl-manager.0", "programs.json"));
  });

  it("names that folder as the instance's data, which every ioBroker backup takes along", () => {
    expect(pkg.common.dataFolder).toBe("dl-manager.%INSTANCE%");
  });

  it("stores password and API key encrypted with the adapter's encrypt()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dl-manager-d11-"));
    try {
      const adapter = new DownloadManagerAdapter() as unknown as { programs: ProgramStore } & DataFileCipher;
      Object.defineProperty(adapter, "storeFile", { value: join(dir, STORE_FILE) });
      await adapter.programs.write(structuredClone(ROWS));
      const raw = readFileSync(join(dir, STORE_FILE), "utf8");
      need(raw.includes(ROWS[0].id), "the programs are not in the file");
      for (const secret of ["password-7f3a", "apikey-7f3a"]) {
        expect(raw.includes(secret), secret).toBe(false);
      }
      const read = readDataFile(dir, STORE_FILE, { cipher: adapter, fields: SECRET_FIELDS });
      expect((read.value as { rows: Record<string, unknown>[] }).rows[0]).toMatchObject({
        password: "password-7f3a",
        apiKey: "apikey-7f3a",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("puts no program entry into the instance or the object tree", async () => {
    expect(pkg.native).not.toHaveProperty("programs");
    need(
      ROWS.every(row => isProgram(row)),
      "a stored program is not recognized",
    );
    const own = [pkg.native, ...pkg.instanceObjects, ...(await tree()).objects.values()];
    expect(own.flatMap(programsIn)).toEqual([]);
  });

  it("writes neither account nor password of any program into the object tree", async () => {
    const a = await tree();
    const all = [...a.objects].map(([id, v]) => `${id}: ${JSON.stringify(v)}`);
    for (const secret of ["owner-7f3a", "account-7f3a", "password-7f3a"]) {
      expect(
        all.filter(line => line.includes(secret)),
        secret,
      ).toEqual([]);
    }
  });
});
