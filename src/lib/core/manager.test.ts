vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));

import { FakeAdapter } from "../../../test/helpers/fake-adapter";
import { AuthError, ProtocolError, RefusedError, UnreachableError } from "./errors";
import { objectPauseStore } from "./emulated-pause";
import { startLine } from "./log-lines";
import { HeldIds } from "./held-ids";
import { ProgramManager, type ManagerOptions } from "./manager";
import { KnownStates } from "./states";
import type {
  Capability,
  Command,
  DownloadItem,
  DriverDeps,
  ProgramConfig,
  ProgramDriver,
  ProgramEntry,
  ProgramSnapshot,
} from "./model";
import { testProgram, type TestResult } from "./connection-test";

const NS = "dl-manager.0";
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

interface FakeDriver extends ProgramDriver {
  polls: number;
  commands: Command[];
  closed: boolean;
  cfg: ProgramConfig;
  /** What the manager handed it. */
  deps: DriverDeps;
}

/** How each configured program behaves, by host. */
type Behaviour = { snapshot: ProgramSnapshot } | { error: Error } | { pending: true };

const item = (key: string, status: DownloadItem["status"]): DownloadItem => ({
  key,
  name: `name-${key}`,
  status,
  sizeBytes: 100,
  doneBytes: 50,
  speedBps: null,
  etaSeconds: null,
  error: "",
});
const snap = (downloadBps: number, items: DownloadItem[] = [], paused = false): ProgramSnapshot => ({
  status: { version: "1.0", paused, downloadBps },
  items,
  complete: true,
});

function world(
  behaviour: Record<string, Behaviour>,
  capsFor: Record<string, Capability[]> = {},
): {
  a: FakeAdapter;
  drivers: FakeDriver[];
  manager: (opts?: Partial<ManagerOptions>) => ProgramManager;
  /** The ids of moves that are not complete in this run. */
  held: HeldIds;
  /** Old device ids whose move the database refuses. */
  refused: Set<string>;
  test: (raw: unknown) => Promise<TestResult>;
  reported: string[];
  resolved: string[];
  moved: [string, string][];
  learned: [string, string][];
} {
  const a = new FakeAdapter(NS);
  const drivers: FakeDriver[] = [];
  const reported: string[] = [];
  const resolved: string[] = [];
  const moved: [string, string][] = [];
  const held = new HeldIds();
  const refused = new Set<string>();
  const learned: [string, string][] = [];
  const caps: Capability[] = ["globalPause", "itemPause", "itemRemove", "add"];
  const entry = (type: string): ProgramEntry => ({
    type,
    needs: ["host"],
    create: (cfg: ProgramConfig, deps: DriverDeps): ProgramDriver => {
      const b = behaviour[cfg.host] ?? { error: new UnreachableError("no behaviour") };
      const d: FakeDriver = {
        type,
        capabilities: new Set(capsFor[cfg.host] ?? caps),
        extras: [],
        polls: 0,
        commands: [],
        closed: false,
        cfg,
        deps,
        poll: () => {
          d.polls++;
          deps.onDeviceId?.(`id-of-${cfg.host}`);
          if ("pending" in b) {
            return new Promise<ProgramSnapshot>(() => undefined);
          }
          return "error" in b ? Promise.reject(b.error) : Promise.resolve(structuredClone(b.snapshot));
        },
        command: (cmd: Command): Promise<void> => {
          d.commands.push(cmd);
          return Promise.resolve();
        },
        close: (): Promise<void> => {
          d.closed = true;
          return Promise.resolve();
        },
      };
      drivers.push(d);
      return d;
    },
  });
  const entries: Record<string, ProgramEntry> = {
    qbittorrent: entry("qbittorrent"),
    sabnzbd: entry("sabnzbd"),
    aria2: entry("aria2"),
    "jdownloader-cloud": entry("jdownloader-cloud"),
  };
  const test = (raw: unknown): Promise<TestResult> =>
    testProgram(raw, type => entries[type], { setTimeout: () => undefined, clearTimeout: () => undefined, log: a.log });
  const manager = (opts: Partial<ManagerOptions> = {}): ProgramManager =>
    new ProgramManager(
      {
        adapter: a,
        timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
        find: type => entries[type],
        problems: {
          report: key => void reported.push(key),
          forget: key => void resolved.push(key),
        },
        moveDevice: async (from, to) => {
          moved.push([from, to]);
          if (refused.has(from)) {
            return false;
          }
          for (const [id, obj] of [...a.objects]) {
            if (id === `${NS}.${from}` || id.startsWith(`${NS}.${from}.`)) {
              a.objects.delete(id);
              a.objects.set(`${NS}.${to}${id.slice(`${NS}.${from}`.length)}`, obj);
            }
          }
          return Promise.resolve(true);
        },
        held,
        onDeviceId: (programId, deviceId) => void learned.push([programId, deviceId]),
      },
      {
        intervalMs: 10_000,
        scope: opts.scope ?? "all",
        limit: opts.limit ?? 0,
        addResumes: opts.addResumes ?? false,
        deleteFiles: opts.deleteFiles ?? false,
      },
    );
  return { a, drivers, manager, held, refused, test, reported, resolved, moved, learned };
}

const row = (
  type: string,
  key: string,
  host: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  enabled: true,
  type,
  key,
  name: `${type} ${key}`,
  host,
  ...extra,
});

/**
 * @param w the test world
 * @returns its info lines
 */
const infos = (w: ReturnType<typeof world>): string[] => w.a.logs.filter(l => l.level === "info").map(l => l.msg);

async function seedDevice(a: FakeAdapter, id: string, native: Record<string, unknown> = {}): Promise<void> {
  await a.setForeignObject(`${NS}.${id}`, {
    type: "device",
    common: { name: id },
    native: { type: id.split("-")[0], ...native },
  });
  await a.setForeignObject(`${NS}.${id}.online`, {
    type: "state",
    common: { name: "online", type: "boolean", role: "indicator.reachable", read: true, write: false },
    native: {},
  });
  await a.setState(`${id}.online`, { val: true, ack: true });
  await a.setState(`${id}.error`, { val: "", ack: true });
}

describe("ProgramManager — start", () => {
  it("keeps the account of a My.JDownloader program out of its device, also one an earlier version stored", async () => {
    const w = world({});
    await seedDevice(w.a, "jdownloader-2222", { address: "me@example.com/Office" });
    const m = new ProgramManager(
      {
        adapter: w.a,
        timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
        find: () => ({
          type: "jdownloader-cloud",
          needs: [],
          create: (): ProgramDriver => ({
            type: "jdownloader-cloud",
            capabilities: new Set(),
            extras: [],
            poll: () => new Promise<ProgramSnapshot>(() => undefined),
            command: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }),
        }),
        problems: { report: () => undefined, forget: () => undefined },
        moveDevice: () => Promise.resolve(),
      },
      { intervalMs: 10_000, scope: "all", limit: 0 },
    );
    await m.start([
      {
        id: "jdownloader-2222",
        enabled: true,
        type: "jdownloader-cloud",
        name: "JD",
        username: "me@example.com",
        password: "pw",
        device: "Office",
        deviceId: "bbbb2222",
      },
    ]);
    expect(w.a.objects.get(`${NS}.jdownloader-2222`)?.native).toMatchObject({
      type: "jdownloader-cloud",
      address: null,
    });
  });

  it("stamps every known program offline/Unknown and the adapter disconnected BEFORE the first poll", async () => {
    const w = world({ h1: { pending: true } });
    await seedDevice(w.a, "qbittorrent-nas");
    await w.a.setState("info.connection", { val: true, ack: true });
    await w.a.setState("info.programsOnline", { val: 3, ack: true });
    await w.a.setState("info.programsAllOnline", { val: true, ack: true });
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    expect(w.drivers[0].polls).toBe(1);
    expect(w.a.val("qbittorrent-nas.online")).toBe(false);
    expect(w.a.val("qbittorrent-nas.error")).toBe("Unknown");
    expect(w.a.val("info.connection")).toBe(false);
    expect(w.a.val("info.programsOnline")).toBe(0);
    expect(w.a.val("info.programsAllOnline")).toBe(false);
  });

  it("shows a row that cannot run on its device, gives a type outside the catalog none, and starts no driver", async () => {
    const w = world({});
    await w.manager().start([row("qbittorrent", "a", ""), row("emule", "b", "h")]);
    expect(w.drivers).toHaveLength(0);
    // the reason is the fleet's one word — what is wrong with the card goes to the log and onto the card
    expect(w.a.val("qbittorrent-a.error")).toBe("Unknown");
    expect(w.a.objects.has(`${NS}.emule-b`)).toBe(false);
    expect(w.a.val("emule-b.error")).toBeUndefined();
    const warned = w.a.logs.filter(l => l.level === "warn").map(l => l.msg);
    expect(warned.some(m => m.startsWith("qbittorrent-a: host missing"))).toBe(true);
    expect(warned.some(m => m.startsWith("emule-b: unknown program type: emule"))).toBe(true);
    expect(w.a.val("info.programsTotal")).toBe(2);
  });

  it("removes the device of a retired program and says once what takes its place", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h4: { snapshot: snap(0) } });
    await seedDevice(w.a, "flood-nas");
    await seedDevice(w.a, "flood-old");
    const rows = [
      row("flood", "nas", "h2"),
      row("flood", "old", "h3", { enabled: false }),
      row("qbittorrent", "a", "h1"),
    ];
    const m = w.manager();
    await m.start(rows);
    await flush();
    // a card change of another program says nothing about it again
    await m.apply([...rows, row("sabnzbd", "b", "h4")]);
    await flush();
    expect([...w.a.objects.keys()].filter(id => id.startsWith(`${NS}.flood`))).toEqual([]);
    expect(w.drivers.map(d => d.type)).toEqual(["qbittorrent", "sabnzbd"]);
    expect(w.a.logs.filter(l => l.level === "warn").map(l => l.msg)).toEqual(
      ["flood-nas", "flood-old"].map(
        id =>
          `${id}: Flood loads nothing itself and is no longer supported — add the program behind it (rTorrent, qBittorrent, Transmission, Deluge) and delete this card`,
      ),
    );
    expect(infos(w)).toContain("1 program(s) asked: qbittorrent-a");
    expect(w.a.val("info.programsTotal")).toBe(2);
  });

  it("deletes the card of a retired program without touching the others", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("flood", "nas", "h2"), row("qbittorrent", "a", "h1")]);
    await flush();
    await m.apply([row("qbittorrent", "a", "h1")]);
    expect(infos(w)).toContain("flood-nas: deleted — removed 0 datapoint(s)");
    expect(w.drivers).toHaveLength(1);
    expect(w.a.val("qbittorrent-a.online")).toBe(true);
  });

  it("gives each program's device its pictogram as an inline data URI", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    expect(String(w.a.objects.get(`${NS}.qbittorrent-nas`)?.common.icon)).toMatch(/^data:image\/svg\+xml;base64,/);
  });

  it("deletes the device of a program that is no longer configured", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    await seedDevice(w.a, "sabnzbd-old");
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    expect(w.a.objects.has(`${NS}.sabnzbd-old`)).toBe(false);
    expect(w.a.objects.has(`${NS}.sabnzbd-old.online`)).toBe(false);
    expect(w.a.objects.has(`${NS}.qbittorrent-nas`)).toBe(true);
  });

  it("runs a program under its old id while its move is open, and leaves what stands under the new one as it is", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    w.held.add("qbittorrent-nas", "qbittorrent-h1");
    await seedDevice(w.a, "qbittorrent-nas");
    await seedDevice(w.a, "qbittorrent-h1");
    const part = (): unknown => structuredClone([...w.a.objects].filter(([id]) => id.includes("qbittorrent-h1")));
    const before = part();
    const writes = w.a.writeLog.length;
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    await flush();
    expect(part()).toEqual(before);
    expect(w.a.writeLog.slice(writes).filter(e => e.id.includes("qbittorrent-h1"))).toEqual([]);
    expect(w.a.val("qbittorrent-nas.online")).toBe(true);
    expect(w.drivers).toHaveLength(1);
  });

  it("keeps the device of a disabled program, offline and Unknown, and does not count it", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    await seedDevice(w.a, "sabnzbd-off");
    await w.manager().start([row("sabnzbd", "off", "h9", { enabled: false }), row("qbittorrent", "nas", "h1")]);
    await flush();
    expect(w.a.objects.has(`${NS}.sabnzbd-off`)).toBe(true);
    expect(w.a.val("sabnzbd-off.online")).toBe(false);
    expect(w.a.val("sabnzbd-off.error")).toBe("Unknown");
    expect(w.a.val("info.programsTotal")).toBe(1);
    expect(w.a.val("info.programsAllOnline")).toBe(true);
    // a switched-off program is no row that cannot run — no warning about it
    expect(w.a.logs.filter(l => l.level === "warn" && l.msg.startsWith("sabnzbd-off"))).toEqual([]);
  });

  it("treats only top-level devices as programs and stamps no value into a missing object", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    await w.a.extendObject("qbittorrent-nas.child", { type: "device", common: { name: "child" }, native: {} });
    await w.a.setForeignObject(`${NS}.sabnzbd-old`, { type: "device", common: { name: "old" }, native: {} });
    await w.a.setForeignObject(`${NS}.summary`, { type: "channel", common: { name: "summary" }, native: {} });
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    expect(w.a.objects.has(`${NS}.qbittorrent-nas.child`)).toBe(true);
    expect(w.a.orphanWrites.filter(id => id.includes("sabnzbd-old"))).toEqual([]);
    // a device without a program type is not the adapter's — it stays
    expect(w.a.objects.has(`${NS}.sabnzbd-old`)).toBe(true);
    expect(w.a.objects.has(`${NS}.summary`)).toBe(true);
  });

  it("stamps nothing into a program device that has no online datapoint", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    await w.a.setForeignObject(`${NS}.qbittorrent-bare`, {
      type: "device",
      common: { name: "bare" },
      native: { type: "qbittorrent" },
    });
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    expect(w.a.orphanWrites.filter(id => id.includes("qbittorrent-bare"))).toEqual([]);
  });

  it("writes the summary one poll after the other — the last value written is the current one, none twice", async () => {
    const a = new FakeAdapter(NS);
    // polls that end together, and a database that answers each write at its own pace: two summaries would otherwise
    // interleave and the older one could be written last
    const gate: { open: () => void; ready: Promise<void> } = { open: () => undefined, ready: Promise.resolve() };
    gate.ready = new Promise<void>(resolve => (gate.open = resolve));
    const setState = a.setState.bind(a);
    let calls = 0;
    const known = new KnownStates({
      namespace: NS,
      getStates: () => Promise.resolve({}),
      setState: async (id, st) => {
        for (let n = (calls++ * 7) % 5; n >= 0; n--) {
          await new Promise(resolve => setImmediate(resolve));
        }
        return setState(id, st);
      },
    });
    a.setStateChanged = (id, st) => known.put(id, st);
    const speed: Record<string, number> = { h1: 1_000_000, h2: 2_000_000, h3: 4_000_000 };
    const m = new ProgramManager(
      {
        adapter: a,
        timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
        find: () => ({
          type: "qbittorrent",
          needs: ["host"],
          create: (cfg: ProgramConfig): ProgramDriver => ({
            type: "qbittorrent",
            capabilities: new Set(),
            extras: [],
            poll: async () => {
              await gate.ready;
              return snap(speed[cfg.host]);
            },
            command: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }),
        }),
        problems: { report: () => undefined, forget: () => undefined },
        moveDevice: () => Promise.resolve(),
      },
      { intervalMs: 10_000, scope: "all", limit: 0 },
    );
    await m.start([row("qbittorrent", "a", "h1"), row("qbittorrent", "b", "h2"), row("qbittorrent", "c", "h3")]);
    gate.open();
    for (let i = 0; i < 300; i++) {
      await flush();
    }
    const speeds = a.writeLog.filter(l => l.id === "summary.downloadSpeed").map(l => l.val);
    // every poll adds a program: each summary written is larger than the one before, none comes back stale
    expect(speeds[0]).toBeNull();
    const sums = speeds.slice(1) as number[];
    expect(sums).toEqual([...new Set(sums)].sort((x, y) => x - y));
    expect(sums.at(-1)).toBe(7);
  });

  it("writes the summary over reachable programs only", async () => {
    const w = world({
      h1: { snapshot: snap(1_000_000, [item("a", "downloading")]) },
      h2: { snapshot: snap(2_000_000, [item("b", "downloading"), item("c", "queued")]) },
      h3: { error: new UnreachableError("down") },
    });
    await w.manager().start([row("qbittorrent", "a", "h1"), row("sabnzbd", "b", "h2"), row("qbittorrent", "c", "h3")]);
    await flush();
    expect(w.a.val("info.connection")).toBe(true);
    expect(w.a.val("info.programsTotal")).toBe(3);
    expect(w.a.val("info.programsOnline")).toBe(2);
    expect(w.a.val("info.programsAllOnline")).toBe(false);
    expect(w.a.val("summary.downloadSpeed")).toBe(3);
    expect(w.a.val("summary.active")).toBe(2);
    expect(w.a.val("summary.queued")).toBe(1);
  });

  // fleet suites "counterpart gone and back" and "a command nobody answers" (krobi 2026-10-06 17:55): an outage shows
  // only on reachability — the sums keep what the program said last, and a pauseAll no program confirmed stays unconfirmed
  it("changes only reachability when a program goes away, keeps its sums and confirms no pending pauseAll", async () => {
    const gone: { snapshot?: ProgramSnapshot; error?: Error } = {
      snapshot: snap(2_000_000, [item("b", "downloading"), item("c", "queued")]),
    };
    const w = world({ h1: { snapshot: snap(1_000_000, [item("a", "downloading")]) }, h2: gone as Behaviour });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1"), row("qbittorrent", "b", "h2")]);
    await flush();
    expect(w.a.val("summary.active")).toBe(2);
    await w.a.setState("summary.pauseAll", { val: true, ack: false });
    gone.error = new UnreachableError("down");
    const from = w.a.writeLog.length;
    await m.onUserWrite("qbittorrent-b.paused", true);
    await flush();
    expect(w.a.writeLog.slice(from).map(l => l.id.replace(`${NS}.`, ""))).toEqual([
      "qbittorrent-b.online",
      "info.programsOnline",
      "info.programsAllOnline",
    ]);
    expect(w.a.val("summary.active")).toBe(2);
    expect(w.a.val("summary.queued")).toBe(1);
    expect(w.a.val("summary.downloadSpeed")).toBe(3);
    expect(w.a.states.get(`${NS}.summary.pauseAll`)).toMatchObject({ val: true, ack: false });
  });

  it("reports a rejected login once as an actionable problem", async () => {
    const w = world({ h1: { error: new AuthError("401") } });
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    await flush();
    expect(w.reported).toEqual(["auth:qbittorrent-nas"]);
  });

  it("never builds a device under an id that belongs to the instance itself", async () => {
    const w = world({});
    await w.manager().start([row("emule", "", "h", { id: "summary" })]);
    expect(w.a.objects.has(`${NS}.summary`)).toBe(false);
    expect(w.a.logs.some(l => l.level === "warn" && l.msg.startsWith("summary:"))).toBe(true);
  });

  it("hands the id My.JDownloader names on to the adapter", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    await w.manager().start([row("qbittorrent", "nas", "h1")]);
    await flush();
    expect(w.learned).toEqual([["qbittorrent-nas", "id-of-h1"]]);
  });
});

describe("ProgramManager — apply (changed rows while running)", () => {
  it("starts a new program, removes a deleted one with its device, and leaves an unchanged one running", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) }, h3: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1"), row("qbittorrent", "b", "h2")]);
    await flush();
    const [first, second] = w.drivers;
    await m.apply([row("qbittorrent", "a", "h1"), row("sabnzbd", "c", "h3")]);
    await flush();
    expect(first.closed).toBe(false);
    expect(second.closed).toBe(true);
    expect(w.a.objects.has(`${NS}.qbittorrent-b`)).toBe(false);
    expect(w.a.objects.has(`${NS}.sabnzbd-c`)).toBe(true);
    expect(w.drivers).toHaveLength(3);
    expect(w.drivers[2].polls).toBeGreaterThan(0);
    expect(w.a.val("info.programsTotal")).toBe(2);
  });

  it("starts a changed program anew and forgets its rejected login", async () => {
    const w = world({ h1: { error: new AuthError("401") }, h9: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await m.apply([row("qbittorrent", "a", "h9")]);
    await flush();
    expect(w.drivers[0].closed).toBe(true);
    expect(w.drivers[1].cfg.host).toBe("h9");
    expect(w.resolved).toContain("auth:qbittorrent-a");
    expect(w.a.val("qbittorrent-a.online")).toBe(true);
  });

  it("switches a program off: its device stays, offline and Unknown", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await m.apply([row("qbittorrent", "a", "h1", { enabled: false })]);
    expect(w.drivers[0].closed).toBe(true);
    expect(w.a.objects.has(`${NS}.qbittorrent-a`)).toBe(true);
    expect(w.a.val("qbittorrent-a.online")).toBe(false);
    expect(w.a.val("qbittorrent-a.error")).toBe("Unknown");
  });

  it("moves the device of a program whose id changed before it starts under the new id", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1", { id: "qbittorrent-old" })]);
    await flush();
    await m.apply(
      [row("qbittorrent", "a", "h1", { id: "qbittorrent-new" })],
      new Map([["qbittorrent-old", "qbittorrent-new"]]),
    );
    await flush();
    expect(w.moved).toEqual([["qbittorrent-old", "qbittorrent-new"]]);
    expect(w.drivers[0].closed).toBe(true);
    expect(w.a.objects.has(`${NS}.qbittorrent-old`)).toBe(false);
    expect(w.a.val("qbittorrent-new.online")).toBe(true);
  });

  it("runs a program on under its old id when its device could not move, and names it to the caller", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1", { id: "qbittorrent-old" })]);
    await flush();
    w.refused.add("qbittorrent-old");
    const stayed = await m.apply(
      [row("qbittorrent", "a", "h1", { id: "qbittorrent-new" })],
      new Map([["qbittorrent-old", "qbittorrent-new"]]),
    );
    await flush();
    expect([...(stayed ?? [])]).toEqual(["qbittorrent-old"]);
    expect(w.a.objects.has(`${NS}.qbittorrent-new`)).toBe(false);
    expect(w.a.objects.has(`${NS}.qbittorrent-old.online`)).toBe(true);
    expect(w.drivers.map(d => [d.closed, d.polls])).toEqual([
      [true, 1],
      [false, 1],
    ]);
    // the card changed nothing the user has to hear about
    expect(w.a.logs.filter(l => l.level === "info" && l.msg.startsWith("qbittorrent-"))).toEqual([]);
  });

  it("tells the caller nothing of moves it no longer made after a stop", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1", { id: "qbittorrent-old" })]);
    await m.stop();
    const moves = new Map([["qbittorrent-old", "qbittorrent-new"]]);
    expect(await m.apply([row("qbittorrent", "a", "h1", { id: "qbittorrent-new" })], moves)).toBeUndefined();
    expect(w.moved).toEqual([]);
  });

  it("leaves the device of a deleted card in place while its move is open — the next start removes it", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    w.held.add("qbittorrent-a", "qbittorrent-h1");
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await m.apply([]);
    expect(w.drivers[0].closed).toBe(true);
    expect(w.a.objects.has(`${NS}.qbittorrent-a.online`)).toBe(true);
    expect(w.a.logs.filter(l => l.level === "info").map(l => l.msg)).toContain(
      "qbittorrent-a: deleted — its move to a new id is not complete, the next start removes its datapoints",
    );
  });

  it("waits for a poll under way before the device goes — nothing writes into it afterwards", async () => {
    let release: (s: ProgramSnapshot) => void = () => undefined;
    const w = world({});
    const m = new ProgramManager(
      {
        adapter: w.a,
        timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
        find: () => ({
          type: "qbittorrent",
          needs: ["host"],
          create: (): ProgramDriver => ({
            type: "qbittorrent",
            capabilities: new Set(),
            extras: [],
            poll: () => new Promise<ProgramSnapshot>(r => (release = r)),
            command: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }),
        }),
        problems: { report: () => undefined, forget: () => undefined },
        moveDevice: () => Promise.resolve(),
      },
      { intervalMs: 10_000, scope: "all", limit: 0 },
    );
    await m.start([row("qbittorrent", "a", "h1")]);
    const applied = m.apply([]);
    await flush();
    release(snap(0, [item("x", "downloading")]));
    await applied;
    await flush();
    expect([...w.a.objects.keys()].filter(id => id.includes("qbittorrent-a"))).toEqual([]);
    expect(w.a.orphanWrites.filter(id => id.includes("qbittorrent-a"))).toEqual([]);
  });

  it("takes changes one after the other", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([]);
    await Promise.all([m.apply([row("qbittorrent", "a", "h1")]), m.apply([row("qbittorrent", "a", "h2")])]);
    await flush();
    expect(w.drivers.map(d => [d.cfg.host, d.closed])).toEqual([
      ["h1", true],
      ["h2", false],
    ]);
  });
});

describe("ProgramManager — poll interval", () => {
  it("never polls a program faster than its driver allows (My.JDownloader: 30 s)", async () => {
    const a = new FakeAdapter(NS);
    const delays: number[] = [];
    const m = new ProgramManager(
      {
        adapter: a,
        timers: {
          setTimeout: (_cb, ms) => {
            delays.push(ms);
            return undefined;
          },
          clearTimeout: () => undefined,
        },
        find: () => ({
          type: "jdownloader-cloud",
          needs: ["host"],
          create: (): ProgramDriver => ({
            type: "jdownloader-cloud",
            minIntervalMs: 30_000,
            capabilities: new Set(),
            extras: [],
            poll: () => Promise.resolve(snap(0)),
            command: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }),
        }),
        problems: { report: () => undefined, forget: () => undefined },
        moveDevice: () => Promise.resolve(),
      },
      { intervalMs: 10_000, scope: "all", limit: 0 },
    );
    await m.start([row("jdownloader-cloud", "c", "h")]);
    await flush();
    expect(delays).toContain(30_000);
    expect(delays).not.toContain(10_000);
  });
});

describe("ProgramManager — user writes", () => {
  it("pause all reaches only reachable programs and says how many", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) }, h3: { error: new UnreachableError("x") } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1"), row("sabnzbd", "b", "h2"), row("qbittorrent", "c", "h3")]);
    await flush();
    await m.onUserWrite("summary.pauseAll", true);
    expect(w.drivers.map(d => d.commands)).toEqual([[{ kind: "pauseAll" }], [{ kind: "pauseAll" }], []]);
    const info = w.a.logs.filter(l => l.level === "info").map(l => l.msg);
    expect(info).toContain("pause all: paused 2 of 3 program(s) — not reachable: qbittorrent-c");
  });

  it("names a program that refused the pause apart from one that is not reachable", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) }, h3: { error: new UnreachableError("x") } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1"), row("qbittorrent", "b", "h2"), row("qbittorrent", "c", "h3")]);
    await flush();
    w.drivers[1].command = (): Promise<void> => Promise.reject(new ProtocolError("refused"));
    await m.onUserWrite("summary.pauseAll", true);
    const info = w.a.logs.filter(l => l.level === "info").map(l => l.msg);
    expect(info).toContain(
      "pause all: paused 1 of 3 program(s) — not reachable: qbittorrent-c — refused: qbittorrent-b",
    );
  });

  it("resume all resumes, and pause all leaves programs without a pause alone", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) } }, { h2: ["add"] });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1"), row("sabnzbd", "b", "h2")]);
    await flush();
    await m.onUserWrite("summary.pauseAll", false);
    expect(w.drivers.map(d => d.commands)).toEqual([[{ kind: "resumeAll" }], []]);
  });

  it("sets a value the user wrote back when the program did not follow (final review M1)", async () => {
    const w = world({ h1: { snapshot: snap(0, [item("aaaa11112222", "downloading")]) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "nas", "h1")]);
    await flush();
    await w.a.setState("qbittorrent-nas.downloads.11112222.paused", { val: true, ack: false });
    await m.onUserWrite("qbittorrent-nas.downloads.11112222.paused", true);
    await flush();
    expect(w.a.states.get(`${NS}.qbittorrent-nas.downloads.11112222.paused`)).toMatchObject({ val: false, ack: true });
  });

  it("says on info what a changed tree setting took out at the start — later removals are routine (debug)", async () => {
    const b = { snapshot: snap(0, [item("c1", "completed"), item("c2", "completed"), item("d1", "downloading")]) };
    const w = world({ h1: b });
    const before = w.manager();
    await before.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await before.stop();
    const m = w.manager({ scope: "withoutCompleted" });
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    const line = "qbittorrent-a: removed 2 download(s) from the object tree (tree settings)";
    expect(w.a.logs.filter(l => l.level === "info").map(l => l.msg)).toContain(line);
    b.snapshot = snap(0, [item("d1", "completed")]);
    await m.onUserWrite("qbittorrent-a.paused", true);
    await flush();
    const later = "qbittorrent-a: removed 1 download(s) from the object tree (tree settings)";
    expect(w.a.logs.filter(l => l.msg === later).map(l => l.level)).toEqual(["debug"]);
  });

  it("keeps the start's info line for the first sync that succeeds, also after a failed first poll", async () => {
    const b: { snapshot?: ProgramSnapshot; error?: Error } = {
      snapshot: snap(0, [item("c1", "completed"), item("d1", "downloading")]),
    };
    const w = world({ h1: b as Behaviour });
    const before = w.manager();
    await before.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await before.stop();
    b.error = new UnreachableError("down");
    const m = w.manager({ scope: "withoutCompleted" });
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    delete b.error;
    await m.onUserWrite("qbittorrent-a.paused", true);
    await flush();
    const line = "qbittorrent-a: removed 1 download(s) from the object tree (tree settings)";
    expect(w.a.logs.filter(l => l.msg === line).map(l => l.level)).toEqual(["info"]);
  });

  it("hands scope and limit to the tree", async () => {
    const items = [item("q1", "queued"), item("q2", "queued"), item("q3", "queued"), item("c1", "completed")];
    const w = world({ h1: { snapshot: snap(0, items) } });
    await w.manager({ scope: "unfinished", limit: 2 }).start([row("qbittorrent", "a", "h1")]);
    await flush();
    const channels = [...w.a.objects]
      .filter(([id, o]) => o.type === "channel" && id.includes(".downloads."))
      .map(([, o]) => o);
    expect(channels).toHaveLength(2);
    expect(channels.map(o => o.native.key)).not.toContain("c1");
  });

  it("says so when no configured program can pause", async () => {
    const w = world({ h1: { snapshot: snap(0) } }, { h1: ["add"] });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await m.onUserWrite("summary.pauseAll", true);
    expect(w.a.logs.map(l => l.msg)).toContain("pause all: no configured program can pause");
  });

  it("puts the last of several finishes and failures of one poll into the summary", async () => {
    const b = { snapshot: snap(0, [item("k1", "downloading"), item("k2", "downloading"), item("k3", "queued")]) };
    b.snapshot.items.push(item("k4", "queued"));
    const w = world({ h1: b });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    b.snapshot = snap(0, [
      item("k1", "completed"),
      item("k2", "completed"),
      item("k3", "failed"),
      item("k4", "failed"),
    ]);
    await m.onUserWrite("qbittorrent-a.paused", true);
    await flush();
    expect(w.a.val("summary.last.finished")).toBe("name-k2");
    expect(w.a.val("summary.last.failed")).toBe("name-k4");
    // no value outside a channel `last` names a download that ended
    const naming = [...w.a.states.keys()].filter(id => /^name-k\d$/.test(String(w.a.val(id.slice(`${NS}.`.length)))));
    expect(naming.sort()).toEqual(
      ["qbittorrent-a", "summary"].flatMap(at => [`${NS}.${at}.last.failed`, `${NS}.${at}.last.finished`]),
    );
  });

  describe("what finished while nobody asked", () => {
    const done = (name: string, finishedMs: number): DownloadItem => ({
      ...item(name, "completed"),
      name,
      finishedMs,
    });
    /**
     * Starts one program per finish, each with a finish older than its download, and lets them answer in this order.
     *
     * @param finishes name and time of the download each program finished meanwhile
     * @param held the summary's last finish from before the stop
     * @returns the world and what the start wrote into the summary's last finish
     */
    const startWith = async (
      finishes: [string, number][],
      held?: [string, number],
    ): Promise<{
      w: ReturnType<typeof world>;
      m: ProgramManager;
      b: { snapshot: ProgramSnapshot }[];
      news: () => unknown[];
    }> => {
      const b = finishes.map(([name, at]) => ({ snapshot: snap(0, [done(name, at)]) }));
      const w = world(Object.fromEntries(b.map((x, i) => [`h${i}`, x])));
      const news = (): unknown[] =>
        w.a.writeLog
          .filter(x => x.id.startsWith("summary.last."))
          .map(x => [x.id.slice("summary.last.".length), x.val]);
      for (let i = 0; i < finishes.length; i++) {
        await w.a.setState(`qbittorrent-p${i}.last.finishedTime`, { val: 1, ack: true });
      }
      if (held) {
        await w.a.setState("summary.last.finished", { val: held[0], ack: true });
        await w.a.setState("summary.last.finishedTime", { val: held[1], ack: true });
        w.a.writeLog.length = 0;
      }
      const m = w.manager();
      await m.start(finishes.map((_, i) => row("qbittorrent", `p${i}`, `h${i}`)));
      await flush();
      return { w, m, b, news };
    };

    it("is the newest of all programs, whichever answers last", async () => {
      for (const order of [
        [
          ["new", 9000],
          ["old", 5000],
        ],
        [
          ["old", 5000],
          ["new", 9000],
        ],
      ] as [string, number][][]) {
        const { w } = await startWith(order);
        expect([w.a.val("summary.last.finished"), w.a.val("summary.last.finishedTime")]).toEqual(["new", 9000]);
      }
    });

    it("is written once when two programs report the same download", async () => {
      const { news } = await startWith([
        ["same", 5000],
        ["same", 5000],
      ]);
      expect(news()).toEqual([
        ["finished", "same"],
        ["finishedTime", 5000],
      ]);
    });

    it("names a download two programs finished one after the other once, with the later time", async () => {
      const { news } = await startWith([
        ["same", 5000],
        ["same", 9000],
      ]);
      expect(news()).toEqual([
        ["finished", "same"],
        ["finishedTime", 5000],
        ["finishedTime", 9000],
      ]);
    });

    it("is written again when it has the name of the last finish before the stop", async () => {
      const { news } = await startWith([["same", 9000]], ["same", 5000]);
      expect(news()).toEqual([
        ["finished", "same"],
        ["finishedTime", 9000],
      ]);
    });

    it("does not replace a newer finish from before the stop", async () => {
      const { news } = await startWith([["old", 5000]], ["new", 9000]);
      expect(news()).toEqual([]);
    });

    it("is no older finish of a program switched on by its card", async () => {
      const w = world({
        h0: { snapshot: snap(0, [done("new", 9000)]) },
        h1: { snapshot: snap(0, [done("old", 5000)]) },
      });
      await seedDevice(w.a, "qbittorrent-p1");
      await w.a.setState("qbittorrent-p0.last.finishedTime", { val: 1, ack: true });
      await w.a.setState("qbittorrent-p1.last.finishedTime", { val: 1, ack: true });
      const m = w.manager();
      await m.start([row("qbittorrent", "p0", "h0"), row("qbittorrent", "p1", "h1", { enabled: false })]);
      await flush();
      expect(w.a.val("summary.last.finished")).toBe("new");
      await m.apply([row("qbittorrent", "p0", "h0"), row("qbittorrent", "p1", "h1")]);
      await flush();
      expect(w.a.val("qbittorrent-p1.last.finished")).toBe("old");
      expect([w.a.val("summary.last.finished"), w.a.val("summary.last.finishedTime")]).toEqual(["new", 9000]);
    });

    it("is written with its name when a program switched on later finished a newer download of the same name", async () => {
      const w = world({
        h0: { snapshot: snap(0, [done("same", 5000)]) },
        h1: { snapshot: snap(0, [done("same", 9000)]) },
      });
      await seedDevice(w.a, "qbittorrent-p1");
      await w.a.setState("qbittorrent-p0.last.finishedTime", { val: 1, ack: true });
      await w.a.setState("qbittorrent-p1.last.finishedTime", { val: 1, ack: true });
      const m = w.manager();
      await m.start([row("qbittorrent", "p0", "h0"), row("qbittorrent", "p1", "h1", { enabled: false })]);
      await flush();
      w.a.writeLog.length = 0;
      await m.apply([row("qbittorrent", "p0", "h0"), row("qbittorrent", "p1", "h1")]);
      await flush();
      expect(w.a.writeLog.filter(x => x.id.startsWith("summary.last.")).map(x => x.val)).toEqual(["same", 9000]);
    });

    it("is written once when a program moved before its first answer and reports the same download as another", async () => {
      const w = world({
        h0: { snapshot: snap(0, [done("same", 5000)]) },
        h1: { error: new UnreachableError("down") },
        h2: { snapshot: snap(0, [done("same", 5000)]) },
      });
      await w.a.setState("qbittorrent-p0.last.finishedTime", { val: 1, ack: true });
      await w.a.setState("qbittorrent-p2.last.finishedTime", { val: 1, ack: true });
      const m = w.manager();
      await m.start([row("qbittorrent", "p0", "h0"), row("qbittorrent", "p1", "h1")]);
      await flush();
      await m.apply(
        [row("qbittorrent", "p0", "h0"), row("qbittorrent", "p2", "h2")],
        new Map([["qbittorrent-p1", "qbittorrent-p2"]]),
        false,
      );
      await flush();
      expect(w.a.val("qbittorrent-p2.last.finished")).toBe("same");
      expect(w.a.writeLog.filter(x => x.id.startsWith("summary.last.")).map(x => x.val)).toEqual(["same", 5000]);
    });

    it("is no measure for later: each finish the running adapter sees is written, with name and time together", async () => {
      const { w, m, b, news } = await startWith([
        ["first", 9000],
        ["first", 9000],
      ]);
      w.a.writeLog.length = 0;
      b[0].snapshot = snap(0, [done("first", 9000), done("same", 8000)]);
      b[1].snapshot = snap(0, [done("first", 9000), done("same", 8500)]);
      await Promise.all([m.onUserWrite("qbittorrent-p0.paused", true), m.onUserWrite("qbittorrent-p1.paused", true)]);
      await flush();
      expect(news()).toEqual([
        ["finished", "same"],
        ["finishedTime", 8000],
        ["finished", "same"],
        ["finishedTime", 8500],
      ]);
    });
  });

  it("writes no summary for a poll that ends after stop", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    // the first poll hangs in its tree write; stop then hangs in marking the program offline — the poll ends
    // while the manager still holds its runner
    let openPoll: () => void = () => undefined;
    let openStop: () => void = () => undefined;
    const pollGate = new Promise<void>(resolve => (openPoll = resolve));
    const stopGate = new Promise<void>(resolve => (openStop = resolve));
    let stopArmed = false;
    const plain = w.a.setStateChanged.bind(w.a);
    w.a.setStateChanged = (id, st) => {
      if (id.endsWith(".version")) {
        return pollGate.then(() => plain(id, st));
      }
      if (stopArmed && id.endsWith(".online") && st.val === false) {
        return stopGate.then(() => plain(id, st));
      }
      return plain(id, st);
    };
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    stopArmed = true;
    const stopping = m.stop();
    await flush();
    const from = w.a.writeLog.length;
    openPoll();
    await flush();
    openStop();
    await stopping;
    await flush();
    expect(w.a.writeLog.slice(from).filter(x => x.id === "info.connection" && x.val === true)).toEqual([]);
  });

  it("confirms a button with ack after the command, leaves a switch to the next poll (D9: the button falls back to false)", async () => {
    const w = world({ h1: { snapshot: snap(0, [item("aaaa11112222", "downloading")]) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "nas", "h1")]);
    await flush();
    await w.a.setState("qbittorrent-nas.downloads.11112222.remove", { val: true, ack: false });
    await m.onUserWrite("qbittorrent-nas.downloads.11112222.remove", true);
    expect(w.drivers[0].commands).toContainEqual({ kind: "remove", key: "aaaa11112222", deleteFiles: false });
    expect(w.a.states.get(`${NS}.qbittorrent-nas.downloads.11112222.remove`)).toMatchObject({ val: false, ack: true });

    await w.a.setState("qbittorrent-nas.paused", { val: true, ack: false });
    await m.onUserWrite("qbittorrent-nas.paused", true);
    expect(w.drivers[0].commands).toContainEqual({ kind: "pauseAll" });
    expect(w.a.states.get(`${NS}.qbittorrent-nas.paused`)?.ack).toBe(false);
  });

  it("sends the pause of a whole program as one command, and its end as one", async () => {
    const w = world({ h1: { snapshot: snap(0, [item("a", "downloading"), item("b", "downloading")]) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "nas", "h1")]);
    await flush();
    await m.onUserWrite("qbittorrent-nas.paused", true);
    expect(w.drivers[0].commands).toEqual([{ kind: "pauseAll" }]);
    await m.onUserWrite("qbittorrent-nas.paused", false);
    expect(w.drivers[0].commands).toEqual([{ kind: "pauseAll" }, { kind: "resumeAll" }]);
  });

  it("empties add after sending it, and never logs a secret of the link", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "nas", "h1")]);
    await flush();
    await m.onUserWrite("qbittorrent-nas.add", "https://u:secret@host/file?apikey=abc");
    expect(w.drivers[0].commands).toContainEqual({ kind: "add", url: "https://u:secret@host/file?apikey=abc" });
    expect(w.a.states.get(`${NS}.qbittorrent-nas.add`)).toMatchObject({ val: "", ack: true });
    expect(w.a.logs.map(l => l.msg).join("\n")).not.toContain("secret");
  });

  it("lets a new link wait in a paused program — unless the instance setting says a link resumes it", async () => {
    const link = "https://host/file.iso";
    const sent = async (addResumes: boolean, paused: boolean, caps?: Capability[]): Promise<Command[]> => {
      const w = world({ h1: { snapshot: snap(0, [], paused) } }, caps ? { h1: caps } : {});
      const m = w.manager({ addResumes });
      await m.start([row("qbittorrent", "nas", "h1")]);
      await flush();
      await m.onUserWrite("qbittorrent-nas.add", link);
      return w.drivers[0].commands;
    };
    expect(await sent(false, true)).toEqual([{ kind: "add", url: link }]);
    expect(await sent(true, true)).toEqual([{ kind: "resumeAll" }, { kind: "add", url: link }]);
    expect(await sent(true, false)).toEqual([{ kind: "add", url: link }]);
    expect(await sent(true, true, ["add"])).toEqual([{ kind: "add", url: link }]);
  });

  it("says in the add line that the link resumed the program", async () => {
    const w = world({ h1: { snapshot: snap(0, [], true) } });
    const m = w.manager({ addResumes: true });
    await m.start([row("qbittorrent", "nas", "h1")]);
    await flush();
    await m.onUserWrite("qbittorrent-nas.add", "https://host/file.iso");
    expect(w.a.logs.map(l => l.msg)).toContain("qbittorrent-nas: added https://host/file.iso — resumed the program");
  });

  it("deletes a download's files on removal exactly when the general switch or the card's own choice says so", async () => {
    const sent = async (general: boolean, own: boolean): Promise<Command[]> => {
      const w = world({ h1: { snapshot: snap(0, [item("aaaa11112222", "completed")]) } });
      const m = w.manager({ deleteFiles: general });
      await m.start([row("qbittorrent", "nas", "h1", { deleteFiles: own })]);
      await flush();
      await m.onUserWrite("qbittorrent-nas.downloads.11112222.remove", true);
      return w.drivers[0].commands;
    };
    const remove = (deleteFiles: boolean): Command => ({ kind: "remove", key: "aaaa11112222", deleteFiles });
    expect(await sent(false, false)).toEqual([remove(false)]);
    expect(await sent(false, true)).toEqual([remove(true)]);
    expect(await sent(true, false)).toEqual([remove(true)]);
  });

  it("says that a removal waits for the program, lets the button fall back, and says when it is done", async () => {
    const b = { snapshot: snap(0, [item("aaaa11112222", "postprocessing")]) };
    const w = world({ h1: b });
    const m = w.manager();
    await m.start([row("qbittorrent", "nas", "h1")]);
    await flush();
    const said = (): string[] => infos(w).filter(l => l.includes("name-aaaa11112222"));
    const remove = "qbittorrent-nas.downloads.11112222.remove";
    const press = async (): Promise<void> => {
      await w.a.setState(remove, { val: true, ack: false });
      await m.onUserWrite(remove, true);
      await flush();
      expect(w.a.states.get(`${NS}.${remove}`)).toMatchObject({ val: false, ack: true });
    };
    w.drivers[0].removable = () => "waits";
    await press();
    const waits =
      'qbittorrent-nas: "name-aaaa11112222" is removed as soon as the program has finished processing the download';
    expect([said(), w.drivers[0].commands]).toEqual([[waits], []]);
    // a second press changes nothing and says nothing
    const lines = infos(w);
    await press();
    expect(infos(w)).toEqual(lines);
    expect(w.drivers[0].commands).toEqual([]);
    // the switch at the press decides on the files, not the one of the moment the program is through
    await m.apply([row("qbittorrent", "nas", "h1", { deleteFiles: true })]);
    expect(w.drivers).toHaveLength(1);
    w.drivers[0].removable = () => "now";
    b.snapshot = snap(0, [item("aaaa11112222", "completed")]);
    // a card change polls the program
    await m.apply([row("qbittorrent", "nas", "h1", { deleteFiles: false })]);
    await m.apply([row("qbittorrent", "nas", "h1", { deleteFiles: true })]);
    await flush();
    expect(w.drivers[0].commands).toEqual([{ kind: "remove", key: "aaaa11112222", deleteFiles: false }]);
    expect(said()).toEqual([waits, `qbittorrent-nas: removed "name-aaaa11112222" from the program's list`]);
  });

  it("takes a card's new choice over at the next removal, without starting its program anew", async () => {
    const w = world({ h1: { snapshot: snap(0, [item("aaaa11112222", "downloading")]) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "nas", "h1", { id: "qbittorrent-nas" })]);
    await flush();
    await m.apply([row("qbittorrent", "nas", "h1", { id: "qbittorrent-nas", deleteFiles: true })]);
    await m.onUserWrite("qbittorrent-nas.downloads.11112222.remove", true);
    expect(w.drivers).toHaveLength(1);
    expect(w.drivers[0].commands).toEqual([{ kind: "remove", key: "aaaa11112222", deleteFiles: true }]);
  });

  it("offers the remove datapoints anew at once when a card's own files switch changes (core decision D-13)", async () => {
    const w = world({ h1: { snapshot: snap(0, [item("aaaa11112222", "downloading")]) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "nas", "h1", { id: "qbittorrent-nas" })]);
    await flush();
    // the program keeps the files of its downloads only
    w.drivers[0].removable = (_key, deleteFiles) => (deleteFiles ? { never: "it deletes no files" } : "now");
    const remove = `${NS}.qbittorrent-nas.downloads.11112222.remove`;
    expect(w.a.objects.has(remove)).toBe(true);
    const polls = w.drivers[0].polls;
    await m.apply([row("qbittorrent", "nas", "h1", { id: "qbittorrent-nas", deleteFiles: true })]);
    await flush();
    expect(w.drivers).toHaveLength(1);
    expect(w.drivers[0].polls).toBe(polls + 1);
    expect(w.a.objects.has(remove)).toBe(false);
    await m.apply([row("qbittorrent", "nas", "h1", { id: "qbittorrent-nas", deleteFiles: false })]);
    await flush();
    expect(w.a.objects.has(remove)).toBe(true);
  });

  it("asks the card's own choice only where the card offers one, and confirms no removal the program refused", async () => {
    const removal = async (
      general: boolean,
      own: boolean,
    ): Promise<{ sent: Command[]; warned: string[]; ack: unknown }> => {
      const w = world({ h1: { snapshot: snap(0, [item("aaaa11112222", "completed")]) } });
      const m = w.manager({ deleteFiles: general });
      await m.start([row("aria2", "nas", "h1", { deleteFiles: own })]);
      await flush();
      // the program's driver refuses a removal it cannot carry out as asked
      w.drivers[0].command = (cmd: Command): Promise<void> => {
        w.drivers[0].commands.push(cmd);
        return cmd.kind === "remove" && cmd.deleteFiles
          ? Promise.reject(new RefusedError("aria2 deletes no files"))
          : Promise.resolve();
      };
      await w.a.setState("aria2-nas.downloads.11112222.remove", { val: true, ack: false });
      await m.onUserWrite("aria2-nas.downloads.11112222.remove", true);
      return {
        sent: w.drivers[0].commands,
        warned: w.a.logs.filter(l => l.level === "warn").map(l => l.msg),
        ack: w.a.states.get(`${NS}.aria2-nas.downloads.11112222.remove`)?.ack,
      };
    };
    // aria2 deletes no files: its card offers no choice, a stored one changes nothing
    expect((await removal(false, true)).sent).toEqual([{ kind: "remove", key: "aaaa11112222", deleteFiles: false }]);
    // the general switch holds for every program — what aria2 cannot do, it refuses
    const refused = await removal(true, false);
    expect(refused.sent).toEqual([{ kind: "remove", key: "aaaa11112222", deleteFiles: true }]);
    expect(refused.ack).toBe(false);
    expect(refused.warned).toEqual([
      'aria2-nas: removed "name-aaaa11112222" from the program\'s list with its files failed — aria2 deletes no files',
    ]);
  });

  it("ignores a write to a program that does not run", async () => {
    const w = world({});
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "")]);
    const before = w.a.logs.length;
    await m.onUserWrite("qbittorrent-a.paused", true);
    expect(w.a.logs.slice(before)).toEqual([]);
  });
});

describe("what a driver remembers", () => {
  it("lies in the program's own device, each kind in its object", async () => {
    const w = world({ a: { snapshot: snap(0, [item("d1", "downloading")]) } });
    await w.manager().start([row("aria2", "a", "a")]);
    const [{ deps }] = w.drivers;
    await deps.pauseStore?.save({ paused: true, keys: ["d1"] });
    await deps.removalStore?.save({ session: "s1", taken: ["d1"], asked: [] });
    expect(w.a.objects.get(`${NS}.aria2-a.paused`)?.native).toMatchObject({ emulatedPause: { keys: ["d1"] } });
    expect(w.a.objects.get(`${NS}.aria2-a.downloads`)?.native).toMatchObject({
      ownRemovals: { session: "s1", taken: ["d1"], asked: [] },
    });
  });
});

describe("objectPauseStore", () => {
  it("keeps the pause state in the native of the paused datapoint, and nothing while that object is missing", async () => {
    const a = new FakeAdapter(NS);
    const store = objectPauseStore(a, `${NS}.qbittorrent-nas.paused`);
    expect(await store.load()).toEqual({ paused: false, keys: [] });
    await store.save({ paused: true, keys: ["h1"] });
    expect(a.objects.has(`${NS}.qbittorrent-nas.paused`)).toBe(false);
    await a.setForeignObject(`${NS}.qbittorrent-nas.paused`, {
      type: "state",
      common: { name: "paused", type: "boolean", role: "switch", read: true, write: true },
      native: { other: 1 },
    });
    await store.save({ paused: true, keys: ["h1", "h2"] });
    expect(a.objects.get(`${NS}.qbittorrent-nas.paused`)?.native).toEqual({
      other: 1,
      emulatedPause: { paused: true, keys: ["h1", "h2"] },
    });
    expect(await objectPauseStore(a, `${NS}.qbittorrent-nas.paused`).load()).toEqual({
      paused: true,
      keys: ["h1", "h2"],
    });
    // what a resume that broke off started already runs on after a restart
    await store.save({ paused: true, keys: ["h2"], started: ["h1"] });
    expect(await objectPauseStore(a, `${NS}.qbittorrent-nas.paused`).load()).toEqual({
      paused: true,
      keys: ["h2"],
      started: ["h1"],
    });
  });
});

describe("ProgramManager — connection test and stop", () => {
  it("asks the program once, closes the test driver and reports version and downloads", async () => {
    const w = world({ h1: { snapshot: snap(0, [item("x", "queued")]) } });
    expect(await w.test(row("qbittorrent", "a", "h1"))).toEqual({
      ok: true,
      version: "1.0",
      downloads: 1,
    });
    expect(w.drivers.map(d => [d.polls, d.closed])).toEqual([[1, true]]);
  });

  it("tells a rejected login, an unreachable program and any other failure apart", async () => {
    const w = world({
      h1: { error: new AuthError("401 Unauthorized") },
      h2: { error: new UnreachableError("ECONNREFUSED") },
      h3: { error: new Error("odd answer") },
    });
    expect(await w.test(row("sabnzbd", "b", "h1"))).toEqual({
      ok: false,
      kind: "auth",
      text: "401 Unauthorized",
    });
    expect(await w.test(row("sabnzbd", "b", "h2"))).toEqual({
      ok: false,
      kind: "unreachable",
      text: "ECONNREFUSED",
    });
    expect(await w.test(row("sabnzbd", "b", "h3"))).toEqual({ ok: false, kind: "other", text: "odd answer" });
    expect(w.drivers.every(d => d.closed)).toBe(true);
  });

  it("reports a row that cannot run without asking anything", async () => {
    const w = world({});
    expect(await w.test(row("qbittorrent", "c", ""))).toEqual({
      ok: false,
      kind: "setup",
      text: "host missing",
    });
    expect(await w.test(row("emule", "c", "h1"))).toEqual({
      ok: false,
      kind: "setup",
      text: "unknown program type: emule",
    });
    expect(await w.test(null)).toEqual({ ok: false, kind: "setup", text: "program type missing" });
    expect(w.drivers).toEqual([]);
  });

  it("tests a switched-off row all the same", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    expect(await w.test(row("qbittorrent", "a", "h1", { enabled: false }))).toMatchObject({
      ok: true,
    });
  });

  it("uses a driver's own quiet check instead of a poll when it has one", async () => {
    const find = (): ProgramEntry => ({
      type: "sabnzbd",
      needs: ["host"],
      create: (): ProgramDriver => ({
        type: "sabnzbd",
        capabilities: new Set(),
        extras: [],
        poll: () => Promise.reject(new Error("must not poll")),
        test: () => Promise.resolve("5.1.3"),
        command: () => Promise.resolve(),
        close: () => Promise.resolve(),
      }),
    });
    const deps = { setTimeout: () => undefined, clearTimeout: () => undefined, log: new FakeAdapter(NS).log };
    expect(await testProgram(row("sabnzbd", "b", "h1"), find, deps)).toEqual({ ok: true, version: "5.1.3" });
  });

  it("stop waits for a change of the rows that is under way — no program starts after it", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => (release = resolve));
    const extend = w.a.extendObject.bind(w.a);
    let holding = true;
    w.a.extendObject = async (id, obj) => {
      if (holding && id.includes("qbittorrent-b")) {
        holding = false;
        await held;
      }
      return extend(id, obj);
    };
    const applying = m.apply([row("qbittorrent", "a", "h1"), row("qbittorrent", "b", "h2")]);
    await vi.waitFor(() => expect(holding).toBe(false));
    const stopping = m.stop();
    release();
    await Promise.all([applying, stopping]);
    expect(w.drivers.every(d => d.closed)).toBe(true);
  });

  it("stop halts every program at once while a change still runs — the program that change builds never asks", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => (release = resolve));
    const extend = w.a.extendObject.bind(w.a);
    let holding = true;
    w.a.extendObject = async (id, obj) => {
      if (holding && id.includes("qbittorrent-b")) {
        holding = false;
        await held;
      }
      return extend(id, obj);
    };
    const applying = m.apply([row("qbittorrent", "a", "h1"), row("qbittorrent", "b", "h2")]);
    await vi.waitFor(() => expect(holding).toBe(false));
    const stopping = m.stop();
    await flush();
    // the change still holds — the running program is stopped already
    expect(w.drivers[0].closed).toBe(true);
    expect(w.a.val("qbittorrent-a.error")).toBe("Unknown");
    release();
    await Promise.all([applying, stopping]);
    await flush();
    expect(w.drivers.length).toBe(2);
    expect(w.drivers[1].polls).toBe(0);
    expect(w.drivers.every(d => d.closed)).toBe(true);
  });

  it("a card change during the start waits for it — one runner per program, none left running (B2)", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => (release = resolve));
    const extend = w.a.extendObject.bind(w.a);
    let holding = true;
    w.a.extendObject = async (id, obj) => {
      if (holding && id.includes("qbittorrent-a")) {
        holding = false;
        await held;
      }
      return extend(id, obj);
    };
    const starting = m.start([row("qbittorrent", "a", "h1")]);
    await vi.waitFor(() => expect(holding).toBe(false));
    const applying = m.apply([row("qbittorrent", "a", "h1", { name: "renamed" })]);
    release();
    await Promise.all([starting, applying]);
    await flush();
    await m.stop();
    expect(w.drivers.length).toBe(2);
    expect(w.drivers.every(d => d.closed)).toBe(true);
  });

  it("starts no program when the adapter stops before its start ran (B2)", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    const starting = m.start([row("qbittorrent", "a", "h1")]);
    const stopping = m.stop();
    await Promise.all([starting, stopping]);
    await flush();
    expect(w.drivers).toEqual([]);
  });

  it("stop closes every driver, marks every program Unknown and the adapter disconnected", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1"), row("sabnzbd", "b", "h2")]);
    await flush();
    expect(w.a.val("info.connection")).toBe(true);
    await m.stop();
    expect(w.drivers.every(d => d.closed)).toBe(true);
    expect(w.a.val("qbittorrent-a.online")).toBe(false);
    expect(w.a.val("sabnzbd-b.error")).toBe("Unknown");
    expect(w.a.val("info.connection")).toBe(false);
    expect(w.a.val("info.programsOnline")).toBe(0);
  });

  it("leaves no stale summary on a stopped adapter (final review M6)", async () => {
    const w = world({ h1: { snapshot: snap(1_000_000, [item("a", "downloading")]) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    expect(w.a.val("summary.active")).toBe(1);
    await m.stop();
    expect(w.a.val("summary.active")).toBe(0);
    expect(w.a.val("summary.downloading")).toBe(false);
    expect(w.a.val("summary.downloadSpeed")).toBeNull();
  });
});

describe("ProgramManager — log lines of the start and of card changes", () => {
  it("names at the start in one info line which programs are asked and which are switched off", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    await w.manager().start([row("qbittorrent", "a", "h1"), row("sabnzbd", "b", "h2", { enabled: false })]);
    await flush();
    expect(infos(w)).toEqual(["1 program(s) asked: qbittorrent-a — switched off: sabnzbd-b"]);
  });

  it("says at the start when no program is configured — and when every program is switched off", async () => {
    expect(startLine([])).toBe("no program configured — add one on the settings page of the instance");
    const w = world({});
    await w.manager().start([row("qbittorrent", "a", "h1", { enabled: false })]);
    expect(infos(w)).toEqual(["0 program(s) asked — switched off: qbittorrent-a"]);
  });

  it("writes the first answer of a program added on its card on info", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h2: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await m.apply([row("qbittorrent", "a", "h1"), row("sabnzbd", "b", "h2")]);
    await flush();
    expect(infos(w)).toContain("sabnzbd-b: answering (SABnzbd 1.0)");
    expect(infos(w).some(l => l.startsWith("qbittorrent-a: answering"))).toBe(false);
  });

  it("writes no answer line when the adapter itself stored the rows (learned My.JDownloader id)", async () => {
    const w = world({ h1: { snapshot: snap(0) }, h9: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await m.apply([row("qbittorrent", "a", "h9")], new Map(), false);
    await flush();
    expect(infos(w).some(l => l.includes("answering"))).toBe(false);
  });

  it("writes no answer line for a program the adapter moved to its new id — the move has its own line", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1", { id: "qbittorrent-old" })]);
    await flush();
    await m.apply(
      [row("qbittorrent", "a", "h1", { id: "qbittorrent-new" })],
      new Map([["qbittorrent-old", "qbittorrent-new"]]),
    );
    await flush();
    expect(infos(w).some(l => l.includes("answering"))).toBe(false);
  });

  it("says on info that a deleted program went and how many datapoints — also for one whose login was rejected", async () => {
    const w = world({ h1: { error: new AuthError("401") } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    const states = [...w.a.objects].filter(([id, o]) => id.startsWith(`${NS}.qbittorrent-a.`) && o.type === "state");
    await m.apply([]);
    await flush();
    expect(infos(w)).toContain(`qbittorrent-a: deleted — removed ${states.length} datapoint(s)`);
    expect(states.length).toBeGreaterThan(0);
    expect(w.resolved).toContain("auth:qbittorrent-a");
    expect(infos(w).some(l => l.includes("asked again"))).toBe(false);
  });

  it("says on info that a program was switched off on its card — editing the switched-off card changes nothing", async () => {
    const w = world({ h1: { snapshot: snap(0) } });
    const m = w.manager();
    await m.start([row("qbittorrent", "a", "h1")]);
    await flush();
    await m.apply([row("qbittorrent", "a", "h1", { enabled: false })]);
    await m.apply([row("qbittorrent", "a", "h1", { enabled: false, name: "renamed" })]);
    expect(infos(w).filter(l => l.includes("switched off —"))).toEqual([
      "qbittorrent-a: switched off — the program is no longer asked",
    ]);
  });
});
