import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { FakeAdapter } from "../test/helpers/fake-adapter";

/** One data folder per adapter under test — removed after the run. */
const dataDirs: string[] = [];

// Stub the adapter-core base: the adapter's object and state calls land in an in-memory FakeAdapter, so the tests
// read the result instead of counting mock calls.
vi.mock("@iobroker/adapter-core", () => {
  class Adapter {
    public namespace = "dl-manager.0";
    public adapterDir = "/tmp";
    public dataDir = ((): string => {
      const dir = mkdtempSync(join(tmpdir(), "dlm-main-test-"));
      dataDirs.push(dir);
      return dir;
    })();
    public config: Record<string, unknown> = {};
    public store = new FakeAdapter("dl-manager.0");
    public log = this.store.log;
    public handlers = new Map<string, (...args: unknown[]) => unknown>();
    public sent: unknown[] = [];
    public notifications: string[] = [];
    public instanceObject: Record<string, unknown> | null = { common: {}, native: {} };
    public instanceWrites: unknown[] = [];
    /**
     * Like an EventEmitter, every listener of an event hears it — dm-utils listens to "message" before the adapter.
     *
     * @param event the event
     * @param fn its listener
     */
    public on(event: string, fn: (...args: unknown[]) => unknown): void {
      const before = this.handlers.get(event);
      this.handlers.set(event, before ? (...args: unknown[]) => Promise.all([before(...args), fn(...args)]) : fn);
    }
    public extendObject = (id: string, obj: ioBroker.PartialObject): Promise<void> => this.store.extendObject(id, obj);
    public setForeignObject = (id: string, obj: ioBroker.SettableObject): Promise<void> =>
      this.store.setForeignObject(id, obj);
    public delObjectAsync = (id: string, o?: { recursive?: boolean }): Promise<void> => this.store.delObject(id, o);
    public delForeignObjectAsync = (id: string): Promise<void> => this.store.delObject(id);
    public getObjectAsync = (id: string): Promise<ioBroker.Object | null> => this.store.getObject(id);
    public getObjectListAsync = (p: { startkey: string; endkey: string }): Promise<unknown> =>
      this.store.getObjectList(p);
    public getForeignObjectsAsync = (p: string, t: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>> =>
      this.store.getForeignObjects(p, t);
    public host = "iobhost";
    public getForeignObjectAsync = (id: string): Promise<unknown> =>
      id === "system.adapter.dl-manager.0"
        ? Promise.resolve(structuredClone(this.instanceObject))
        : this.store.getForeignObjectAsync(id);
    public extendForeignObjectAsync = (id: string, obj: ioBroker.PartialObject): Promise<void> => {
      if (!id.startsWith("system.adapter.")) {
        return this.store.extendObject(id, obj);
      }
      this.instanceWrites.push({ id, obj });
      return Promise.resolve();
    };
    public getForeignStatesAsync = (ids: string[]): Promise<Record<string, ioBroker.State | null>> =>
      Promise.resolve(Object.fromEntries(ids.map(id => [id, structuredClone(this.store.states.get(id) ?? null)])));
    public getForeignStateAsync = (id: string): Promise<ioBroker.State | null> =>
      Promise.resolve(structuredClone(this.store.states.get(id) ?? null));
    public getStateAsync = (id: string): Promise<ioBroker.State | null> => this.store.getState(id);
    public setState = (id: string, st: ioBroker.SettableState): Promise<void> => this.store.setState(id, st);
    public setStateChangedAsync = (id: string, st: ioBroker.SettableState): Promise<void> =>
      this.store.setStateChanged(id, st);
    public getStatesAsync = (p: string): Promise<Record<string, ioBroker.State>> => this.store.getStates(p);
    public subscribeStatesAsync = (): Promise<void> => Promise.resolve();
    public setTimeout = (): undefined => undefined;
    public clearTimeout = (): void => undefined;
    public encrypt(value: string): string {
      return `$/aes-192-cbc:${Buffer.from(value).toString("base64")}`;
    }
    public decrypt(value: string): string {
      return Buffer.from(value.replace("$/aes-192-cbc:", ""), "base64").toString();
    }
    public registerNotification = (_scope: string, _cat: string, msg: string): Promise<void> => {
      this.notifications.push(msg);
      this.notified.push({ scope: _scope, category: _cat });
      return Promise.resolve();
    };
    public notified: { scope: string; category: string }[] = [];
    public sendTo = (...args: unknown[]): void => void this.sent.push(args);
    /**
     * A recording instance that deletes what it is asked to — the fleet's removal sends `deleteAll` here.
     *
     * @param args instance, command, message, options
     * @returns the answer of history, sql and influxdb once the data is gone
     */
    public sendToAsync = (...args: unknown[]): Promise<unknown> => {
      this.sent.push(args);
      return Promise.resolve({ success: true });
    };
    public name = "dl-manager";
    public terminated: { reason: string; code: number }[] = [];
    /**
     * The process end of adapter-core, noted instead — `failStart` returns its result.
     *
     * @param reason why
     * @param code the exit code
     * @returns nothing; the real one never returns
     */
    public terminate = (reason: string, code: number): never => {
      this.terminated.push({ reason, code });
      return undefined as never;
    };
    public constructor(_opts: unknown) {}
  }
  return {
    Adapter,
    getAbsoluteInstanceDataDir: (a: { dataDir: string }) => a.dataDir,
    I18n: {
      init: vi.fn(() => Promise.resolve()),
      getTranslatedObject: (k: string) => ({ en: k }),
      translate: (k: string) => k,
    },
  };
});

import { I18n } from "@iobroker/adapter-core";
import { UnreachableError } from "./lib/core/errors";
import type { Capability, ProgramConfig, ProgramEntry, ProgramDriver, ProgramSnapshot } from "./lib/core/model";
import * as mainModule from "./main";

/** The adapter class rides on the factory export (`main.ts` exports no class, so esbuild has nothing to warn about). */
const { DownloadManagerAdapter } = mainModule as unknown as {
  DownloadManagerAdapter: new (
    options?: Record<string, unknown>,
    find?: (type: string) => ProgramEntry | undefined,
  ) => ioBroker.Adapter;
};

interface Harness {
  store: FakeAdapter;
  config: Record<string, unknown>;
  handlers: Map<string, (...args: unknown[]) => unknown>;
  sent: unknown[][];
  instanceObject: Record<string, unknown> | null;
  instanceWrites: unknown[];
  dataDir: string;
  notifications: string[];
  notified: { scope: string; category: string }[];
  terminated: { reason: string; code: number }[];
  getObjectListAsync(p: { startkey: string; endkey: string }): Promise<unknown>;
  getForeignObjectsAsync(p: string, t: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>>;
  getForeignObjectAsync(id: string): Promise<unknown>;
  getStatesAsync(p: string): Promise<Record<string, ioBroker.State>>;
  getForeignStatesAsync(ids: string[]): Promise<Record<string, ioBroker.State | null>>;
  setForeignObject(id: string, obj: ioBroker.SettableObject): Promise<void>;
  extendObject(id: string, obj: ioBroker.PartialObject): Promise<void>;
  getStateAsync(id: string): Promise<ioBroker.State | null>;
}

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
/** The store object of 0.3.0/0.3.1 — the start moves it into the data folder. */
const STORE = "dl-manager.0.programs";
const storeFile = (h: Harness): string => join(h.dataDir, "programs.json");
const hasStoreFile = (h: Harness): boolean => {
  try {
    readFileSync(storeFile(h));
    return true;
  } catch {
    return false;
  }
};
const rowsOf = (h: Harness): Record<string, unknown>[] =>
  hasStoreFile(h) ? (JSON.parse(readFileSync(storeFile(h), "utf8")) as { rows: Record<string, unknown>[] }).rows : [];
const seedRows = (h: Harness, rows: Record<string, unknown>[]): void =>
  writeFileSync(storeFile(h), JSON.stringify({ rows }));
/**
 * @param v a text
 * @returns what the installation secret makes of it — the fleet form of the stub's encrypt
 */
const enc = (v: string): string => `$/aes-192-cbc:${Buffer.from(v).toString("base64")}`;
/**
 * @param v a secret
 * @returns the field as data-file.ts stores it
 */
const sealed = (v: string): { $encrypted: string } => ({ $encrypted: enc(JSON.stringify(v)) });
const noStore = (h: Harness): void => rmSync(storeFile(h), { force: true });

afterAll(() => {
  for (const dir of dataDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});
const SNAP: ProgramSnapshot = { status: { version: "4.6", paused: false, downloadBps: 0 }, items: [], complete: true };

function make(
  pollResult: () => Promise<ProgramSnapshot> = () => Promise.resolve(SNAP),
  caps: Capability[] = ["globalPause"],
): {
  h: Harness;
  polls: () => number;
  closed: () => number;
  configs: ProgramConfig[];
} {
  let polls = 0;
  let closed = 0;
  const configs: ProgramConfig[] = [];
  const entry: ProgramEntry = {
    type: "qbittorrent",
    needs: ["host"],
    create: (cfg: ProgramConfig): ProgramDriver => {
      configs.push(cfg);
      return {
        type: "qbittorrent",
        capabilities: new Set(caps),
        extras: [],
        poll: () => {
          polls++;
          return pollResult();
        },
        command: () => Promise.resolve(),
        close: () => {
          closed++;
          return Promise.resolve();
        },
      };
    },
  };
  const adapter = new DownloadManagerAdapter({}, t => (t === "qbittorrent" ? entry : undefined));
  const h = adapter as unknown as Harness;
  seedRows(h, [{ id: "qbittorrent-nas", enabled: true, type: "qbittorrent", name: "NAS", host: "h1" }]);
  h.config.pollInterval = 10;
  return { h, polls: () => polls, closed: () => closed, configs };
}

/** What the device manager gets of the adapter. */
interface Host {
  readRows(): Promise<Record<string, unknown>[]>;
  updateRows(change: (rows: Record<string, unknown>[]) => Record<string, unknown>[] | undefined): Promise<void>;
  hasObject(relId: string): Promise<boolean>;
  readState(relId: string): Promise<ioBroker.StateValue | undefined>;
  test(row: Record<string, unknown>): Promise<unknown>;
  iobHost(): string;
}
const hostOf = (h: Harness): Host => (h as unknown as { dmHost(): Host }).dmHost();

describe("DownloadManagerAdapter — start", () => {
  const treeItem = (key: string, status: "completed" | "queued"): ProgramSnapshot["items"][number] => ({
    key,
    name: key,
    status,
    sizeBytes: 1,
    doneBytes: 1,
    speedBps: null,
    etaSeconds: null,
    error: "",
  });
  const channelKeys = (h: Harness): unknown[] =>
    [...h.store.objects]
      .filter(([id, o]) => o.type === "channel" && id.includes(".downloads."))
      .map(([, o]) => o.native.key);

  it("drops the old messagebox switch and stops for the restart", async () => {
    const { h, polls } = make();
    h.instanceObject = { common: { messagebox: true, supportedMessages: { deviceManager: true } }, native: {} };
    await h.handlers.get("ready")?.();
    expect(h.instanceWrites).toEqual([{ id: "system.adapter.dl-manager.0", obj: { common: { messagebox: null } } }]);
    expect(polls()).toBe(0);
  });

  it("removes the tree setting the 0.0.1 placeholder declared and stops for the restart", async () => {
    const { h, polls } = make();
    h.instanceObject = { common: {}, native: { removeFinished: false, pollInterval: 10 } };
    await h.handlers.get("ready")?.();
    expect(h.instanceWrites).toEqual([
      { id: "system.adapter.dl-manager.0", obj: { native: { removeFinished: null } } },
    ]);
    expect(polls()).toBe(0);
  });

  it("writes no object on the second start", async () => {
    const first = make();
    await first.h.handlers.get("ready")?.();
    await flush();
    const { h } = make();
    h.store = first.h.store;
    h.store.objectLog.length = 0;
    await h.handlers.get("ready")?.();
    await flush();
    expect(h.store.objectLog).toEqual([]);
  });

  it("makes the device of a new program before anything below it", async () => {
    const { h } = make();
    const made: string[] = [];
    const extend = h.store.extendObject.bind(h.store);
    h.store.extendObject = (id, obj) => (made.push(id), extend(id, obj));
    await h.handlers.get("ready")?.();
    await flush();
    expect(made.find(id => id.includes("qbittorrent-nas"))).toMatch(/qbittorrent-nas$/);
  });

  it("creates the channel again when a removed download comes back", async () => {
    const polls = [[treeItem("k1", "queued")], [], [treeItem("k1", "queued")]];
    const { h } = make(() => Promise.resolve({ ...SNAP, items: polls.shift() ?? [] }));
    await h.handlers.get("ready")?.();
    await flush();
    const runner = (
      h as unknown as { manager: { running: Map<string, { runner: { pollNow(): Promise<void> } }> } }
    ).manager.running.get("qbittorrent-nas")?.runner;
    await runner?.pollNow();
    expect(channelKeys(h)).toEqual([]);
    await runner?.pollNow();
    expect(channelKeys(h)).toEqual(["k1"]);
    expect(h.store.objects.has("dl-manager.0.qbittorrent-nas.downloads.k1.status")).toBe(true);
    expect(h.store.states.get("dl-manager.0.qbittorrent-nas.downloads.k1.status")).toMatchObject({
      val: "queued",
      ack: true,
    });
  });

  it("reads no state from the database on the second start", async () => {
    const first = make();
    await first.h.handlers.get("ready")?.();
    await flush();
    const { h } = make();
    h.store = first.h.store;
    h.store.changedLog.length = 0;
    h.store.writeLog.length = 0;
    await h.handlers.get("ready")?.();
    await flush();
    // every state is compared in memory now, writable ones too (a user write is forgotten on the spot)
    expect(h.store.changedLog).toEqual([]);
    expect(h.store.writeLog.map(w => w.id)).not.toContain("dl-manager.0.qbittorrent-nas.version");
  });

  it("writes the offline stamp after a stop only where it changes", async () => {
    const first = make();
    await first.h.handlers.get("ready")?.();
    await flush();
    await new Promise<void>(resolve => first.h.handlers.get("unload")?.(resolve));
    const { h } = make();
    h.store = first.h.store;
    h.store.writeLog.length = 0;
    await h.handlers.get("ready")?.();
    await flush();
    expect(h.store.writeLog.filter(w => w.id === "info.connection").map(w => w.val)).toEqual([true]);
  });

  it("starts no program on a stop during the start and answers the stop only after the start's last write", async () => {
    const { h, polls } = make();
    const ready = h.handlers.get("ready")?.();
    const writes = (): number => h.store.objectWrites + h.store.stateWrites;
    let written = -1;
    await new Promise<void>(resolve =>
      h.handlers.get("unload")?.(() => {
        written = writes();
        resolve();
      }),
    );
    await ready;
    await flush();
    expect(polls()).toBe(0);
    expect(writes()).toBe(written);
    expect(h.store.writeLog.at(-1)).toMatchObject({ id: "info.connection", val: false });
  });

  it.each([
    ["", false],
    [", also when that write fails", true],
  ])("marks the adapter disconnected before a hanging start is over, and answers after it%s", async (_how, fails) => {
    const { h, polls } = make();
    await h.store.setState("info.connection", { val: true, ack: true });
    let release: () => void = () => undefined;
    const read = h.getStatesAsync;
    h.getStatesAsync = async p => {
      await new Promise<void>(resolve => (release = resolve));
      return read(p);
    };
    const calls = h as unknown as { setState(id: string, st: ioBroker.SettableState): Promise<void> };
    const write = calls.setState;
    let refused = 0;
    calls.setState = (id, st) =>
      fails && id === "info.connection" && refused++ === 0
        ? Promise.reject(new Error("the database is busy"))
        : write(id, st);
    const ready = h.handlers.get("ready")?.();
    for (let n = 0; n < 5; n++) {
      await flush();
    }
    let answered = false;
    const stopped = new Promise<void>(resolve =>
      h.handlers.get("unload")?.(() => {
        answered = true;
        resolve();
      }),
    );
    await flush();
    expect({ connection: h.store.val("info.connection"), answered }).toEqual({ connection: fails, answered: false });
    release();
    await Promise.all([ready, stopped]);
    expect(refused).toBe(fails ? 2 : 0);
    expect(h.store.val("info.connection")).toBe(false);
    expect(polls()).toBe(0);
  });

  it("starts no program on a stop while the programs start", async () => {
    const { h, polls } = make();
    const objects = h.getForeignObjectsAsync;
    let stopped: Promise<void> | undefined;
    h.getForeignObjectsAsync = (p, t) => {
      if ((h as unknown as { manager: unknown }).manager && !stopped) {
        stopped = new Promise<void>(resolve => h.handlers.get("unload")?.(resolve));
      }
      return objects(p, t);
    };
    await h.handlers.get("ready")?.();
    await stopped;
    await flush();
    expect(stopped).toBeDefined();
    expect(polls()).toBe(0);
    expect(h.store.val("qbittorrent-nas.error")).toBe("Unknown");
  });

  it("writes a manifest object only when its name differs", async () => {
    const { h } = make();
    await h.store.extendObject("info.connection", { type: "state", common: { name: "old" } });
    await h.store.extendObject("summary.pauseAll", {
      type: "state",
      common: { name: { en: "summaryPauseAll" }, desc: { en: "descSummaryPauseAll" } },
    });
    h.store.objectLog.length = 0;
    await h.handlers.get("ready")?.();
    expect(h.store.objects.get("dl-manager.0.info.connection")?.common.name).toEqual({ en: "connection" });
    expect(h.store.objectLog).toContain("dl-manager.0.info.connection");
    expect(h.store.objectLog).not.toContain("dl-manager.0.summary.pauseAll");
  });

  it("hands the program the secrets 0.4.x stored encrypted, and the store holds them sealed by data-file.ts", async () => {
    const { h, configs } = make();
    const row = { id: "qbittorrent-nas", type: "qbittorrent", host: "h1" };
    seedRows(h, [{ ...row, password: enc("p"), apiKey: enc("k"), encrypted: true }]);
    await h.handlers.get("ready")?.();
    expect(configs.map(c => [c.password, c.apiKey])).toEqual([["p", "k"]]);
    expect(rowsOf(h)).toEqual([{ ...row, password: sealed("p"), apiKey: sealed("k") }]);
  });

  it("ends the start at a sealed secret that cannot be decrypted with exit code 6 — and keeps the file", async () => {
    const { h, polls } = make();
    const content = JSON.stringify({ rows: [{ id: "qbittorrent-nas", password: { $encrypted: enc("no JSON") } }] });
    writeFileSync(storeFile(h), content);
    await h.handlers.get("ready")?.();
    const why = "programs.json cannot be read — fix or remove it (secret field rows[0].password cannot be decrypted)";
    expect(h.store.logs.filter(l => l.level === "error").map(l => l.msg)).toEqual([`Start failed: ${why}`]);
    expect(h.terminated).toEqual([{ reason: why, code: 6 }]);
    expect(h.notifications).toEqual([]);
    expect(h.store.val("info.connection")).toBe(false);
    expect(readFileSync(storeFile(h), "utf8")).toBe(content);
    expect(polls()).toBe(0);
  });

  it("ends the start at a poll interval that is no number: one error line, a notification, exit code 11", async () => {
    const { h, polls } = make();
    h.config.pollInterval = "often";
    h.store.objectLog.length = 0;
    await h.handlers.get("ready")?.();
    const why = 'The poll interval "often" is no number of seconds — enter 10 to 3600 in the adapter settings';
    expect(h.store.logs.filter(l => l.level === "error").map(l => l.msg)).toEqual([`Settings: ${why}`]);
    expect(h.notified).toEqual([{ scope: "dl-manager", category: "userActionRequired" }]);
    expect(h.notifications).toEqual([why]);
    expect(h.terminated).toEqual([{ reason: why, code: 11 }]);
    // nothing read, moved or started before the check
    expect(h.store.objectLog).toEqual([]);
    expect(polls()).toBe(0);
  });

  it("ends a start the stop interrupted with a debug line only — no error line, no exit code of its own", async () => {
    const { h, polls } = make();
    h.getForeignObjectsAsync = () => {
      h.handlers.get("unload")?.(() => undefined);
      return Promise.reject(new Error("Connection is closed"));
    };
    await h.handlers.get("ready")?.();
    await flush();
    expect(h.store.logs.filter(l => l.level === "error")).toEqual([]);
    expect(h.store.logs.some(l => l.msg === "Start ended by the stop: Connection is closed")).toBe(true);
    expect(h.terminated).toEqual([]);
    expect(polls()).toBe(0);
  });

  it("moves the programs out of the instance settings, secrets sealed, and stops for the one restart", async () => {
    const { h, polls } = make();
    noStore(h);
    const legacy = [{ enabled: true, type: "qbittorrent", key: "nas", name: "NAS", host: "h1", password: "p" }];
    h.config.programs = legacy;
    h.instanceObject = { common: {}, native: { programs: legacy, pollInterval: 10 } };
    await h.handlers.get("ready")?.();
    expect(rowsOf(h)).toEqual([{ ...legacy[0], password: sealed("p"), apiKey: sealed("") }]);
    expect(h.instanceWrites).toEqual([{ id: "system.adapter.dl-manager.0", obj: { native: { programs: null } } }]);
    expect(polls()).toBe(0);
  });

  it("never overwrites the store with an older copy the instance settings still hold", async () => {
    const { h } = make();
    h.config.programs = [{ type: "qbittorrent", key: "old", host: "h9" }];
    await h.handlers.get("ready")?.();
    expect(rowsOf(h).map(r => r.id)).toEqual(["qbittorrent-nas"]);
  });

  it("gives a row from before 0.3.0 its id and moves its device — value, recording, room and the last values", async () => {
    const { h, polls } = make();
    seedRows(h, [{ enabled: true, type: "qbittorrent", key: "nas", name: "NAS", host: "h1" }]);
    const old = "dl-manager.0.qbittorrent-nas";
    await h.store.setForeignObject(old, { type: "device", common: { name: "NAS" }, native: { type: "qbittorrent" } });
    await h.store.setForeignObject(`${old}.lastFinished`, {
      type: "state",
      common: {
        name: "last",
        type: "string",
        role: "text",
        read: true,
        write: false,
        custom: { "history.0": { enabled: true } },
      },
      native: {},
    });
    await h.store.setState(`${old}.lastFinished`, { val: "movie.mkv", ack: true });
    await h.store.setForeignObject("enum.rooms.office", {
      type: "enum",
      common: { name: "Office", members: [old, `${old}.lastFinished`] },
      native: {},
    });
    await h.handlers.get("ready")?.();
    await flush();
    const now = "dl-manager.0.qbittorrent-h1";
    expect(rowsOf(h).map(r => [r.id, r.key])).toEqual([["qbittorrent-h1", undefined]]);
    expect([...h.store.objects.keys()].filter(id => id.startsWith(`${old}`))).toEqual([]);
    expect(h.store.objects.get(now)?.native.idScheme).toBe(3);
    expect(h.store.val("qbittorrent-h1.last.finished")).toBe("movie.mkv");
    // the channel stands before the value moves below it
    const written = [`${now}.last`, `${now}.last.finished`].map(id => h.store.objectLog.indexOf(id));
    expect(written[0]).toBeGreaterThan(-1);
    expect(written[0]).toBeLessThan(written[1]);
    expect(h.store.objects.get(`${now}.last.finished`)?.common.custom).toEqual({
      "history.0": { enabled: true, aliasId: `${old}.lastFinished` },
    });
    expect((h.store.objects.get("enum.rooms.office")?.common as { members: string[] }).members.sort()).toEqual(
      [now, `${now}.last.finished`].sort(),
    );
    expect(polls()).toBe(1);
  });

  it.each([
    ["keeps a recorded datapoint", { deleteRecordedStates: false, deleteRecordedHistory: false }],
    ["deletes the recorded data too", { deleteRecordedStates: true, deleteRecordedHistory: true }],
  ])("moves a recorded datapoint whole while the deletion option %s — a move is no removal", async (_, options) => {
    const { h } = make();
    Object.assign(h.config, options);
    // a recording instance that runs — without it a removal would ask nobody, and this test would prove nothing
    await h.store.setForeignObject("system.adapter.history.0", {
      type: "instance",
      common: { getHistory: true },
      native: {},
    } as unknown as ioBroker.SettableObject);
    h.store.states.set("system.adapter.history.0.alive", { val: true, ack: true, ts: 1, lc: 1, from: "x" });
    seedRows(h, [{ enabled: true, type: "qbittorrent", key: "nas", name: "NAS", host: "h1" }]);
    const old = "dl-manager.0.qbittorrent-nas";
    await h.store.setForeignObject(old, { type: "device", common: { name: "NAS" }, native: { type: "qbittorrent" } });
    await h.store.setForeignObject(`${old}.lastFinished`, {
      type: "state",
      common: {
        name: "last",
        type: "string",
        role: "text",
        read: true,
        write: false,
        custom: { "history.0": { enabled: true } },
      },
      native: {},
    });
    await h.store.setState(`${old}.lastFinished`, { val: "movie.mkv", ack: true });
    await h.handlers.get("ready")?.();
    await flush();
    expect([...h.store.objects.keys()].filter(id => id.startsWith(old))).toEqual([]);
    expect(h.sent.filter(args => args[1] === "deleteAll")).toEqual([]);
    expect(h.store.objects.get("dl-manager.0.qbittorrent-h1.last.finished")?.common.custom).toEqual({
      "history.0": { enabled: true, aliasId: `${old}.lastFinished` },
    });
  });

  const text = (
    common: Record<string, unknown> = {},
    native: Record<string, unknown> = {},
  ): ioBroker.SettableObject => ({
    type: "state",
    common: { name: "x", type: "string", role: "text", read: true, write: false, ...common },
    native,
  });

  it("completes a move the last stop interrupted — from the old objects, before it reads its tree", async () => {
    const { h, polls } = make();
    const old = "dl-manager.0.qbittorrent-nas";
    const now = "dl-manager.0.qbittorrent-h1";
    seedRows(h, [{ id: "qbittorrent-h1", enabled: true, type: "qbittorrent", name: "NAS", host: "h1" }]);
    await h.store.setForeignObject(old, {
      type: "device",
      common: { name: "NAS" },
      native: { type: "qbittorrent", movingTo: now },
    });
    const memory = { emulatedPause: { paused: true, keys: ["k1"] } };
    await h.store.setForeignObject(`${old}.paused`, text({}, memory));
    await h.store.setForeignObject(`${old}.last`, { type: "channel", common: { name: "l" }, native: {} });
    await h.store.setForeignObject(`${old}.last.finished`, text({ custom: { "history.0": { enabled: true } } }));
    h.store.states.set(`${old}.last.finished`, { val: "movie.mkv", ack: true, ts: 222, lc: 200, q: 1, from: "x" });
    // the copy had begun: the new device stands, one datapoint of it still without its value
    await h.store.setForeignObject(now, { type: "device", common: { name: "NAS" }, native: { type: "qbittorrent" } });
    await h.store.setForeignObject(`${now}.last.finished`, text());
    await h.handlers.get("ready")?.();
    await flush();
    expect([...h.store.objects.keys()].filter(id => id === old || id.startsWith(`${old}.`))).toEqual([]);
    expect(h.store.objects.get(now)?.native).not.toHaveProperty("movingTo");
    expect(h.store.objects.get(`${now}.paused`)?.native).toMatchObject(memory);
    expect(h.store.states.get(`${now}.last.finished`)).toMatchObject({ val: "movie.mkv", ts: 222, lc: 200, q: 1 });
    expect(h.store.objects.get(`${now}.last.finished`)?.common.custom).toEqual({
      "history.0": { enabled: true, aliasId: `${old}.last.finished` },
    });
    expect(h.store.logs.filter(l => l.level !== "debug" && l.msg.includes(old))).toEqual([
      { level: "info", msg: `Moved ${old} → ${now}` },
    ]);
    expect(polls()).toBe(1);
  });

  it("moves the last values of the summary onto the manifest's datapoints, value and alias with them, named as today", async () => {
    const { h } = make();
    const from = "dl-manager.0.summary.lastFinished";
    const to = "dl-manager.0.summary.last.finished";
    await h.store.setForeignObject(from, text({ name: "Last finished (old)" }));
    h.store.states.set(from, { val: "movie.mkv", ack: true, ts: 50, lc: 40, q: 0, from: "x" });
    // js-controller creates the manifest object with its default before the start
    await h.store.setForeignObject(to, text({ name: "manifest" }));
    h.store.states.set(to, { val: "", ack: true, ts: 60, lc: 60, q: 0x20, from: "x" });
    await h.store.setForeignObject("alias.0.last", text({ alias: { id: from } }));
    await h.handlers.get("ready")?.();
    await flush();
    expect(h.store.objects.has(from)).toBe(false);
    expect(h.store.states.get(to)).toMatchObject({ val: "movie.mkv", ack: true, ts: 50, lc: 40 });
    expect(h.store.objects.get(to)?.common.name).toEqual({ en: "lastFinished" });
    expect((h.store.objects.get("alias.0.last")?.common as { alias: unknown }).alias).toEqual({ id: to });
    expect(h.store.logs.filter(l => l.msg.includes("lastFinished"))).toEqual([
      { level: "info", msg: `Moved ${from} → ${to}` },
    ]);
  });

  it("knows a device it moved while running under its new id only — object and value", async () => {
    const { h } = make();
    const last = "dl-manager.0.qbittorrent-nas.last.finished";
    h.store.states.set(last, { val: "movie.mkv", ack: true, ts: 50, lc: 40, q: 0, from: "x" });
    await h.handlers.get("ready")?.();
    await flush();
    const inner = h as unknown as {
      known: { get(id: string): unknown };
      knownStates: { get(id: string): unknown };
    };
    expect(inner.knownStates.get("qbittorrent-nas.last.finished")).toBe("movie.mkv");
    await hostOf(h).updateRows(rows => rows.map(r => ({ ...r, idPending: true })));
    expect([inner.known.get("qbittorrent-nas"), inner.knownStates.get("qbittorrent-nas.last.finished")]).toEqual([
      undefined,
      undefined,
    ]);
    expect(inner.known.get("qbittorrent-h1.last.finished")).toBeDefined();
    // no poll writes this one: it is known because the move's result was read
    expect(inner.knownStates.get("qbittorrent-h1.last.finished")).toBe("movie.mkv");
    expect(h.store.logs.filter(l => l.level === "info" && l.msg.includes("Moved"))).toEqual([
      { level: "info", msg: "Moved dl-manager.0.qbittorrent-nas → dl-manager.0.qbittorrent-h1" },
    ]);
  });

  it("reads the values a move carries with one call, not one by one", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    await flush();
    const single: string[] = [];
    const bulk: string[] = [];
    const { getStateAsync: one, getStatesAsync: all, getForeignStatesAsync: list } = h;
    h.getStateAsync = id => (single.push(id), one(id));
    h.getStatesAsync = pattern => (bulk.push(pattern), all(pattern));
    h.getForeignStatesAsync = ids => (bulk.push(`${ids.length > 1} list`), list(ids));
    const inner = h as unknown as { move(from: string, to: string): Promise<boolean> };
    await inner.move("qbittorrent-nas", "qbittorrent-h1");
    expect(h.store.states.get("dl-manager.0.qbittorrent-h1.version")).toMatchObject({ val: "4.6" });
    expect({ single, bulk }).toEqual({ single: [], bulk: ["true list"] });
  });

  /**
   * A program's device from before 0.3.0 with a value the user records.
   *
   * @param h the adapter
   * @param id the device's full id
   * @param native what its object carries besides the program type
   * @returns when it stands
   */
  const seedOldDevice = async (h: Harness, id: string, native: Record<string, unknown> = {}): Promise<void> => {
    await h.store.setForeignObject(id, {
      type: "device",
      common: { name: "NAS" },
      native: { type: "qbittorrent", ...native },
    });
    await h.store.setForeignObject(`${id}.last`, { type: "channel", common: { name: "l" }, native: {} });
    await h.store.setForeignObject(`${id}.last.finished`, text({ custom: { "history.0": { enabled: true } } }));
    h.store.states.set(`${id}.last.finished`, { val: "movie.mkv", ack: true, ts: 222, lc: 200, q: 0, from: "x" });
  };
  /**
   * The next start of the same installation: its database and its data folder, a new process.
   *
   * @param h the adapter that ran before
   * @returns the new one
   */
  const restart = (h: Harness): ReturnType<typeof make> => {
    const again = make();
    for (const [id, obj] of h.store.objects) {
      again.h.store.objects.set(id, structuredClone(obj));
    }
    for (const [id, st] of h.store.states) {
      again.h.store.states.set(id, structuredClone(st));
    }
    writeFileSync(storeFile(again.h), readFileSync(storeFile(h), "utf8"));
    return again;
  };
  const oldId = "dl-manager.0.qbittorrent-nas";
  const newId = "dl-manager.0.qbittorrent-h1";
  const below = (h: Harness, id: string): string[] =>
    [...h.store.objects.keys()].filter(k => k === id || k.startsWith(`${id}.`));
  /**
   * A database that refuses the new device's value.
   *
   * @param h the adapter
   * @returns what lets it write again
   */
  const refuse = (h: Harness): (() => void) => {
    const write = h.setForeignObject;
    h.setForeignObject = (id, obj) =>
      id === `${newId}.last.finished` ? Promise.reject(new Error("write failed")) : write(id, obj);
    return () => (h.setForeignObject = write);
  };

  it("keeps the device and its row on the old id while something else stands at the new one — over two starts", async () => {
    const first = make();
    seedRows(first.h, [{ enabled: true, type: "qbittorrent", key: "nas", name: "NAS", host: "h1" }]);
    await seedOldDevice(first.h, oldId);
    // no device of the adapter: nothing it may touch
    await first.h.store.setForeignObject(newId, { type: "folder", common: { name: "mine" }, native: {} });
    await first.h.handlers.get("ready")?.();
    await flush();
    const second = restart(first.h);
    await second.h.handlers.get("ready")?.();
    await flush();
    for (const { h, polls } of [first, second]) {
      expect(rowsOf(h).map(r => [r.id, r.idPending, r.idNext])).toEqual([["qbittorrent-nas", true, "qbittorrent-h1"]]);
      expect(h.store.states.get(`${oldId}.last.finished`)).toMatchObject({ val: "movie.mkv", ts: 222 });
      expect(h.store.objects.get(`${oldId}.last.finished`)?.common.custom).toEqual({ "history.0": { enabled: true } });
      expect(below(h, newId)).toEqual([newId]);
      // the program runs on under the old id
      expect([polls(), h.store.val("qbittorrent-nas.online")]).toEqual([1, true]);
    }
  });

  it("moves the device on the next start once a leftover device no row keeps is gone from the new id", async () => {
    const first = make();
    seedRows(first.h, [{ enabled: true, type: "qbittorrent", key: "nas", name: "NAS", host: "h1" }]);
    await seedOldDevice(first.h, oldId);
    await first.h.store.setForeignObject(newId, {
      type: "device",
      common: { name: "left over" },
      native: { type: "qbittorrent" },
    });
    await first.h.handlers.get("ready")?.();
    await flush();
    expect(below(first.h, newId)).toEqual([]);
    expect(first.h.store.states.get(`${oldId}.last.finished`)).toMatchObject({ val: "movie.mkv" });
    const { h } = restart(first.h);
    await h.handlers.get("ready")?.();
    await flush();
    expect(below(h, oldId)).toEqual([]);
    expect(rowsOf(h)[0]).toMatchObject({ id: "qbittorrent-h1" });
    expect(Object.keys(rowsOf(h)[0]).filter(k => k.startsWith("id"))).toEqual(["id"]);
    expect(h.store.states.get(`${newId}.last.finished`)).toMatchObject({ val: "movie.mkv", ts: 222 });
  });

  it.each([
    ["whose row 0.5.0 stored with the new id already", { id: "qbittorrent-h1" }],
    ["whose row still has the old id", { id: "qbittorrent-nas", idPending: true }],
  ])("deletes nothing of a move that fails again at the start, %s, and completes it on the next", async (_, ids) => {
    const first = make();
    seedRows(first.h, [{ ...ids, enabled: true, type: "qbittorrent", name: "NAS", host: "h1" }]);
    await seedOldDevice(first.h, oldId, { movingTo: newId });
    await first.h.store.setForeignObject(newId, {
      type: "device",
      common: { name: "NAS" },
      native: { type: "qbittorrent" },
    });
    refuse(first.h);
    await first.h.handlers.get("ready")?.();
    await flush();
    expect(first.h.terminated).toEqual([]);
    expect(first.h.store.states.get(`${oldId}.last.finished`)).toMatchObject({ val: "movie.mkv", ts: 222 });
    expect(first.h.store.objects.get(oldId)?.native.movingTo).toBe(newId);
    // both trees stay as they are; the program goes on under the old id, nothing is made below the new one
    expect(below(first.h, newId)).toEqual([newId, `${newId}.last`]);
    expect([first.polls(), first.h.store.val("qbittorrent-nas.online")]).toEqual([1, true]);
    expect(rowsOf(first.h).map(r => [r.id, r.idNext])).toEqual([["qbittorrent-nas", "qbittorrent-h1"]]);
    // one try per start, and a card change makes none either
    await hostOf(first.h).updateRows(rows => rows.map(r => ({ ...r, name: "NAS 2" })));
    expect(first.h.store.logs.filter(l => l.level === "warn").map(l => l.msg)).toEqual([
      `The move of ${oldId} to ${newId} could not be completed: write failed`,
    ]);

    const { h, polls } = restart(first.h);
    await h.handlers.get("ready")?.();
    await flush();
    expect(below(h, oldId)).toEqual([]);
    expect(rowsOf(h).map(r => [r.id, r.idPending, r.idNext])).toEqual([["qbittorrent-h1", undefined, undefined]]);
    expect(h.store.states.get(`${newId}.last.finished`)).toMatchObject({ val: "movie.mkv", ts: 222 });
    expect([polls(), h.store.val("qbittorrent-h1.online")]).toEqual([1, true]);
  });

  it("goes on under the old id when a move of this start fails, and brings the device to its id on the next — also after its address changed", async () => {
    const first = make();
    seedRows(first.h, [{ enabled: true, type: "qbittorrent", key: "nas", name: "NAS", host: "h1" }]);
    await seedOldDevice(first.h, oldId);
    refuse(first.h);
    await first.h.handlers.get("ready")?.();
    await flush();
    expect(first.h.terminated).toEqual([]);
    expect(first.h.store.logs.filter(l => l.level === "warn").map(l => l.msg)).toEqual([
      `The move of ${oldId} to ${newId} failed, the next start completes it: write failed`,
    ]);
    expect(below(first.h, newId)).toEqual([newId, `${newId}.last`]);
    expect(first.h.store.val("qbittorrent-nas.online")).toBe(true);
    // the card changes while the move waits: the id stays the one the device is on its way to
    await hostOf(first.h).updateRows(rows => rows.map(r => ({ ...r, host: "h2" })));
    expect(rowsOf(first.h)).toMatchObject([{ id: "qbittorrent-nas", host: "h2", idNext: "qbittorrent-h1" }]);
    const { h } = restart(first.h);
    await h.handlers.get("ready")?.();
    await flush();
    expect(rowsOf(h).map(r => [r.id, r.host])).toEqual([["qbittorrent-h1", "h2"]]);
    expect(below(h, oldId)).toEqual([]);
    expect(h.store.states.get(`${newId}.last.finished`)).toMatchObject({ val: "movie.mkv", ts: 222 });
  });

  it("moves a device with the mark of its new id — nothing writes the device once more after the move", async () => {
    const first = make();
    await first.h.handlers.get("ready")?.();
    await flush();
    // a row that waited for its id: its device stands as today, without the mark
    delete first.h.store.objects.get(oldId)!.native.idScheme;
    const { h } = restart(first.h);
    seedRows(h, [{ ...rowsOf(h)[0], idPending: true }]);
    const extended: string[] = [];
    const extend = h.extendObject;
    h.extendObject = (id, obj) => {
      extended.push(id);
      return extend(id, obj);
    };
    await h.handlers.get("ready")?.();
    await flush();
    expect(h.store.objects.get(newId)?.native.idScheme).toBe(3);
    expect(below(h, oldId)).toEqual([]);
    expect(extended).toEqual([]);
  });

  it("stores the new id of a program that moves while it runs only once its device is there", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    await flush();
    const during: unknown[] = [];
    const write = h.setForeignObject;
    h.setForeignObject = (id, obj) => {
      during.push(rowsOf(h).map(r => [r.id, r.deviceId, r.idNext])[0]);
      return write(id, obj);
    };
    const pending = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
      rows.map(r => ({ ...r, idPending: true, deviceId: "abc" }));
    await hostOf(h).updateRows(pending);
    // a stop in the middle: the row still leads to the old device, and knows where that goes
    expect(during[0]).toEqual(["qbittorrent-nas", "abc", "qbittorrent-h1"]);
    expect(rowsOf(h).map(r => [r.id, r.deviceId, r.idNext])).toEqual([["qbittorrent-h1", "abc", undefined]]);
    expect(below(h, oldId)).toEqual([]);
  });

  it("keeps the running program on its old id when its move finds the new one taken", async () => {
    const { h, polls } = make();
    await h.handlers.get("ready")?.();
    await flush();
    await h.store.setForeignObject(newId, { type: "folder", common: { name: "mine" }, native: {} });
    await hostOf(h).updateRows(rows => rows.map(r => ({ ...r, idPending: true })));
    await flush();
    expect(rowsOf(h).map(r => [r.id, r.idNext])).toEqual([["qbittorrent-nas", "qbittorrent-h1"]]);
    expect(below(h, newId)).toEqual([newId]);
    expect([polls(), h.store.val("qbittorrent-nas.online")]).toEqual([2, true]);
  });

  it.each([
    ["a program", oldId],
    ["the summary", "dl-manager.0.summary"],
  ])("keeps a last value of %s whose move fails twice, and completes it on the start after", async (_whose, base) => {
    const first = make();
    const from = `${base}.lastFinished`;
    const to = `${base}.last.finished`;
    await first.h.store.setForeignObject(oldId, {
      type: "device",
      common: { name: "NAS" },
      native: { type: "qbittorrent" },
    });
    await first.h.store.setForeignObject(from, text());
    first.h.store.states.set(from, { val: "movie.mkv", ack: true, ts: 222, lc: 200, q: 0, from: "x" });
    // refuses the move's writes only: the program goes on writing its own datapoints
    const refuseMoved = (h: Harness): void => {
      const write = h.setForeignObject;
      h.setForeignObject = (id, obj) =>
        id === to && JSON.stringify(obj).includes("movedCarry")
          ? Promise.reject(new Error("write failed"))
          : write(id, obj);
    };
    const warned = (h: Harness): string[] => h.store.logs.filter(l => l.level === "warn").map(l => l.msg);
    refuseMoved(first.h);
    await first.h.handlers.get("ready")?.();
    await flush();
    expect(first.h.terminated).toEqual([]);
    expect(first.h.store.states.get(from)).toMatchObject({ val: "movie.mkv" });
    expect(warned(first.h)).toEqual([`The move of ${from} to ${to} failed, the next start completes it: write failed`]);
    const second = restart(first.h);
    refuseMoved(second.h);
    await second.h.handlers.get("ready")?.();
    await flush();
    expect(second.h.store.states.get(from)).toMatchObject({ val: "movie.mkv" });
    // one try per start
    expect(warned(second.h)).toEqual([`The move of ${from} to ${to} could not be completed: write failed`]);
    const { h } = restart(second.h);
    await h.handlers.get("ready")?.();
    await flush();
    expect(h.store.objects.has(from)).toBe(false);
    expect(h.store.states.get(to)).toMatchObject({ val: "movie.mkv", ts: 222 });
  });

  it.each([
    ["its values cannot be read", "getForeignStatesAsync", `${oldId}.lastFinished`],
    ["the rooms cannot be read", "getForeignObjectsAsync", "enum.*"],
    ["the aliases cannot be read", "getForeignObjectsAsync", "alias.*"],
    ["an old datapoint cannot be deleted", "delObjectAsync", `${oldId}.lastFinished`],
  ])("moves no last value of a device whose own move failed — %s", async (_why, method, refused) => {
    const first = make();
    seedRows(first.h, [{ enabled: true, type: "qbittorrent", key: "nas", name: "NAS", host: "h1" }]);
    const from = `${oldId}.lastFinished`;
    await first.h.store.setForeignObject(oldId, {
      type: "device",
      common: { name: "NAS" },
      native: { type: "qbittorrent" },
    });
    await first.h.store.setForeignObject(from, text({ custom: { "history.0": { enabled: true } } }));
    first.h.store.states.set(from, { val: "movie.mkv", ack: true, ts: 222, lc: 200, q: 0, from: "x" });
    await first.h.store.setForeignObject("enum.rooms.office", {
      type: "enum",
      common: { name: "Office", members: [oldId, from] },
      native: {},
    });
    // the first access of the device's move fails, everything after it works
    const calls = first.h as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = calls[method];
    let failed = 0;
    calls[method] = (...args) =>
      failed === 0 && String(args[0]) === refused
        ? (failed++, Promise.reject(new Error("the database is busy")))
        : real(...args);
    await first.h.handlers.get("ready")?.();
    await flush();
    expect(failed).toBe(1);
    // the device waits as a whole: its last value stays where the next start takes it along
    expect(first.h.store.states.get(from) ?? first.h.store.states.get(`${newId}.lastFinished`)).toMatchObject({
      val: "movie.mkv",
    });
    expect(first.h.store.states.get(`${oldId}.last.finished`)?.val ?? null).toBeNull();
    const { h } = restart(first.h);
    await h.handlers.get("ready")?.();
    await flush();
    const at = `${newId}.last.finished`;
    expect(rowsOf(h).map(r => r.id)).toEqual(["qbittorrent-h1"]);
    expect(below(h, oldId)).toEqual([]);
    expect(h.store.states.get(at)).toMatchObject({ val: "movie.mkv", ts: 222 });
    expect(h.store.objects.get(at)?.common.custom).toEqual({ "history.0": { enabled: true, aliasId: from } });
    expect((h.store.objects.get("enum.rooms.office")?.common as { members: string[] }).members.sort()).toEqual(
      [newId, at].sort(),
    );
    expect(h.sent.filter(args => args[1] === "deleteAll")).toEqual([]);
  });

  it("starts without touching its instance object when nothing is left over", async () => {
    const { h, polls } = make();
    h.instanceObject = { common: { supportedMessages: { deviceManager: true } }, native: {} };
    await h.handlers.get("ready")?.();
    expect(h.instanceWrites).toEqual([]);
    expect(h.store.logs.filter(l => l.msg.includes('"last" value'))).toEqual([]);
    expect(polls()).toBe(1);
  });

  it("keeps finished downloads with the default tree settings", async () => {
    const done = {
      key: "k1",
      name: "done",
      status: "completed" as const,
      sizeBytes: 1,
      doneBytes: 1,
      speedBps: null,
      etaSeconds: null,
      error: "",
    };
    const { h } = make(() => Promise.resolve({ ...SNAP, items: [done] }));
    await h.handlers.get("ready")?.();
    await flush();
    expect(h.store.objects.has("dl-manager.0.qbittorrent-nas.downloads.k1")).toBe(true);
  });

  it("reads which downloads the tree shows from the settings", async () => {
    const { h } = make(() =>
      Promise.resolve({ ...SNAP, items: [treeItem("c1", "completed"), treeItem("q1", "queued")] }),
    );
    h.config.treeScope = "unfinished";
    h.config.maxDownloads = 0;
    await h.handlers.get("ready")?.();
    await flush();
    expect(channelKeys(h)).toEqual(["q1"]);
  });

  it("reads how many downloads the tree shows from the settings", async () => {
    const { h } = make(() => Promise.resolve({ ...SNAP, items: [treeItem("q1", "queued"), treeItem("q2", "queued")] }));
    h.config.maxDownloads = "1";
    await h.handlers.get("ready")?.();
    await flush();
    expect(channelKeys(h)).toEqual(["q1"]);
  });

  it("refreshes the manifest names, stamps offline and starts the configured program", async () => {
    const { h, polls } = make();
    await h.store.setState("info.connection", { val: true, ack: true });
    await h.handlers.get("ready")?.();
    expect(h.store.objects.get("dl-manager.0.summary.pauseAll")?.common.name).toEqual({
      en: "summaryPauseAll",
    });
    expect(polls()).toBe(1);
    await flush();
    expect(h.store.val("qbittorrent-nas.online")).toBe(true);
    expect(h.store.val("info.connection")).toBe(true);
    // nothing from before 0.3.0 here: no move of the last values
    expect(h.store.logs.filter(l => l.msg.includes("moved into"))).toEqual([]);
  });

  it("brings the names of the last channel and its values to every installation", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    const name = (id: string): unknown => h.store.objects.get(`dl-manager.0.summary.${id}`)?.common.name;
    expect([
      name("last"),
      name("last.finished"),
      name("last.finishedTime"),
      name("last.failed"),
      name("last.failedTime"),
    ]).toEqual([
      { en: "channelLast" },
      { en: "lastFinished" },
      { en: "lastFinishedTime" },
      { en: "lastFailed" },
      { en: "lastFailedTime" },
    ]);
  });

  it("moves the store object of 0.3.x into the data folder, secrets sealed, deletes it and runs the programs", async () => {
    const { h, polls } = make();
    noStore(h);
    const row = { id: "qbittorrent-nas", enabled: true, type: "qbittorrent", host: "h1" };
    await h.store.setForeignObject(STORE, {
      type: "meta",
      common: { name: "x", type: "meta.folder" },
      native: { rows: [{ ...row, password: enc("p"), encrypted: true }] },
    });
    await h.handlers.get("ready")?.();
    expect(rowsOf(h)).toEqual([{ ...row, password: sealed("p"), apiKey: sealed("") }]);
    expect(h.store.objects.has(STORE)).toBe(false);
    expect(h.store.logs.filter(l => l.level === "info").map(l => l.msg)).toContain(
      "1 program(s) moved from the object dl-manager.0.programs into the data folder of the instance",
    );
    expect(polls()).toBeGreaterThan(0);
  });

  it("only deletes the store object when the data folder holds the programs already (a start that stopped halfway)", async () => {
    const { h } = make();
    const inFile = rowsOf(h).map(r => r.id);
    await h.store.setForeignObject(STORE, {
      type: "meta",
      common: { name: "x", type: "meta.folder" },
      native: { rows: [{ id: "other" }] },
    });
    await h.handlers.get("ready")?.();
    expect(rowsOf(h).map(r => r.id)).toEqual(inFile);
    expect(h.store.objects.has(STORE)).toBe(false);
    expect(h.store.logs.some(l => l.msg.includes("moved from the object"))).toBe(false);
  });

  it("stops the start at a store file that holds no readable JSON — and keeps the file", async () => {
    const { h, polls } = make();
    writeFileSync(storeFile(h), "{ broken");
    await h.handlers.get("ready")?.();
    expect(
      h.store.logs
        .filter(l => l.level === "error")
        .map(l => l.msg)
        .join(),
    ).toContain("programs.json cannot be read — fix or remove it (no JSON:");
    expect(readFileSync(storeFile(h), "utf8")).toBe("{ broken");
    expect(polls()).toBe(0);
  });

  it("starts a fresh installation without programs — no store, no error", async () => {
    const { h, polls } = make();
    noStore(h);
    await h.handlers.get("ready")?.();
    expect(h.store.logs.filter(l => l.level === "error")).toEqual([]);
    expect(hasStoreFile(h)).toBe(false);
    expect(h.store.val("info.programsTotal")).toBe(0);
    expect(polls()).toBe(0);
  });
});

describe("DownloadManagerAdapter — device manager", () => {
  it("takes the dm messages through the device manager — the adapter itself answers none", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    expect(h.handlers.has("message")).toBe(true);
    expect(h.sent).toEqual([]);
  });

  it("listens for dm messages only once I18n, the known tree and the known values are there", async () => {
    const { h } = make();
    expect(h.handlers.has("message")).toBe(false);
    const seen: boolean[] = [];
    const objects = h.getObjectListAsync;
    const states = h.getStatesAsync;
    h.getObjectListAsync = p => (seen.push(h.handlers.has("message")), objects(p));
    h.getStatesAsync = p => (seen.push(h.handlers.has("message")), states(p));
    await h.handlers.get("ready")?.();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every(listening => !listening)).toBe(true);
    expect(h.handlers.has("message")).toBe(true);
  });

  it("builds no device manager when the start stops for a restart", async () => {
    const { h } = make();
    h.instanceObject = { common: { messagebox: true, supportedMessages: { deviceManager: true } }, native: {} };
    await h.handlers.get("ready")?.();
    expect(h.handlers.has("message")).toBe(false);
  });

  it("reads a card's warning from the value memory — no single read of an own state", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    await flush();
    const asked: string[] = [];
    const read = h.getStateAsync;
    h.getStateAsync = id => (asked.push(id), read(id));
    expect(await hostOf(h).readState("qbittorrent-nas.error")).toBe(h.store.val("qbittorrent-nas.error"));
    expect(asked).toEqual([]);
  });

  it("reads the rows from the store with readable secrets, skipping what is no row", async () => {
    const { h } = make();
    seedRows(h, [{ type: "deluge", password: enc("pw"), encrypted: true }, null, "x", [1], { type: "aria2" }] as never);
    expect(await hostOf(h).readRows()).toEqual([{ type: "deluge", password: "pw", apiKey: "" }, { type: "aria2" }]);
    noStore(h);
    expect(await hostOf(h).readRows()).toEqual([]);
    expect(hostOf(h).iobHost()).toBe("iobhost");
  });

  it("stores a change and takes it over at once — never through the instance object", async () => {
    const { h, polls, closed } = make();
    await h.handlers.get("ready")?.();
    await flush();
    const rows = await hostOf(h).readRows();
    await hostOf(h).updateRows(() => [
      ...rows,
      { id: "qbittorrent-h2", enabled: true, type: "qbittorrent", host: "h2", password: "x" },
    ]);
    await flush();
    expect(h.instanceWrites).toEqual([]);
    expect(rowsOf(h)[1]).toEqual({
      id: "qbittorrent-h2",
      enabled: true,
      type: "qbittorrent",
      host: "h2",
      password: sealed("x"),
      apiKey: sealed(""),
    });
    expect(polls()).toBe(2);
    expect(h.store.objects.has("dl-manager.0.qbittorrent-h2")).toBe(true);
    await hostOf(h).updateRows(() => rows.map(r => ({ ...r, enabled: false })));
    expect(closed()).toBe(2);
    expect(h.store.objects.has("dl-manager.0.qbittorrent-h2")).toBe(false);
  });

  it("runs one row change after the other, each on the rows the change before stored", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    await flush();
    const adding =
      (id: string, host: string) =>
      (rows: Record<string, unknown>[]): Record<string, unknown>[] => [
        ...rows,
        { id, enabled: true, type: "qbittorrent", host, password: "x" },
      ];
    await Promise.all([
      hostOf(h).updateRows(adding("qbittorrent-ha", "ha")),
      hostOf(h).updateRows(adding("qbittorrent-hb", "hb")),
    ]);
    expect(rowsOf(h).map(r => r.id)).toEqual(expect.arrayContaining(["qbittorrent-ha", "qbittorrent-hb"]));
  });

  it("stores nothing when a change finds nothing to change", async () => {
    const { h } = make();
    seedRows(h, [{ id: "qbittorrent-nas", type: "qbittorrent", host: "h1", password: "p" }]);
    await h.handlers.get("ready")?.();
    const before = statSync(storeFile(h)).ino;
    await hostOf(h).updateRows(() => undefined);
    expect(statSync(storeFile(h)).ino).toBe(before);
  });

  it("writes nothing for an edit that changed nothing — also on a store 0.4.x left", async () => {
    const { h } = make();
    seedRows(h, [
      { id: "qbittorrent-nas", type: "qbittorrent", host: "h1", password: enc("p"), apiKey: "", encrypted: true },
    ]);
    await h.handlers.get("ready")?.();
    // the store file is replaced by a rename — a write gives it a new inode
    const before = statSync(storeFile(h)).ino;
    await hostOf(h).updateRows(rows => rows);
    expect(statSync(storeFile(h)).ino).toBe(before);
  });

  it("stores the id My.JDownloader names; a waiting row of a local program gets its id at the start", async () => {
    const { h } = make();
    seedRows(h, [{ id: "qbittorrent-nas", idPending: true, enabled: true, type: "qbittorrent", host: "h1" }]);
    await h.handlers.get("ready")?.();
    await flush();
    expect(rowsOf(h)).toMatchObject([{ id: "qbittorrent-h1" }]);
    (h as unknown as { learnDeviceId(p: string, d: string): void }).learnDeviceId("qbittorrent-h1", "abc");
    // the store file is written through the file system — wait for it, not for a fixed number of ticks
    await vi.waitFor(() => expect(rowsOf(h)).toMatchObject([{ id: "qbittorrent-h1", deviceId: "abc" }]));
    expect(rowsOf(h)[0]).not.toHaveProperty("idPending");
    expect(h.store.objects.has("dl-manager.0.qbittorrent-nas")).toBe(false);
    expect(h.store.objects.has("dl-manager.0.qbittorrent-h1.online")).toBe(true);
  });

  it("knows the own objects and states", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    expect(await hostOf(h).hasObject("qbittorrent-nas.online")).toBe(true);
    expect(await hostOf(h).hasObject("qbittorrent-nas.nothing")).toBe(false);
    expect(await hostOf(h).readState("qbittorrent-nas.error")).toBe("Unknown");
    expect(await hostOf(h).readState("qbittorrent-nas.nothing")).toBeUndefined();
  });

  it("tests one row, before the start as well", async () => {
    const { h, closed } = make();
    expect(await hostOf(h).test({ type: "qbittorrent", key: "x", host: "h9" })).toEqual({
      ok: true,
      version: "4.6",
      downloads: 0,
    });
    expect(closed()).toBe(1);
  });
});

describe("DownloadManagerAdapter — messages", () => {
  const CALLBACK = { id: 7, ack: false, time: 0, message: {} };
  const send = async (h: Harness, command: string, message: unknown): Promise<unknown[]> => {
    h.sent.length = 0;
    await h.handlers.get("message")?.({ command, message, from: "system.adapter.javascript.0", callback: CALLBACK });
    return h.sent;
  };

  it("runs the card test of a program for testConnection and answers result while it answers (D3)", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    expect(await send(h, "testConnection", { id: "qbittorrent-nas" })).toEqual([
      ["system.adapter.javascript.0", "testConnection", { result: "dmTestOkDownloads" }, CALLBACK],
    ]);
  });

  it("answers error when the program cannot be reached — the test asks for real", async () => {
    let up = true;
    const { h } = make(() => (up ? Promise.resolve(SNAP) : Promise.reject(new UnreachableError("gone"))));
    await h.handlers.get("ready")?.();
    up = false;
    expect(await send(h, "testConnection", { id: "qbittorrent-nas" })).toEqual([
      ["system.adapter.javascript.0", "testConnection", { error: "dmTestUnreachable" }, CALLBACK],
    ]);
  });

  it("answers in the system language", async () => {
    const { h } = make();
    await h.store.setForeignObject("system.config", {
      type: "config",
      common: { language: "de" },
      native: {},
    } as unknown as ioBroker.SettableObject);
    await h.handlers.get("ready")?.();
    const own = I18n.getTranslatedObject;
    I18n.getTranslatedObject = (k: string) => ({ en: `${k} en`, de: `${k} de` });
    try {
      expect(await send(h, "testConnection", { id: "qbittorrent-nas" })).toEqual([
        ["system.adapter.javascript.0", "testConnection", { result: "dmTestOkDownloads de" }, CALLBACK],
      ]);
    } finally {
      I18n.getTranslatedObject = own;
    }
  });

  it("answers error when the test itself fails, so the sender does not wait for its timeout", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    const own = h.getForeignObjectAsync;
    h.getForeignObjectAsync = id => (id === "system.config" ? Promise.reject(new Error("database gone")) : own(id));
    expect(await send(h, "testConnection", { id: "qbittorrent-nas" })).toEqual([
      ["system.adapter.javascript.0", "testConnection", { error: "database gone" }, CALLBACK],
    ]);
  });

  it("answers error for an id no card has and for any command it does not know (D10)", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    expect(await send(h, "testConnection", { id: "nope" })).toEqual([
      ["system.adapter.javascript.0", "testConnection", { error: 'no program with the id "nope"' }, CALLBACK],
    ]);
    expect(await send(h, "whatever", {})).toEqual([
      ["system.adapter.javascript.0", "whatever", { error: "unknown command whatever" }, CALLBACK],
    ]);
  });

  it("leaves the device manager's messages to dm-utils", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    // dm-utils answers; the adapter adds no "unknown command" of its own
    expect(await send(h, "dm:instanceInfo", {})).toEqual([
      [
        "system.adapter.javascript.0",
        "dm:instanceInfo",
        expect.objectContaining({ actions: expect.any(Array) }),
        CALLBACK,
      ],
    ]);
  });
});

describe("DownloadManagerAdapter — unload", () => {
  it("calls back only after the programs are marked Unknown and the adapter disconnected", async () => {
    const { h, closed } = make();
    await h.handlers.get("ready")?.();
    await flush();
    let seen: { online: unknown; error: unknown; connection: unknown } | null = null;
    await new Promise<void>(resolve =>
      h.handlers.get("unload")?.(() => {
        seen = {
          online: h.store.val("qbittorrent-nas.online"),
          error: h.store.val("qbittorrent-nas.error"),
          connection: h.store.val("info.connection"),
        };
        resolve();
      }),
    );
    expect(closed()).toBe(1);
    expect(seen).toEqual({ online: false, error: "Unknown", connection: false });
  });

  it("calls back only after the writes that still wait — also when the last word fails", async () => {
    for (const fails of [false, true]) {
      const { h } = make();
      await h.handlers.get("ready")?.();
      await flush();
      const calls = h as unknown as { setState(id: string, st: ioBroker.SettableState): Promise<void> };
      const write = calls.setState;
      let answer: () => void = () => undefined;
      calls.setState = async (id, st) => {
        if (id === "qbittorrent-nas.version") {
          await new Promise<void>(resolve => (answer = resolve));
        } else if (fails) {
          throw new Error("the database is busy");
        }
        await write(id, st);
      };
      const states = (h as unknown as { knownStates: { set(id: string, s: ioBroker.SettableState): Promise<void> } })
        .knownStates;
      void states.set("qbittorrent-nas.version", { val: "5.0", ack: true });
      let answered = false;
      const stopped = new Promise<void>(resolve =>
        h.handlers.get("unload")?.(() => {
          answered = true;
          resolve();
        }),
      );
      await flush();
      await flush();
      expect(answered).toBe(false);
      answer();
      await stopped;
      expect(h.store.writeLog.some(w => w.id === "qbittorrent-nas.version" && w.val === "5.0")).toBe(true);
    }
  });

  it("forwards a user write and ignores an acknowledged one", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    await flush();
    await h.handlers.get("stateChange")?.("dl-manager.0.summary.pauseAll", { val: true, ack: true });
    expect(h.store.logs.some(l => l.msg.startsWith("pause all"))).toBe(false);
    await h.handlers.get("stateChange")?.("dl-manager.0.summary.pauseAll", { val: true, ack: false });
    expect(h.store.logs.some(l => l.msg === "pause all: paused 1 of 1 program(s)")).toBe(true);
  });

  it("reads from the settings whether a new link resumes a paused program", async () => {
    const resumed = async (setting: unknown): Promise<boolean> => {
      const { h } = make(
        () => Promise.resolve({ ...SNAP, status: { ...SNAP.status, paused: true } }),
        ["globalPause", "add"],
      );
      h.config.addResumes = setting;
      await h.handlers.get("ready")?.();
      await flush();
      await h.handlers.get("stateChange")?.("dl-manager.0.qbittorrent-nas.add", { val: "https://host/f", ack: false });
      return h.store.logs.some(l => l.msg.endsWith("— resumed the program"));
    };
    expect(await resumed(true)).toBe(true);
    expect(await resumed(false)).toBe(false);
    expect(await resumed("true")).toBe(false);
  });

  it("forgets what it wrote to a state a user wrote, so the program's value goes out again", async () => {
    const { h } = make();
    await h.handlers.get("ready")?.();
    await flush();
    const states = (h as unknown as { knownStates: { put(id: string, s: ioBroker.SettableState): Promise<void> } })
      .knownStates;
    const id = "qbittorrent-nas.paused";
    await states.put(id, { val: false, ack: true });
    await h.store.setState(id, { val: true, ack: false });
    await h.handlers.get("stateChange")?.(`dl-manager.0.${id}`, { val: true, ack: false });
    await states.put(id, { val: false, ack: true });
    expect(h.store.states.get(`dl-manager.0.${id}`)).toMatchObject({ val: false, ack: true });
  });
});
