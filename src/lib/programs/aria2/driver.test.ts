import { runDriverContract, type ContractServer } from "../../../../test/helpers/contract";
import { startFixtureServer } from "../../../../test/helpers/fixture-server";
import { firstUrl } from "../../../../test/helpers/first-url";
import { loadFixture } from "../../../../test/helpers/fixtures";
import { LOCAL_PROGRAMS } from "../../api-limits";
import { CallBudget } from "../../core/call-budget";
import { memoryPauseStore } from "../../core/emulated-pause";
import { ProtocolError, UnreachableError } from "../../core/errors";
import { memoryRemovalStore, type RemovalState, type RemovalStore } from "../../core/own-removals";
import type { ProgramConfig } from "../../core/model";
import type { MiniSocket } from "./client";
import { AriaDriver } from "./driver";
import { mapAriaStatus, statusTable } from "./map";

const timers = {
  setTimeout: (cb: () => void, ms: number): ioBroker.Timeout =>
    globalThis.setTimeout(cb, ms) as unknown as ioBroker.Timeout,
  clearTimeout: (t: ioBroker.Timeout | undefined): void =>
    globalThis.clearTimeout(t as unknown as ReturnType<typeof setTimeout>),
};
const log = { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined };
const cfg = (base: string, secret = "good"): ProgramConfig => {
  const u = new URL(base);
  return {
    type: "aria2",
    deviceId: "",
    name: "",
    host: u.hostname,
    port: Number(u.port),
    https: false,
    path: "",
    username: "",
    password: "",
    apiKey: secret,
    device: "",
  };
};
const noSocket = (): MiniSocket => ({ addEventListener: () => undefined, close: () => undefined });

/** aria2 from the recordings: the token decides; multicall answers from the running snapshot. */
async function ariaServer(): Promise<ContractServer> {
  const r = (state: string, name: string): unknown =>
    (loadFixture("aria2", "1.37.0", state, name).body as { result: unknown }).result;
  const FILES: Record<string, string> = {
    "aria2.tellActive": "tell-active",
    "aria2.tellWaiting": "tell-waiting",
    "aria2.tellStopped": "tell-stopped",
    "aria2.getGlobalStat": "global-stat",
    "aria2.getGlobalOption": "global-option",
  };
  const unauthorized = { code: 1, message: "Unauthorized" };
  return startFixtureServer(call => {
    const { method, params, id } = JSON.parse(call.body) as { method: string; params: unknown[]; id: string };
    if (method === "system.multicall") {
      const subs = params[0] as { methodName: string; params: unknown[] }[];
      const read = (name: string): unknown =>
        name === "aria2.getVersion" ? r("auth", "version") : r("running", FILES[name]);
      const result = subs.map(s => (s.params[0] === "token:good" ? [read(s.methodName)] : unauthorized));
      return { body: { jsonrpc: "2.0", id, result } };
    }
    if (params[0] !== "token:good") {
      return { status: 400, body: { jsonrpc: "2.0", id, error: unauthorized } };
    }
    if (method === "aria2.getVersion") {
      return { body: { jsonrpc: "2.0", id, result: r("auth", "version") } };
    }
    return { body: { jsonrpc: "2.0", id, result: "OK" } };
  });
}

runDriverContract({
  type: "aria2",
  server: ariaServer,
  makeDriver: (base, creds) => new AriaDriver(cfg(base, creds.good ? "good" : "bad"), { ...timers, log }, noSocket),
  mapStatus: mapAriaStatus,
  statusTable,
  unknownStatus: "unknown",
  commandCalls: {
    pauseAll: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"aria2.pause"' },
    resumeAll: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"aria2.unpause"' },
    pause: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"aria2.pause"' },
    resume: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"aria2.unpause"' },
    remove: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"aria2.remove' },
    add: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"aria2.addUri"' },
    setSpeedLimit: { method: "POST", path: "/jsonrpc", bodyContains: '"max-overall-download-limit":"2000000"' },
    setUploadLimit: { method: "POST", path: "/jsonrpc", bodyContains: '"max-overall-upload-limit":"2000000"' },
  },
  removeWithFiles: "refused",
  isLoginCall: call => call.body.includes("token:bad"),
});

describe("aria2 driver", () => {
  it("reads the version with every query — an updated aria2 shows its new one", async () => {
    let version: string | undefined = "1.36.0";
    const s = await startFixtureServer(call => {
      const { method, params, id } = JSON.parse(call.body) as { method: string; params: unknown[]; id: string };
      const answer = (m: string): unknown =>
        m === "aria2.getVersion" ? { version } : m.startsWith("aria2.tell") ? [] : {};
      if (method === "system.multicall") {
        const subs = params[0] as { methodName: string }[];
        return { body: { jsonrpc: "2.0", id, result: subs.map(x => [answer(x.methodName)]) } };
      }
      return { body: { jsonrpc: "2.0", id, result: answer(method) } };
    });
    try {
      const d = new AriaDriver(cfg(s.baseUrl), { ...timers, log }, noSocket);
      expect((await d.poll()).status.version).toBe("1.36.0");
      version = "1.37.0";
      expect((await d.poll()).status.version).toBe("1.37.0");
      version = undefined;
      expect((await d.poll()).status.version).toBe("");
    } finally {
      await s.close();
    }
  });

  it("drops a finished result from the list, removes a running download, and adds paused while held", async () => {
    const s = await ariaServer();
    try {
      const d = new AriaDriver(cfg(s.baseUrl), { ...timers, log }, noSocket);
      const snap = await d.poll();
      const done = snap.items.find(i => i.status === "completed");
      const queued = snap.items.find(i => i.status === "queued");
      await d.command({ kind: "remove", key: String(done?.key) });
      expect(s.calls.at(-1)?.body).toContain('"aria2.removeDownloadResult"');
      await d.command({ kind: "remove", key: String(queued?.key) });
      expect(s.calls.at(-1)?.body).toContain('"method":"aria2.remove"');
      await d.command({ kind: "pauseAll" });
      await d.command({ kind: "add", url: "http://x/y.bin" });
      expect(s.calls.at(-1)?.body).toContain('{"pause":"true"}');
    } finally {
      await s.close();
    }
  });

  it("turns aria2 notifications into poll triggers and reconnects a closed channel", () => {
    const listeners: Record<string, (ev: { data?: unknown }) => void> = {};
    let opened = 0;
    let closed = false;
    const later: (() => void)[] = [];
    const d = new AriaDriver(
      cfg("http://127.0.0.1:6800"),
      {
        setTimeout: cb => {
          later.push(cb);
          return undefined;
        },
        clearTimeout: () => undefined,
        log,
      },
      () => {
        opened++;
        return {
          addEventListener: (type, fn) => {
            listeners[type] = fn;
          },
          close: () => {
            closed = true;
          },
        };
      },
    );
    let pushes = 0;
    const stop = d.subscribe(() => pushes++);
    listeners.message({ data: '{"jsonrpc":"2.0","method":"aria2.onDownloadComplete","params":[{"gid":"a"}]}' });
    listeners.message({ data: '{"jsonrpc":"2.0","id":"1","result":"OK"}' });
    expect(pushes).toBe(1);
    listeners.close({});
    later.shift()?.();
    expect(opened).toBe(2);
    stop();
    expect(closed).toBe(true);
  });
});

/**
 * aria2 whose lists the test sets; every other call answers OK, `aria2.addUri` with the gid `n1`.
 *
 * @param lists result per multicall method
 * @param refused calls aria2 refuses, as `<method> <gid>`
 * @returns the running server
 */
async function ariaSynth(
  lists: Record<string, unknown>,
  refused: readonly string[] = [],
): Promise<Awaited<ReturnType<typeof startFixtureServer>>> {
  return startFixtureServer(call => {
    const { method, params, id } = JSON.parse(call.body) as { method: string; params: unknown[]; id: string };
    if (method === "system.multicall") {
      const subs = params[0] as { methodName: string }[];
      const answer = (name: string): unknown =>
        lists[name] ?? (name === "aria2.getVersion" ? { version: "1.37.0" } : []);
      return { body: { jsonrpc: "2.0", id, result: subs.map(x => [answer(x.methodName)]) } };
    }
    if (refused.includes(`${method} ${String(params[1])}`)) {
      return {
        status: 400,
        body: { jsonrpc: "2.0", id, error: { code: 1, message: `GID#${String(params[1])} cannot be paused now` } },
      };
    }
    const result = method === "aria2.getVersion" ? { version: "1.37.0" } : method === "aria2.addUri" ? "n1" : "OK";
    return { body: { jsonrpc: "2.0", id, result } };
  });
}

describe("aria2 details", () => {
  it("asks the default port and path", async () => {
    const d = new AriaDriver({ ...cfg("http://nas:1"), port: 0 }, { ...timers, log }, noSocket);
    expect(await firstUrl(() => d.poll())).toBe("http://nas:6800/jsonrpc");
  });

  it("opens the push channel with TLS when HTTPS is on", () => {
    let url = "";
    const d = new AriaDriver({ ...cfg("http://nas:6800"), https: true }, { ...timers, log }, u => {
      url = u;
      return noSocket();
    });
    d.subscribe(() => undefined)();
    expect(url).toBe("wss://nas:6800/jsonrpc");
  });

  it("opens the push channel only with a place in the program's window — the handshake is a call", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const budget = new CallBudget([
        {
          name: LOCAL_PROGRAMS,
          match: { network: "private" },
          limits: [{ max: 1, seconds: 60, per: "host", source: "t" }],
        },
      ]);
      const listeners: Record<string, (ev: { data?: unknown }) => void> = {};
      let opened = 0;
      const d = new AriaDriver(cfg("http://nas:6800"), { ...timers, log, budget }, () => {
        opened++;
        return {
          addEventListener: (type, fn) => {
            listeners[type] = fn;
          },
          close: () => undefined,
        };
      });
      const stop = d.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toBe(1);
      listeners.open({});
      listeners.close({});
      // reconnect after 30 s: the window of the answered handshake is still full for another 30 s
      await vi.advanceTimersByTimeAsync(59_999);
      expect(opened).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(opened).toBe(2);
      listeners.close({});
      await vi.advanceTimersByTimeAsync(30_000);
      // the stop gives up the wait for a place: no socket after it
      stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(opened).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a handshake's place back, counted from its send, and stays quiet once stopped", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const budget = new CallBudget([
        {
          name: LOCAL_PROGRAMS,
          match: { network: "private" },
          limits: [{ max: 1, seconds: 60, per: "host", source: "t" }],
        },
      ]);
      const listeners: Record<string, (ev: { data?: unknown }) => void> = {};
      const lines: string[] = [];
      let tries = 0;
      const debug = (m: string): void => {
        lines.push(m);
      };
      const d = new AriaDriver(cfg("http://nas:6800"), { ...timers, log: { ...log, debug }, budget }, () => {
        tries++;
        if (tries === 1) {
          throw new Error("refused");
        }
        // opening the socket takes time: its place counts from after it
        vi.setSystemTime(Date.now() + 5);
        return {
          addEventListener: (type, fn) => {
            listeners[type] = fn;
          },
          close: () => undefined,
        };
      });
      const stop = d.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(tries).toBe(1);
      // the socket that could not open frees its place a window after it; the retry 30 s later waits for that
      await vi.advanceTimersByTimeAsync(59_999);
      expect(tries).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(tries).toBe(2);
      // no answer — error, then close: a window after the send, 5 ms after the hand-out
      listeners.error({});
      listeners.close({});
      await vi.advanceTimersByTimeAsync(59_999);
      expect(tries).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(tries).toBe(3);
      // the stop gives up the wait for a place, without a line and without a retry
      listeners.close({});
      await vi.advanceTimersByTimeAsync(30_000);
      stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(tries).toBe(3);
      expect(lines.filter(l => l.includes("not opened"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a push channel that could not open, but not after stop", () => {
    const later: (() => void)[] = [];
    let opened = 0;
    let failFirst = true;
    const listeners: Record<string, (ev: { data?: unknown }) => void> = {};
    const d = new AriaDriver(
      cfg("http://nas:6800"),
      {
        setTimeout: cb => {
          later.push(cb);
          return undefined;
        },
        clearTimeout: () => undefined,
        log,
      },
      () => {
        if (failFirst) {
          failFirst = false;
          throw new Error("refused");
        }
        opened++;
        return {
          addEventListener: (type, fn) => {
            listeners[type] = fn;
          },
          close: () => undefined,
        };
      },
    );
    const stop = d.subscribe(() => undefined);
    expect(later).toHaveLength(1);
    later.shift()?.();
    expect(opened).toBe(1);
    listeners.close({});
    stop();
    later.shift()?.();
    expect(opened).toBe(1);
  });

  it("refuses a list with an entry out of shape or without its gid (fleet C26b)", async () => {
    for (const lists of [
      { "aria2.tellActive": [{ status: "active" }] },
      { "aria2.tellWaiting": [{ gid: 7, status: "waiting" }] },
      { "aria2.tellStopped": [null] },
      { "aria2.tellActive": { gid: "a" } },
    ]) {
      const s = await ariaSynth(lists);
      try {
        await expect(
          new AriaDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: memoryPauseStore() }, noSocket).poll(),
        ).rejects.toThrow(ProtocolError);
      } finally {
        await s.close();
      }
    }
  });

  it("pauses only running downloads, forgets gone ones", async () => {
    const lists: Record<string, unknown> = {
      "aria2.tellActive": [{ gid: "a", status: "active" }],
      "aria2.tellWaiting": [
        { gid: "w", status: "waiting" },
        { gid: "p", status: "paused" },
      ],
    };
    const s = await ariaSynth(lists);
    const store = memoryPauseStore();
    try {
      const d = new AriaDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store }, noSocket);
      await d.poll();
      await d.command({ kind: "pauseAll" });
      const paused = s.calls
        .map(c => JSON.parse(c.body) as { method: string; params: unknown[] })
        .filter(b => b.method === "aria2.pause")
        .map(b => b.params[1]);
      expect(paused).toEqual(["a", "w"]);
      lists["aria2.tellWaiting"] = [
        { gid: "w", status: "paused" },
        { gid: "p", status: "paused" },
      ];
      lists["aria2.tellActive"] = [];
      await d.poll();
      expect(await store.load()).toEqual({ paused: true, keys: ["w"] });
    } finally {
      await s.close();
    }
  });

  it("resumes a download added during the pause with the others (review B6)", async () => {
    const lists: Record<string, unknown> = { "aria2.tellActive": [{ gid: "a", status: "active" }] };
    const s = await ariaSynth(lists);
    const store = memoryPauseStore();
    try {
      const d = new AriaDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store }, noSocket);
      await d.poll();
      await d.command({ kind: "pauseAll" });
      await d.command({ kind: "add", url: "http://x/y.bin" });
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "n1"] });
    } finally {
      await s.close();
    }
  });

  it("keeps the downloads it paused when one ended meanwhile, and holds the pause when aria2 refused every one (review B7, D-13)", async () => {
    const lists: Record<string, unknown> = {
      "aria2.tellActive": [
        { gid: "a", status: "active" },
        { gid: "done", status: "active" },
        { gid: "b", status: "active" },
      ],
    };
    const s = await ariaSynth(lists, ["aria2.pause done", "aria2.pause c"]);
    const store = memoryPauseStore();
    try {
      const d = new AriaDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store }, noSocket);
      await d.poll();
      await d.command({ kind: "pauseAll" });
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "b"] });
      const lone = memoryPauseStore();
      lists["aria2.tellActive"] = [{ gid: "c", status: "active" }];
      const other = new AriaDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: lone }, noSocket);
      await other.poll();
      await other.command({ kind: "pauseAll" });
      expect(await lone.load()).toEqual({ paused: true, keys: [] });
      // the next poll tries the one that still runs again
      const from = s.calls.length;
      expect((await other.poll()).status.paused).toBe(true);
      expect(s.calls.slice(from).filter(call => call.body.includes('"aria2.pause"'))).toHaveLength(1);
    } finally {
      await s.close();
    }
  });

  it("forgets a remembered download that finished, so the resume does not fail on it (review B7)", async () => {
    const lists: Record<string, unknown> = {
      "aria2.tellWaiting": [{ gid: "a", status: "paused" }],
      "aria2.tellStopped": [{ gid: "f", status: "complete" }],
    };
    const s = await ariaSynth(lists, ["aria2.unpause f"]);
    const store = memoryPauseStore({ paused: true, keys: ["a", "f"] });
    try {
      const d = new AriaDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store }, noSocket);
      await d.poll();
      expect(await store.load()).toEqual({ paused: true, keys: ["a"] });
      await d.command({ kind: "resumeAll" });
      expect(await store.load()).toEqual({ paused: false, keys: [] });
    } finally {
      await s.close();
    }
  });

  it("keeps what is not started yet when the connection breaks off while the pause ends (K4)", async () => {
    let down = false;
    const s = await startFixtureServer(call => {
      if (down) {
        return { status: 503 };
      }
      const { method, params, id } = JSON.parse(call.body) as { method: string; params: unknown[]; id: string };
      const waiting = ["a", "b", "c"].map(gid => ({ gid, status: "paused" }));
      const answer = (name: string): unknown =>
        name === "aria2.getVersion" ? { version: "1.37.0" } : name === "aria2.tellWaiting" ? waiting : [];
      const result =
        method === "system.multicall"
          ? (params[0] as { methodName: string }[]).map(sub => [answer(sub.methodName)])
          : "OK";
      down = method === "aria2.unpause";
      return { body: { jsonrpc: "2.0", id, result } };
    });
    const store = memoryPauseStore({ paused: true, keys: ["a", "b", "c"] });
    try {
      const d = new AriaDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store }, noSocket);
      await d.poll();
      await expect(d.command({ kind: "resumeAll" })).rejects.toThrow(UnreachableError);
      expect(await store.load()).toEqual({ paused: true, keys: ["b", "c"], started: ["a"] });
    } finally {
      await s.close();
    }
  });

  it("names the fault of a single call — a command aria2 refuses fails", async () => {
    const s = await startFixtureServer(call => {
      const { id } = JSON.parse(call.body) as { id: string };
      return { body: { jsonrpc: "2.0", id, error: { code: 1, message: "GID 123 is not found" } } };
    });
    try {
      await expect(
        new AriaDriver(cfg(s.baseUrl), { ...timers, log }, noSocket).command({ kind: "pause", key: "123" }),
      ).rejects.toThrow(/GID 123 is not found/);
    } finally {
      await s.close();
    }
  });

  it("names a short multicall answer, a fault inside it and a 4xx", async () => {
    const answers: [(id: string) => unknown, number, RegExp][] = [
      [id => ({ jsonrpc: "2.0", id, result: [[{ version: "1" }]] }), 200, /unexpected shape/],
      [
        id => ({ jsonrpc: "2.0", id, result: [[{}], [], [], [], { code: 1, message: "boom" }, []] }),
        200,
        /failed: boom/,
      ],
      [id => ({ jsonrpc: "2.0", id }), 404, /HTTP 404/],
    ];
    for (const [body, status, err] of answers) {
      const s = await startFixtureServer(call => {
        const { method, id } = JSON.parse(call.body) as { method: string; id: string };
        if (method === "aria2.getVersion") {
          return { body: { jsonrpc: "2.0", id, result: { version: "1.37.0" } } };
        }
        return { status, body: body(id) };
      });
      try {
        await expect(new AriaDriver(cfg(s.baseUrl), { ...timers, log }, noSocket).poll()).rejects.toThrow(err);
      } finally {
        await s.close();
      }
    }
  });
});

/** aria2 as it treats removals: an active download goes to the results once it halted, a waiting one is gone at once. */
class AriaWorld {
  /** Its session id — a new one with every start of aria2. */
  public session = "s1";
  public active = new Map<string, Record<string, unknown>>();
  public waiting = new Set<string>();
  /** The results, gid → status. */
  public results = new Map<string, string>();
  /** The removals it got, as `<method> <gid>`. */
  public asked: string[] = [];
  /** The next `aria2.remove` gets no answer — `before`: it never arrived, `after`: aria2 carried it out. */
  public lost: "before" | "after" | null = null;

  /** @returns the driver's server */
  public serve(): ReturnType<typeof startFixtureServer> {
    return startFixtureServer(call => {
      const { method, params, id } = JSON.parse(call.body) as { method: string; params: unknown[]; id: string };
      if (method === "system.multicall") {
        const subs = params[0] as { methodName: string }[];
        return { body: { jsonrpc: "2.0", id, result: subs.map(x => [this.read(x.methodName)]) } };
      }
      const gid = String(params[1]);
      const no = (message: string): { status: number; body: unknown } => ({
        status: 400,
        body: { jsonrpc: "2.0", id, error: { code: 1, message } },
      });
      if (method === "aria2.remove") {
        this.asked.push(`remove ${gid}`);
        const lost = this.lost;
        this.lost = null;
        if (lost === "before") {
          return { status: 503, body: "" };
        }
        if (!this.active.has(gid) && !this.waiting.delete(gid)) {
          return no(`Active Download not found for GID#${gid}`);
        }
        if (lost === "after") {
          return { status: 503, body: "" };
        }
      }
      if (method === "aria2.removeDownloadResult") {
        this.asked.push(`clear ${gid}`);
        if (!this.results.delete(gid)) {
          return no(`Could not remove download result of GID#${gid}`);
        }
      }
      return { body: { jsonrpc: "2.0", id, result: this.read(method) } };
    });
  }

  /**
   * An active download ends: it goes to the results.
   *
   * @param gid the download
   * @param status what aria2 calls it there
   */
  public end(gid: string, status: string): void {
    this.active.delete(gid);
    this.results.set(gid, status);
  }

  private read(method: string): unknown {
    switch (method) {
      case "aria2.getVersion":
        return { version: "1.37.0" };
      case "aria2.getSessionInfo":
        return { sessionId: this.session };
      case "aria2.tellActive":
        return [...this.active].map(([gid, more]) => ({ gid, status: "active", ...more }));
      case "aria2.tellWaiting":
        return [...this.waiting].map(gid => ({ gid, status: "waiting" }));
      case "aria2.tellStopped":
        return [...this.results].map(([gid, status]) => ({ gid, status }));
      default:
        return "OK";
    }
  }
}

describe("aria2 removal (core decision D-04): gone from every list, the user's own entries stay", () => {
  let w: AriaWorld;
  let s: Awaited<ReturnType<typeof startFixtureServer>>;
  let store: RemovalStore;
  const start = (): AriaDriver => new AriaDriver(cfg(s.baseUrl), { ...timers, log, removalStore: store }, noSocket);
  const NONE: RemovalState = { session: "", taken: [], asked: [] };
  const keys = async (d: AriaDriver): Promise<string[]> => (await d.poll()).items.map(i => i.key);

  beforeEach(async () => {
    w = new AriaWorld();
    s = await w.serve();
    store = memoryRemovalStore();
  });
  afterEach(() => s.close());

  it("clears a download it removed as soon as aria2 shows it among its results", async () => {
    w.active.set("a", {});
    const d = start();
    await d.poll();
    await d.command({ kind: "remove", key: "a" });
    // aria2 halts it first: it is listed as active until then
    expect(await keys(d)).toEqual(["a"]);
    expect(w.asked).toEqual(["remove a"]);
    w.end("a", "removed");
    expect(await keys(d)).toEqual([]);
    expect(w.asked).toEqual(["remove a", "clear a"]);
    expect([...w.results.keys()]).toEqual([]);
    expect(await store.load()).toEqual(NONE);
    await d.poll();
    expect(w.asked).toHaveLength(2);
  });

  it("clears a seeding torrent it removed — aria2 calls that one complete — and never shows it as finished", async () => {
    w.active.set("t", { seeder: "true" });
    const d = start();
    await d.poll();
    await d.command({ kind: "remove", key: "t" });
    w.end("t", "complete");
    expect(await keys(d)).toEqual([]);
    expect([...w.results.keys()]).toEqual([]);
  });

  it("leaves what the user removed or finished in aria2 himself", async () => {
    w.active.set("a", {});
    w.results.set("byUser", "removed").set("done", "complete");
    const d = start();
    await d.poll();
    await d.command({ kind: "remove", key: "a" });
    w.end("a", "removed");
    expect(await keys(d)).toEqual(["done"]);
    expect([...w.results.keys()]).toEqual(["byUser", "done"]);
  });

  it("forgets a waiting download at once — aria2 keeps no result of it", async () => {
    w.waiting.add("q");
    const d = start();
    await d.poll();
    await d.command({ kind: "remove", key: "q" });
    expect(await keys(d)).toEqual([]);
    expect(await store.load()).toEqual(NONE);
  });

  it("clears it after a restart of the adapter in between", async () => {
    w.active.set("a", {});
    const before = start();
    await before.poll();
    await before.command({ kind: "remove", key: "a" });
    await before.close();
    w.end("a", "removed");
    expect(await keys(start())).toEqual([]);
    expect([...w.results.keys()]).toEqual([]);
  });

  it("forgets its removals when aria2 itself started again — the same gid may be a download of the user's", async () => {
    w.active.set("a", {});
    const d = start();
    await d.poll();
    await d.command({ kind: "remove", key: "a" });
    w.session = "s2";
    w.end("a", "complete");
    expect(await keys(d)).toEqual(["a"]);
    expect([...w.results.keys()]).toEqual(["a"]);
    expect(await store.load()).toEqual(NONE);
  });

  it("forgets a removal aria2 refused", async () => {
    const d = start();
    await d.poll();
    await expect(d.command({ kind: "remove", key: "x" })).rejects.toThrow(/not found/);
    expect(await store.load()).toEqual(NONE);
  });

  it("clears a removal whose answer was lost, once aria2 calls it removed", async () => {
    w.active.set("a", {});
    const d = start();
    await d.poll();
    w.lost = "after";
    await expect(d.command({ kind: "remove", key: "a" })).rejects.toThrow(UnreachableError);
    w.end("a", "removed");
    expect(await keys(d)).toEqual([]);
    expect([...w.results.keys()]).toEqual([]);
  });

  it("keeps a download that finished after a removal that never arrived", async () => {
    w.active.set("a", {});
    const d = start();
    await d.poll();
    w.lost = "before";
    await expect(d.command({ kind: "remove", key: "a" })).rejects.toThrow(UnreachableError);
    expect(await keys(d)).toEqual(["a"]);
    w.end("a", "complete");
    expect(await keys(d)).toEqual(["a"]);
    expect([...w.results.keys()]).toEqual(["a"]);
    expect(await store.load()).toEqual(NONE);
  });

  it("asks aria2 for its session only while a removal is open", async () => {
    w.active.set("a", {});
    const asked = (): number => s.calls.filter(c => c.body.includes("getSessionInfo")).length;
    const d = start();
    await d.poll();
    expect(asked()).toBe(0);
    await d.command({ kind: "remove", key: "a" });
    w.end("a", "removed");
    await d.poll();
    const open = asked();
    await d.poll();
    expect(asked()).toBe(open);
  });
});
