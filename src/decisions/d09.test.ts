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
  objects: Map<string, { type?: unknown; native?: unknown }>;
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
const LAST = ["finished", "finishedTime", "failed", "failedTime"] as const;

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

const item = (name: string, status: Status, finishedMs: number | null = null): DownloadItem => ({
  key: name,
  name,
  status,
  sizeBytes: 1,
  doneBytes: 1,
  speedBps: 0,
  etaSeconds: null,
  finishedMs,
  error: "",
});

/** The clock at the start of this guard; it stands still but where a step moves it on. */
const START = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;

/** One program after its two downloads ended: what is to stand in `last`, and what stands there. */
interface Ended {
  type: string;
  /** The name of the download that finished, when, the name of the one that failed, when. */
  due: Record<(typeof LAST)[number], ioBroker.StateValue>;
  /** Every state of the instance then. */
  states: Map<string, unknown>;
}

/**
 * Starts the adapter with every program of the catalog, each with two loading downloads. One program after the other, one
 * of them finishes and an hour later the other one fails.
 *
 * @returns the adapter, and each program's step
 */
async function ended(): Promise<{ a: Running; steps: Ended[] }> {
  const lists = new Map<string, DownloadItem[]>(
    CATALOG.map(({ type }) => [type, [item(`good of ${type}`, "downloading"), item(`bad of ${type}`, "downloading")]]),
  );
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
          items: structuredClone(lists.get(type) ?? []),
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
  const ask = async (): Promise<void> => {
    a.runTimers();
    await settle();
  };
  // the first query may come only after the first interval
  await ask();
  const steps: Ended[] = [];
  for (const [n, { type }] of CATALOG.entries()) {
    const finished = START + (3 * n + 1) * HOUR;
    vi.setSystemTime(finished);
    const good = item(`good of ${type}`, "completed", finished);
    lists.set(type, [good, item(`bad of ${type}`, "downloading")]);
    await ask();
    const failed = finished + HOUR;
    vi.setSystemTime(failed);
    lists.set(type, [good, item(`bad of ${type}`, "failed")]);
    await ask();
    // a value that only tells the time of the last query has moved on by now
    vi.setSystemTime(failed + HOUR / 2);
    await ask();
    const due = { finished: good.name, finishedTime: finished, failed: `bad of ${type}`, failedTime: failed };
    steps.push({ type, due, states: new Map([...a.states].map(([id, s]) => [id, s.val])) });
  }
  return { a, steps };
}

describe("D-09 the last values stand in the channel last", { timeout: 60_000 }, () => {
  let a: Running;
  let steps: Ended[];
  /** Below what the channel stands: every program's device. */
  let devices: string[];

  beforeAll(async () => {
    folder.at = mkdtempSync(join(tmpdir(), "dl-manager-d09-"));
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    ({ a, steps } = await ended());
    devices = [...a.objects].filter(([, o]) => o.type === "device").map(([id]) => id);
    need(devices.length === CATALOG.length, `${devices.length} devices for ${CATALOG.length} programs`);
  }, 60_000);
  afterAll(() => {
    vi.useRealTimers();
    rmSync(folder.at, { recursive: true, force: true });
  });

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

  /**
   * @param states every state of the instance
   * @param base what the channel stands below
   * @returns the four values that stand there
   */
  const last = (states: Map<string, unknown>, base: string): unknown =>
    Object.fromEntries(LAST.map(id => [id, states.get(`${base}.last.${id}`)]));

  it("writes the name and the time of the last finished and the last failed one there, below every program", () => {
    for (const { type, due, states } of steps) {
      expect(last(states, `dl-manager.0.${type}-nas`), type).toEqual(due);
    }
  });

  it("writes them there below the summary, whichever program they are of", () => {
    for (const { type, due, states } of steps) {
      expect(last(states, "dl-manager.0.summary"), type).toEqual(due);
    }
  });

  it("writes none of them outside of it", () => {
    // the downloads themselves carry their name and their time in their own channels
    const downloads = [...a.objects]
      .filter(([, o]) => (o.native as { key?: unknown } | undefined)?.key)
      .map(([id]) => id);
    need(downloads.length > 0, "no program shows a download");
    for (const { type, due, states } of steps) {
      const beside = [...states].filter(
        ([id, val]) =>
          !/\.last\.[^.]+$/.test(id) &&
          !downloads.some(channel => id.startsWith(`${channel}.`)) &&
          Object.values(due).includes(val as ioBroker.StateValue),
      );
      expect(beside, type).toEqual([]);
    }
  });
});
