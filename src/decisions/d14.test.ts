// Core decision D-14 (accepted 2026-11-19 18:54): the adapter supports only download programs — programs that load
// downloads themselves. What only hands downloads on to other software and loads nothing itself, a program of its own or
// a setting of other software, it does not support: it cannot be chosen in the admin and gets no device. krobi
// 2026-11-17 08:32, on Blackhole being only a folder for Sonarr and Radarr and Pneumatic handing every download to
// SABnzbd: "yes right, because they sit as it were only between pieces of software and are no downloaders themselves" ·
// 08:41: "dl-manager can remember this behaviour directly for further cases of this kind" · 2026-11-19 18:44: "only
// downloaders are supported, no pseudo programs that do something. so if blackhole really only forwards to sonarr, then
// it is sonarr and there is no blackhole for anything".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProgramManager, type ManagerAdapter, type ManagerOptions } from "../lib/core/manager";
import type { ProgramEntry, Status } from "../lib/core/model";
import { pickProgramForm } from "../lib/dm-forms";
import { mapAriaStatus } from "../lib/programs/aria2/map";
import type { ProgramType } from "../lib/programs/catalog";
import { mapDlStatus } from "../lib/programs/deluge/map";
import { mapDsStatus } from "../lib/programs/downloadstation/map";
import { mapFloodStatus } from "../lib/programs/flood/map";
import { mapFbxStatus } from "../lib/programs/freebox/map";
import { mapHkStatus } from "../lib/programs/hadouken/map";
import { mapJdStatus } from "../lib/programs/jdownloader/map";
import { mapNzbStatus } from "../lib/programs/nzbget/map";
import { mapNvStatus } from "../lib/programs/nzbvortex/map";
import { mapPyStatus } from "../lib/programs/pyload/map";
import { mapQbState } from "../lib/programs/qbittorrent/map";
import { findProgram } from "../lib/programs/registry";
import { mapRqStatus } from "../lib/programs/rqbit/map";
import { mapRtStatus } from "../lib/programs/rtorrent/map";
import { mapSabStatus } from "../lib/programs/sabnzbd/map";
import { mapTrStatus } from "../lib/programs/transmission/map";
import { mapTblStatus } from "../lib/programs/tribler/map";
import { mapUtStatus } from "../lib/programs/utorrent/map";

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

const sources = JSON.parse(readFileSync(join(process.cwd(), "device-sources.json"), "utf8")) as {
  excluded: Record<string, string>;
};
/**
 * What only hands downloads on: the settings of other software release gate A15 names (Blackhole, Pneumatic), and
 * programs of their own that search for downloads and give each one to a download program.
 */
const HANDS_ON = [
  ...Object.keys(sources.excluded),
  "Sonarr",
  "Radarr",
  "Lidarr",
  "Readarr",
  "Whisparr",
  "Prowlarr",
  "Jackett",
  "Overseerr",
  "Jellyseerr",
].map(name => name.toLowerCase());

type Mapper = (raw: string | number, debug: (msg: string) => void) => Status;
/** Per program: its status mapping and the raw status of a download the program is loading itself. */
const LOADING: Readonly<Record<ProgramType, readonly [Mapper, string | number]>> = {
  jdownloader: [mapJdStatus, "PluginProgress:DOWNLOAD"],
  "jdownloader-cloud": [mapJdStatus, "PluginProgress:DOWNLOAD"],
  qbittorrent: [mapQbState, "downloading"],
  transmission: [mapTrStatus, "4:0:left"],
  deluge: [mapDlStatus, "Downloading"],
  sabnzbd: [mapSabStatus, "q:Downloading"],
  nzbget: [mapNzbStatus, "q:DOWNLOADING"],
  aria2: [mapAriaStatus, "active"],
  pyload: [mapPyStatus, 12],
  rqbit: [mapRqStatus, "live:left"],
  rtorrent: [mapRtStatus, "active:left"],
  tribler: [mapTblStatus, "DOWNLOADING"],
  flood: [mapFloodStatus, "downloading"],
  vuze: [mapTrStatus, "4:0:left"],
  utorrent: [mapUtStatus, "Status_Down"],
  hadouken: [mapHkStatus, "Status_Down"],
  downloadstation: [mapDsStatus, "downloading"],
  nzbvortex: [mapNvStatus, "1"],
  freebox: [mapFbxStatus, "downloading"],
};

/** @returns every program the admin offers, by its type and as the user reads it */
function offered(): { type: string; label: string }[] {
  const pick = pickProgramForm(() => undefined) as unknown as {
    items: { type: { options: { value: string; label: unknown }[] } };
  };
  const options = pick.items.type.options;
  need(options.length > 0, "the admin offers no program");
  return options.map(o => ({ type: o.value, label: JSON.stringify(o.label) }));
}

describe("D-14 only download programs, nothing that only hands downloads on", () => {
  it("offers in the admin only programs that load downloads themselves", () => {
    for (const { type } of offered()) {
      const [map, raw] = (LOADING as Record<string, readonly [Mapper, string | number] | undefined>)[type] ?? [];
      // a program that loads nothing itself has no download it is loading
      expect(raw === undefined ? undefined : map?.(raw, () => undefined), type).toBe("downloading");
    }
  });

  it("lets nothing that only hands downloads on be chosen in the admin", () => {
    for (const { type, label } of offered()) {
      for (const name of HANDS_ON) {
        expect(`${type} ${label}`.toLowerCase(), name).not.toContain(name);
      }
    }
  });

  it("gives nothing that only hands downloads on a device", async () => {
    // the adapter's own lookup decides which type is a program; the driver behind it is a stand-in that never answers
    const { a, manager } = instance((type): ProgramEntry | undefined => {
      const entry = findProgram(type);
      return (
        entry && {
          ...entry,
          needs: [],
          create: () => ({
            type,
            capabilities: new Set(["globalPause"]),
            extras: [],
            poll: () => new Promise(() => undefined),
            command: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }),
        }
      );
    });
    // only a hand-edited file holds a row of these
    const row = (type: string): Record<string, unknown> => ({ id: `${type}-nas`, type, name: type, host: "nas" });
    await manager.start(["qbittorrent", ...HANDS_ON].map(row));
    await settle();
    const devices = [...a.objects].filter(([, o]) => o.type === "device").map(([id]) => id);
    need(devices.length > 0, "the manager built no device");
    for (const name of HANDS_ON) {
      expect(devices.join(" "), name).not.toContain(name);
    }
  });
});
