// Core decision D-09 (accepted 2026-10-22): the "last" values — last finished, when, last failed, when — stand in a
// channel `last` of their own, below every program and below the summary: last.finished, last.finishedTime, last.failed,
// last.failedTime. krobi 2026-09-29 22:46: "maybe put all these lasterror, lastfinish etc. into a subcategory" · 22:49 on
// the tree before/after: "about the tree, it is good like this".
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DownloadItem, ProgramDriver, ProgramEntry, Status } from "../lib/core/model";
import type { ProgramStore } from "../lib/core/store";
import { CATALOG } from "../lib/programs/catalog";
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
// The adapter base without js-controller is the fleet's FakeAdapter; a text is not what this guard checks.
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

/** What this guard uses of the running adapter: its tree in memory, its events and timers, and its program store. */
interface Running {
  objects: Map<string, { type?: unknown }>;
  states: Map<string, { val: unknown }>;
  config: Record<string, unknown>;
  programs: ProgramStore;
  emit(event: string): Promise<void>;
  runTimers(): number;
}
const { DownloadManagerAdapter } = mainModule as unknown as {
  DownloadManagerAdapter: new (options: object, find: (type: string) => ProgramEntry) => Running;
};
const manifest = JSON.parse(readFileSync(join(process.cwd(), "io-package.json"), "utf8")) as {
  native: Record<string, unknown>;
  instanceObjects: { _id: string; type: string }[];
};

/** The four values: last finished, when, last failed, when. */
const LAST = ["finished", "finishedTime", "failed", "failedTime"];

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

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
 * Starts the adapter with every program of the catalog: at each of them one download finishes and one fails.
 *
 * @returns the adapter afterwards
 */
async function ended(): Promise<Running> {
  const now: { good: Status; bad: Status } = { good: "downloading", bad: "downloading" };
  const a = new DownloadManagerAdapter({}, type => ({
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
  a.config = structuredClone(manifest.native);
  // js-controller creates the manifest's objects before the adapter starts
  for (const object of manifest.instanceObjects) {
    a.objects.set(`dl-manager.0.${object._id}`, structuredClone(object));
  }
  await a.programs.write(CATALOG.map(({ type }) => ({ id: `${type}-nas`, type, name: type, host: type, idScheme: 3 })));
  await a.emit("ready");
  await settle();
  // the first query may come only after the first interval
  a.runTimers();
  await settle();
  Object.assign(now, { good: "completed", bad: "failed" });
  for (let asked = 0; asked < 3; asked++) {
    a.runTimers();
    await settle();
  }
  return a;
}

describe("D-09 the last values stand in the channel last", () => {
  let a: Running;
  /** Below what the channel stands: every program's device. */
  let devices: string[];

  beforeAll(async () => {
    folder.at = mkdtempSync(join(tmpdir(), "dl-manager-d09-"));
    a = await ended();
    devices = [...a.objects].filter(([, o]) => o.type === "device").map(([id]) => id);
    need(devices.length === CATALOG.length, `${devices.length} devices for ${CATALOG.length} programs`);
  });
  afterAll(() => rmSync(folder.at, { recursive: true, force: true }));

  /** @param base what the channel stands below */
  const hasLast = (base: string): void => {
    expect(a.objects.get(`${base}.last`)?.type, base).toBe("channel");
    for (const id of LAST) {
      expect(a.objects.get(`${base}.last.${id}`)?.type, `${base} ${id}`).toBe("state");
    }
  };

  it("has the channel with the four values below every program", () => {
    devices.forEach(hasLast);
  });

  it("has the channel with the four values below the summary", () => {
    hasLast("dl-manager.0.summary");
  });

  it("writes the values there, below every program and below the summary", () => {
    for (const base of [...devices, "dl-manager.0.summary"]) {
      for (const id of LAST) {
        expect(a.states.get(`${base}.last.${id}`)?.val ?? null, `${base} ${id}`).not.toBeNull();
      }
    }
  });
});
