// Every program shows the same and does the same (krobi 2026-12-23 11:32 and 11:44, core decision D-13): each one is put
// into the same situations and gets the same commands, and a single one that differs is red. A program joins with a line
// in CANNOT and its client in test/helpers/program-world.ts — tsc names the missing line.
import { describe, expect, it, vi } from "vitest";
import { FINISHED_S, SITUATIONS, world, type Situation } from "../../../test/helpers/program-world";
import { forCapabilities, ITEM_DATAPOINTS } from "../core/datapoints";
import { memoryPauseStore } from "../core/emulated-pause";
import type { DriverDeps, ProgramConfig, ProgramDriver, ProgramSnapshot, Status } from "../core/model";
import { ProgramRunner } from "../core/runner";
import { shownItem } from "../core/shown";
import type { ProgramType } from "./catalog";
import { findProgram } from "./registry";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));
const from = vi.hoisted(() => async (importOriginal: () => Promise<object>, ...names: string[]): Promise<object> => {
  const fakes: Record<string, unknown> = await import("../../../test/helpers/program-world.js");
  const own = names.map(name => {
    const [real, fake = real] = name.split("=");
    return [real, fakes[fake]];
  });
  return { ...(await importOriginal()), ...Object.fromEntries(own) };
});
vi.mock("./jdownloader/client", original => from(original, "JdLocalTransport=JdTransport"));
vi.mock("./jdownloader/cloud", original => from(original, "JdCloudTransport=JdTransport"));
vi.mock("./qbittorrent/client", original => from(original, "QbClient"));
vi.mock("./transmission/client", original => from(original, "TrClient"));
vi.mock("./deluge/client", original => from(original, "DlClient"));
vi.mock("./sabnzbd/client", original => from(original, "SabClient"));
vi.mock("./nzbget/client", original => from(original, "NzbClient"));
vi.mock("./aria2/client", original => from(original, "AriaClient"));
vi.mock("./pyload/client", original => from(original, "PyClient"));
vi.mock("./rqbit/client", original => from(original, "RqClient"));
vi.mock("./rtorrent/client", original => from(original, "RtClient"));
vi.mock("./tribler/client", original => from(original, "TblClient"));
vi.mock("./utorrent/client", original => from(original, "UtClient"));
vi.mock("./hadouken/client", original => from(original, "HkClient"));
vi.mock("./downloadstation/client", original => from(original, "DsClient"));
vi.mock("./nzbvortex/client", original => from(original, "NvClient"));
vi.mock("./freebox/client", original => from(original, "FbxClient"));

/** The situations a program's own answer does not know — there is nothing to compare then. */
const CANNOT: Readonly<Record<ProgramType, readonly Situation[]>> = {
  jdownloader: ["metadata", "checking", "seeding"],
  "jdownloader-cloud": ["metadata", "checking", "seeding"],
  qbittorrent: [],
  transmission: ["postprocessing"],
  deluge: [],
  sabnzbd: ["metadata", "seeding"],
  nzbget: ["stalled", "metadata", "checking", "seeding"],
  aria2: ["postprocessing"],
  pyload: ["metadata", "checking", "seeding"],
  rqbit: ["metadata", "queued", "postprocessing"],
  rtorrent: ["queued", "postprocessing"],
  tribler: [],
  vuze: ["postprocessing"],
  utorrent: ["postprocessing"],
  hadouken: ["postprocessing"],
  downloadstation: [],
  nzbvortex: ["metadata", "checking", "seeding"],
  freebox: [],
};

/** Every program, and qBittorrent before 5.3 too — there the adapter makes the pause. */
const CASES: { name: string; type: ProgramType; qbVersion: string }[] = [
  ...(Object.keys(CANNOT) as ProgramType[]).map(type => ({ name: type, type, qbVersion: "v5.3.1" })),
  { name: "qbittorrent 5.2", type: "qbittorrent", qbVersion: "v5.2.3" },
];

const CFG: ProgramConfig = {
  type: "",
  name: "uniform",
  host: "192.0.2.1",
  port: 0,
  https: false,
  path: "",
  username: "user",
  password: "pw",
  apiKey: "key",
  device: "",
  deviceId: "",
};
const quiet = (): void => undefined;

/**
 * @param c a case
 * @param c.type its program
 * @param c.qbVersion qBittorrent's version
 * @returns the program's driver as the adapter builds it
 */
function driverOf(c: { type: ProgramType; qbVersion: string }): ProgramDriver {
  world.qbVersion = c.qbVersion;
  const deps: DriverDeps = {
    setTimeout: () => undefined,
    clearTimeout: () => undefined,
    log: { debug: quiet, info: quiet, warn: quiet },
    pauseStore: memoryPauseStore(),
  };
  return findProgram(c.type)!.create({ ...CFG, type: c.type }, deps);
}

/** What a download's datapoints show; the text of an error differs, that there is one does not. */
type Shown = Record<string, unknown>;

const base = { size: 1, downloaded: 0.25, progress: 25, speed: 0, uploadSpeed: 0, ratio: 0.5, eta: null };
const idle = { ...base, finished: null, error: false, paused: false };
const full = { ...idle, downloaded: 1, progress: 100, ratio: 0.13 };
const done = { ...full, finished: FINISHED_S * 1000 };

/** What every program shows in each situation. */
const EXPECTED: Readonly<Record<Situation, Shown & { status: Status }>> = {
  loading: { ...idle, status: "downloading", speed: 2, uploadSpeed: 0.5, eta: 375 },
  stalled: { ...idle, status: "waiting", uploadSpeed: 0.5 },
  metadata: { ...idle, status: "checking", size: null, downloaded: 0, progress: null, ratio: null },
  checking: { ...idle, status: "checking" },
  queued: { ...idle, status: "queued" },
  stopped: { ...idle, status: "paused", paused: true },
  finished: { ...done, status: "completed" },
  seeding: { ...done, status: "seeding", uploadSpeed: 0.5 },
  postprocessing: { ...full, status: "postprocessing" },
  failed: { ...idle, status: "failed", error: true },
};

/** Datapoints that carry the download's own text or time — nothing a program could show differently. */
const OWN = new Set(["added", "category", "remove"]);

const compared = (driver: ProgramDriver): string[] =>
  forCapabilities(ITEM_DATAPOINTS, driver.capabilities)
    .map(d => d.id)
    .filter(id => !OWN.has(id));

/**
 * @param driver the program's driver
 * @param snapshot a poll
 * @param key the download
 * @returns what its datapoints show
 */
function shown(driver: ProgramDriver, snapshot: ProgramSnapshot, key: string): Shown {
  const item = shownItem(snapshot.items.find(i => i.key === key)!);
  return Object.fromEntries(
    forCapabilities(ITEM_DATAPOINTS, driver.capabilities)
      .filter(d => !OWN.has(d.id))
      .map(d => [d.id, d.id === "error" ? d.value?.(item) !== "" : d.value?.(item)]),
  );
}

describe("every program shows the same", () => {
  for (const c of CASES) {
    for (const s of SITUATIONS.filter(x => !CANNOT[c.type].includes(x))) {
      it(`${c.name}: a download that is ${s}`, async () => {
        world.set(s);
        const driver = driverOf(c);
        const poll = await driver.poll();
        const expected = Object.fromEntries(compared(driver).map(id => [id, EXPECTED[s][id]]));
        expect(shown(driver, poll, "1")).toEqual(expected);
      });
    }
  }
});

describe("every program does the same", () => {
  /**
   * @param driver a program's driver
   * @returns the program's pause and each download's status, as the next poll shows them
   */
  const look = async (driver: ProgramDriver): Promise<Record<string, unknown>> => {
    const { status, items } = await driver.poll();
    return { program: status.paused, ...Object.fromEntries(items.map(i => [i.key, i.status])) };
  };
  for (const c of CASES) {
    // SABnzbd loads one job after the other: every further one it may start waits for its turn
    const next = c.type === "sabnzbd" ? "queued" : "downloading";
    it(`${c.name}: pausing the program holds what runs, at once, and resuming starts exactly that`, async () => {
      world.set("loading", "stopped");
      const driver = driverOf(c);
      expect(await look(driver)).toEqual({ program: false, 1: "downloading", 2: "paused" });
      await driver.command({ kind: "pauseAll" });
      expect(await look(driver)).toEqual({ program: true, 1: "paused", 2: "paused" });
      await driver.command({ kind: "resumeAll" });
      expect(await look(driver)).toEqual({ program: false, 1: "downloading", 2: "paused" });
    });

    it(`${c.name}: a connection that breaks off while the pause ends loses no download, the next resume starts the rest`, async () => {
      world.set("loading", "loading", "loading");
      const driver = driverOf(c);
      await driver.poll();
      await driver.command({ kind: "pauseAll" });
      await driver.poll();
      world.startsLeft = 1;
      await driver.command({ kind: "resumeAll" }).catch(quiet);
      world.startsLeft = Infinity;
      await driver.command({ kind: "resumeAll" });
      expect(await look(driver)).toEqual({ program: false, 1: "downloading", 2: next, 3: next });
    });

    it(`${c.name}: a download another software adds while the program is paused waits for the end of the pause`, async () => {
      world.set("loading");
      const driver = driverOf(c);
      await driver.poll();
      await driver.command({ kind: "pauseAll" });
      await driver.poll();
      world.downloads.set("2", "loading");
      expect(await look(driver)).toEqual({ program: true, 1: "paused", 2: "paused" });
      expect(world.runs("2")).toBe(false);
      expect(await look(driver)).toEqual({ program: true, 1: "paused", 2: "paused" });
      await driver.command({ kind: "resumeAll" });
      expect(await look(driver)).toEqual({ program: false, 1: "downloading", 2: next });
    });

    if (!driverOf(c).capabilities.has("itemPause")) {
      continue;
    }

    it(`${c.name}: a download resumed while the program is paused runs once the pause ends, one paused then stays`, async () => {
      world.set("loading", "stopped", "loading");
      const driver = driverOf(c);
      await driver.poll();
      await driver.command({ kind: "pauseAll" });
      await driver.poll();
      await driver.command({ kind: "pause", key: "1" });
      await driver.command({ kind: "resume", key: "2" });
      expect(await look(driver)).toEqual({ program: true, 1: "paused", 2: "paused", 3: "paused" });
      expect(world.runs("2")).toBe(false);
      await driver.command({ kind: "resumeAll" });
      expect(await look(driver)).toEqual({ program: false, 1: "paused", 2: "downloading", 3: next });
    });

    it(`${c.name}: pausing and resuming one download`, async () => {
      world.set("loading", "loading");
      const driver = driverOf(c);
      await driver.poll();
      await driver.command({ kind: "pause", key: "1" });
      expect(await look(driver)).toEqual({ program: false, 1: "paused", 2: "downloading" });
      await driver.command({ kind: "resume", key: "1" });
      expect(await look(driver)).toEqual({ program: false, 1: "downloading", 2: next });
    });

    it(`${c.name}: pausing what stands and resuming what runs changes nothing and is no error`, async () => {
      world.set("finished", "stopped", "loading");
      const driver = driverOf(c);
      const tree = {
        sync: () => Promise.resolve({ finished: [], failed: [], removedFromTree: 0, first: false }),
        markOffline: () => Promise.resolve(),
        markUnreachable: () => Promise.resolve(),
        halt: quiet,
      };
      const deps = {
        setTimeout: () => undefined,
        clearTimeout: quiet,
        log: { debug: quiet, info: quiet, warn: quiet },
        problems: { report: quiet },
      };
      const runner = new ProgramRunner(c.name, driver, tree, deps, 10_000, quiet);
      await runner.pollNow();
      await runner.command({ kind: "pause", key: "1" });
      await runner.command({ kind: "pause", key: "2" });
      await runner.command({ kind: "resume", key: "3" });
      expect(await look(driver)).toEqual({ program: false, 1: "completed", 2: "paused", 3: "downloading" });
    });
  }
});
