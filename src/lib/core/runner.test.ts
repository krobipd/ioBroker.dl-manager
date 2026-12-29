import type { Mock } from "vitest";
import { AuthError, ProtocolError, RefusedError, UnreachableError } from "./errors";
import {
  STATUSES,
  type Command,
  type DownloadItem,
  type ProgramDriver,
  type ProgramSnapshot,
  type Removable,
  type Status,
} from "./model";
import {
  BACKOFF_MAX_MS,
  nextPollMs,
  ProgramRunner,
  WARN_COOLDOWN_MS,
  WARN_MEMORY,
  type RunnerDeps,
  type RunnerTree,
} from "./runner";
import type { ProgramEvents } from "./tree";

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

class ManualClock {
  private seq = 0;
  public readonly timers = new Map<number, () => void>();
  /** The delay of every timer set. */
  public readonly delays: number[] = [];
  public setTimeout = (cb: () => void, ms: number): ioBroker.Timeout => {
    this.delays.push(ms);
    const id = ++this.seq;
    this.timers.set(id, cb);
    return id as unknown as ioBroker.Timeout;
  };
  public clearTimeout = (t: ioBroker.Timeout | undefined): void => {
    this.timers.delete(t as unknown as number);
  };
  /** Fires every pending timer once. */
  public async tick(): Promise<void> {
    const due = [...this.timers.entries()];
    this.timers.clear();
    for (const [, cb] of due) {
      cb();
    }
    await flush();
  }
}

const SNAP: ProgramSnapshot = { status: { version: "1", paused: false, downloadBps: 0 }, items: [], complete: true };
const NO_EVENTS: ProgramEvents = { finished: [], failed: [], removedFromTree: 0, first: false };

function makeDriver(poll: () => Promise<ProgramSnapshot>): ProgramDriver & { polls: number; commands: Command[] } {
  const d = {
    type: "fake",
    capabilities: new Set<never>(),
    extras: [],
    polls: 0,
    commands: [] as Command[],
    poll: async (): Promise<ProgramSnapshot> => {
      d.polls++;
      return poll();
    },
    command: (cmd: Command): Promise<void> => {
      d.commands.push(cmd);
      return Promise.resolve();
    },
    close: (): Promise<void> => Promise.resolve(),
  };
  return d;
}

function makeTree(): {
  sync: Mock<RunnerTree["sync"]>;
  markOffline: Mock<RunnerTree["markOffline"]>;
  markUnreachable: Mock<RunnerTree["markUnreachable"]>;
  halt: Mock<RunnerTree["halt"]>;
} {
  return {
    sync: vi.fn<RunnerTree["sync"]>(() => Promise.resolve(NO_EVENTS)),
    markOffline: vi.fn<RunnerTree["markOffline"]>(() => Promise.resolve()),
    markUnreachable: vi.fn<RunnerTree["markUnreachable"]>(() => Promise.resolve()),
    halt: vi.fn<RunnerTree["halt"]>(),
  };
}

function makeDeps(clock: ManualClock): RunnerDeps & {
  lines: { level: string; msg: string }[];
  reported: string[];
} {
  const lines: { level: string; msg: string }[] = [];
  const reported: string[] = [];
  return {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    log: {
      debug: m => void lines.push({ level: "debug", msg: m }),
      info: m => void lines.push({ level: "info", msg: m }),
      warn: m => void lines.push({ level: "warn", msg: m }),
    },
    problems: { report: key => void reported.push(key) },
    lines,
    reported,
  };
}

describe("ProgramRunner", () => {
  it("polls at once, then on every interval, and hands the events on", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.resolve(SNAP));
    const tree = makeTree();
    const onChange = vi.fn();
    const r = new ProgramRunner("fake-a", driver, tree, makeDeps(clock), 10_000, onChange);
    r.start();
    await flush();
    expect(driver.polls).toBe(1);
    expect(tree.sync).toHaveBeenCalledWith(SNAP);
    expect(onChange).toHaveBeenCalledWith(NO_EVENTS, true);
    expect(r.online).toBe(true);
    await clock.tick();
    expect(driver.polls).toBe(2);
  });

  it("hands on what every program shows, not what this one still names", async () => {
    const item: DownloadItem = {
      key: "a",
      name: "a",
      status: "paused",
      sizeBytes: 100,
      doneBytes: 50,
      speedBps: 5000,
      etaSeconds: 10,
      category: "",
      error: "",
    };
    const tree = makeTree();
    const driver = makeDriver(() => Promise.resolve({ ...SNAP, items: [item] }));
    new ProgramRunner("fake-a", driver, tree, makeDeps(new ManualClock()), 10_000, vi.fn()).start();
    await flush();
    expect(tree.sync.mock.calls[0][0].items[0]).toMatchObject({ status: "paused", speedBps: 0, etaSeconds: null });
  });

  it("stops calling the program after one rejected login", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.reject(new AuthError("401 Unauthorized")));
    const tree = makeTree();
    const deps = makeDeps(clock);
    const r = new ProgramRunner("fake-a", driver, tree, deps, 10_000, vi.fn());
    r.start();
    await flush();
    await clock.tick();
    await clock.tick();
    expect(driver.polls).toBe(1);
    expect(deps.reported).toEqual(["auth:fake-a"]);
    expect(deps.lines.filter(l => l.level === "warn")).toHaveLength(0);
    expect(tree.markOffline).toHaveBeenCalledWith("401 Unauthorized");
  });

  it("after a rejected login neither schedules nor answers a poll request", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.reject(new AuthError("401")));
    const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    expect(clock.timers.size).toBe(0);
    await r.pollNow();
    expect(driver.polls).toBe(1);
  });

  it("drops a poll that finishes after stop", async () => {
    const clock = new ManualClock();
    let release: (s: ProgramSnapshot) => void = () => undefined;
    const driver = makeDriver(() => new Promise<ProgramSnapshot>(resolve => (release = resolve)));
    const tree = makeTree();
    const onChange = vi.fn();
    const r = new ProgramRunner("fake-a", driver, tree, makeDeps(clock), 10_000, onChange);
    r.start();
    await flush();
    const stopping = r.stop();
    release(SNAP);
    await stopping;
    await flush();
    expect(tree.sync).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("stop waits for a tree write in progress and leaves the program Unknown (final review I1)", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.resolve(SNAP));
    const tree = makeTree();
    const order: string[] = [];
    let release: () => void = () => undefined;
    tree.sync.mockImplementation(
      () =>
        new Promise<ProgramEvents>(resolve => {
          release = () => {
            order.push("sync");
            resolve(NO_EVENTS);
          };
        }),
    );
    tree.markOffline.mockImplementation(reason => {
      order.push(`offline:${reason}`);
      return Promise.resolve();
    });
    const r = new ProgramRunner("fake-a", driver, tree, makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    const stopping = r.stop();
    await flush();
    release();
    await stopping;
    expect(order.at(-1)).toBe("offline:Unknown");
  });

  it("stop halts the tree write under way and hands nothing on after it — the stop answers within stopTimeout", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.resolve(SNAP));
    const tree = makeTree();
    const deps = makeDeps(clock);
    const onChange = vi.fn();
    let release: () => void = () => undefined;
    tree.sync.mockImplementation(() => new Promise<ProgramEvents>(resolve => (release = () => resolve(NO_EVENTS))));
    const r = new ProgramRunner("fake-a", driver, tree, deps, 10_000, onChange);
    r.start();
    await flush();
    const stopping = r.stop();
    expect(tree.halt).toHaveBeenCalledOnce();
    release();
    await stopping;
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    expect(r.lastSnapshot).toBeNull();
    expect(deps.lines.filter(l => l.msg.includes("polled"))).toEqual([]);
  });

  it("a poll that fails because stop closed the driver writes no reason of its own (final review I1)", async () => {
    const clock = new ManualClock();
    let fail: (e: Error) => void = () => undefined;
    const driver = makeDriver(() => new Promise<ProgramSnapshot>((_resolve, reject) => (fail = reject)));
    const tree = makeTree();
    const deps = makeDeps(clock);
    const r = new ProgramRunner("fake-a", driver, tree, deps, 10_000, vi.fn());
    r.start();
    await flush();
    const stopping = r.stop();
    fail(new UnreachableError("no answer within 10 s"));
    await stopping;
    await flush();
    expect(tree.markOffline.mock.calls.map(c => c[0])).toEqual(["Unknown"]);
  });

  it("warns the same problem once an hour — also when good polls come in between (no flapping in the log)", async () => {
    const clock = new ManualClock();
    let now = 0;
    let fail = true;
    const driver = makeDriver(() => (fail ? Promise.reject(new ProtocolError("bad answer")) : Promise.resolve(SNAP)));
    const deps = { ...makeDeps(clock), now: () => now };
    const r = new ProgramRunner("fake-a", driver, makeTree(), deps, 10_000, vi.fn());
    r.start();
    await flush();
    fail = false;
    await clock.tick();
    fail = true;
    now = WARN_COOLDOWN_MS - 1;
    await clock.tick();
    expect(deps.lines.filter(l => l.level === "warn").map(l => l.msg)).toEqual(["fake-a: bad answer"]);
    expect(deps.lines.filter(l => l.level === "debug").map(l => l.msg)).toContain("fake-a: bad answer");
    now = WARN_COOLDOWN_MS;
    await clock.tick();
    expect(deps.lines.filter(l => l.level === "warn")).toHaveLength(2);
  });

  it("forgets the oldest text once it remembers the most — that text warns again inside the window", async () => {
    const clock = new ManualClock();
    let n = 0;
    const driver = makeDriver(() => Promise.reject(new ProtocolError(`answer ${n}`)));
    const deps = { ...makeDeps(clock), now: () => 0 };
    const r = new ProgramRunner("fake-a", driver, makeTree(), deps, 10_000, vi.fn());
    r.start();
    await flush();
    for (n = 1; n <= WARN_MEMORY; n++) {
      await clock.tick();
    }
    n = 0;
    await clock.tick();
    const warns = deps.lines.filter(l => l.level === "warn").map(l => l.msg);
    expect(warns).toHaveLength(WARN_MEMORY + 2);
    expect(warns.at(-1)).toBe("fake-a: answer 0");
  });

  it("warns a different problem at once", async () => {
    const clock = new ManualClock();
    let text = "bad answer";
    const driver = makeDriver(() => Promise.reject(new ProtocolError(text)));
    const deps = { ...makeDeps(clock), now: () => 0 };
    const r = new ProgramRunner("fake-a", driver, makeTree(), deps, 10_000, vi.fn());
    r.start();
    await flush();
    text = "other answer";
    await clock.tick();
    expect(deps.lines.filter(l => l.level === "warn").map(l => l.msg)).toEqual([
      "fake-a: bad answer",
      "fake-a: other answer",
    ]);
  });

  it("reports an empty change after a failed poll, so the summary sees the program go offline", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.reject(new UnreachableError("timeout")));
    const onChange = vi.fn();
    const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(clock), 10_000, onChange);
    r.start();
    await flush();
    expect(onChange).toHaveBeenCalledWith(NO_EVENTS, false);
  });

  it("refuses commands while the login is rejected", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.reject(new AuthError("401")));
    const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    await expect(r.command({ kind: "pauseAll" })).rejects.toThrow(/login/);
    expect(driver.commands).toHaveLength(0);
  });

  it("marks only unreachable without an info or warn line on a network error, and keeps asking", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.reject(new UnreachableError("connect ECONNREFUSED")));
    const tree = makeTree();
    const deps = makeDeps(clock);
    const r = new ProgramRunner("fake-a", driver, tree, deps, 10_000, vi.fn());
    r.start();
    await flush();
    await clock.tick();
    expect(r.online).toBe(false);
    expect(driver.polls).toBe(2);
    expect(deps.lines.filter(l => l.level !== "debug")).toHaveLength(0);
    // an outage shows only on reachability (fleet suite "counterpart gone and back"): the reason text stays
    expect(tree.markUnreachable).toHaveBeenCalled();
    expect(tree.markOffline).not.toHaveBeenCalled();
  });

  // fleet suite D21: a host is called less often from minute to minute under a series of errors
  it("doubles the time to the next poll after every failed one up to the cap, and is back on its interval after a good one", async () => {
    const clock = new ManualClock();
    let fail = 6;
    const driver = makeDriver(() =>
      fail-- > 0 ? Promise.reject(new ProtocolError("HTTP 500")) : Promise.resolve(SNAP),
    );
    const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    for (let i = 0; i < 6; i++) {
      await clock.tick();
    }
    expect(driver.polls).toBe(7);
    expect(clock.delays).toEqual([20_000, 40_000, 80_000, BACKOFF_MAX_MS, BACKOFF_MAX_MS, BACKOFF_MAX_MS, 10_000]);
    expect(nextPollMs(3_600_000, 3)).toBe(3_600_000);
    expect(nextPollMs(10_000, 2_000)).toBe(BACKOFF_MAX_MS);
  });

  it("warns once for a repeated protocol error, then only debug", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.reject(new ProtocolError("unexpected answer")));
    const deps = makeDeps(clock);
    const r = new ProgramRunner("fake-a", driver, makeTree(), deps, 10_000, vi.fn());
    r.start();
    await flush();
    await clock.tick();
    await clock.tick();
    expect(deps.lines.filter(l => l.level === "warn")).toHaveLength(1);
    expect(deps.lines.filter(l => l.level === "debug" && l.msg.includes("unexpected answer")).length).toBeGreaterThan(
      0,
    );
  });

  it("keeps running when the tree throws, and another runner is untouched", async () => {
    const clock = new ManualClock();
    const badTree = makeTree();
    badTree.sync.mockImplementation(() => Promise.reject(new TypeError("boom")));
    const good = makeDriver(() => Promise.resolve(SNAP));
    const bad = makeDriver(() => Promise.resolve(SNAP));
    const r1 = new ProgramRunner("bad", bad, badTree, makeDeps(clock), 10_000, vi.fn());
    const r2 = new ProgramRunner("good", good, makeTree(), makeDeps(clock), 10_000, vi.fn());
    r1.start();
    r2.start();
    await flush();
    await clock.tick();
    expect(bad.polls).toBe(2);
    expect(good.polls).toBe(2);
    expect(r2.online).toBe(true);
  });

  it("never runs two polls at once — a request during a poll gets one more poll right after it", async () => {
    const clock = new ManualClock();
    const releases: (() => void)[] = [];
    let running = 0;
    let most = 0;
    const driver = makeDriver(() => {
      running++;
      most = Math.max(most, running);
      return new Promise<ProgramSnapshot>(resolve => {
        releases.push(() => {
          running--;
          resolve(SNAP);
        });
      });
    });
    const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    void r.pollNow();
    void r.pollNow();
    await flush();
    expect(driver.polls).toBe(1);
    releases.shift()?.();
    await flush();
    // the two requests during the poll make ONE more, at once — not one interval later
    expect(driver.polls).toBe(2);
    expect(clock.timers.size).toBe(0);
    releases.shift()?.();
    await flush();
    expect(driver.polls).toBe(2);
    expect(clock.timers.size).toBe(1);
    expect(most).toBe(1);
  });

  it("asks the program again right after a command that came while a poll was running (B1)", async () => {
    const clock = new ManualClock();
    let paused = false;
    const releases: (() => void)[] = [];
    const driver = makeDriver(() => {
      // the program is read when the poll starts: a poll under way does not see a later command
      const seen = paused;
      return new Promise<ProgramSnapshot>(resolve => {
        releases.push(() => resolve({ ...SNAP, status: { ...SNAP.status, paused: seen } }));
      });
    });
    driver.command = (): Promise<void> => {
      paused = true;
      return Promise.resolve();
    };
    const tree = makeTree();
    const r = new ProgramRunner("fake-a", driver, tree, makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    await r.command({ kind: "pauseAll" });
    releases.shift()?.();
    await flush();
    releases.shift()?.();
    await flush();
    expect(tree.sync.mock.calls.map(([s]) => s.status.paused)).toEqual([false, true]);
  });

  describe("a program refuses to pause or resume a download", () => {
    const withStatus = (status: DownloadItem["status"]): ProgramSnapshot => ({
      ...SNAP,
      items: [{ key: "k1", name: "a", status, sizeBytes: 1, doneBytes: 1, speedBps: 0, etaSeconds: null, error: "" }],
    });
    const refusing = async (
      kind: "pause" | "resume",
      status: DownloadItem["status"],
      err: Error = new ProtocolError("not possible"),
    ): Promise<ProgramDriver & { polls: number }> => {
      const driver = makeDriver(() => Promise.resolve(withStatus(status)));
      driver.command = (): Promise<void> => Promise.reject(err);
      const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(new ManualClock()), 10_000, vi.fn());
      await r.pollNow();
      await r.command({ kind, key: "k1" });
      return driver;
    };

    it("is no failure when it stands or runs already, as the program's next answer says", async () => {
      for (const status of ["paused", "completed", "failed"] as const) {
        expect((await refusing("pause", status)).polls).toBe(2);
      }
      for (const status of ["downloading", "waiting", "queued", "seeding", "completed"] as const) {
        expect((await refusing("resume", status)).polls).toBe(2);
      }
    });

    it("is a failure when the download does not do what the user asked", async () => {
      await expect(refusing("pause", "downloading")).rejects.toThrow("not possible");
      await expect(refusing("pause", "postprocessing")).rejects.toThrow("not possible");
      await expect(refusing("resume", "paused")).rejects.toThrow("not possible");
      await expect(refusing("resume", "failed")).rejects.toThrow("not possible");
    });

    it("stays a failure when the program was not reached", async () => {
      await expect(refusing("pause", "paused", new UnreachableError("gone"))).rejects.toThrow("gone");
    });

    it("stays a failure for a download the program does not list and for every other command", async () => {
      const driver = makeDriver(() => Promise.resolve(withStatus("paused")));
      driver.command = (): Promise<void> => Promise.reject(new ProtocolError("not possible"));
      const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(new ManualClock()), 10_000, vi.fn());
      await r.pollNow();
      await expect(r.command({ kind: "pause", key: "other" })).rejects.toThrow("not possible");
      await expect(r.command({ kind: "remove", key: "k1" })).rejects.toThrow("not possible");
    });
  });

  it("polls immediately after a command", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.resolve(SNAP));
    const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    await r.command({ kind: "pause", key: "k1" });
    await flush();
    expect(driver.commands).toEqual([{ kind: "pause", key: "k1" }]);
    expect(driver.polls).toBe(2);
  });

  it("stop clears the timer, closes the driver and marks the program Unknown", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.resolve(SNAP));
    const close = vi.spyOn(driver, "close");
    const tree = makeTree();
    const r = new ProgramRunner("fake-a", driver, tree, makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    await r.stop();
    expect(clock.timers.size).toBe(0);
    expect(close).toHaveBeenCalled();
    expect(tree.markOffline).toHaveBeenLastCalledWith("Unknown");
    await clock.tick();
    expect(driver.polls).toBe(1);
  });

  it("stops once — a second stop gets the same stop and writes nothing again", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.resolve(SNAP));
    const close = vi.spyOn(driver, "close");
    const tree = makeTree();
    const r = new ProgramRunner("fake-a", driver, tree, makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    const first = r.stop();
    expect(r.stop()).toBe(first);
    await first;
    await r.stop();
    expect(close).toHaveBeenCalledTimes(1);
    expect(tree.markOffline).toHaveBeenCalledTimes(1);
  });

  it("uses a push notification only to poll at once", async () => {
    const clock = new ManualClock();
    let push: () => void = () => undefined;
    const driver = makeDriver(() => Promise.resolve(SNAP));
    driver.subscribe = (cb: () => void): (() => void) => {
      push = cb;
      return () => undefined;
    };
    const r = new ProgramRunner("fake-a", driver, makeTree(), makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    push();
    await flush();
    expect(driver.polls).toBe(2);
  });

  it("redacts credentials in the reason text", async () => {
    const clock = new ManualClock();
    const driver = makeDriver(() => Promise.reject(new ProtocolError("GET http://u:secret@h/api?apikey=abc failed")));
    const tree = makeTree();
    const r = new ProgramRunner("fake-a", driver, tree, makeDeps(clock), 10_000, vi.fn());
    r.start();
    await flush();
    expect(tree.markOffline).toHaveBeenCalledWith("GET http://***@h/api?apikey=*** failed");
  });
});

describe("ProgramRunner — result of a card change and the login warning", () => {
  it("writes the first answer after a card change on info, once, with product and version", async () => {
    const clock = new ManualClock();
    const deps = makeDeps(clock);
    const r = new ProgramRunner(
      "fake-a",
      makeDriver(() => Promise.resolve(SNAP)),
      makeTree(),
      deps,
      10_000,
      vi.fn(),
    );
    r.announceNextResult("Fake");
    r.start();
    await flush();
    await clock.tick();
    expect(deps.lines.filter(l => l.level === "info").map(l => l.msg)).toEqual(["fake-a: answering (Fake 1)"]);
  });

  it("writes no answer line without a card change — reaching a program again is a state (debug)", async () => {
    const clock = new ManualClock();
    const deps = makeDeps(clock);
    const r = new ProgramRunner(
      "fake-a",
      makeDriver(() => Promise.resolve(SNAP)),
      makeTree(),
      deps,
      10_000,
      vi.fn(),
    );
    r.start();
    await flush();
    expect(deps.lines.filter(l => l.level === "info")).toHaveLength(0);
    expect(deps.lines.map(l => l.msg)).toContain("[fake-a] reachable");
    expect(deps.lines.map(l => l.msg)).toContain("[fake-a] polled: 0 download(s)");
  });

  it("leaves the product version out when the program names none", async () => {
    const clock = new ManualClock();
    const deps = makeDeps(clock);
    const snap = { ...SNAP, status: { ...SNAP.status, version: "" }, complete: false };
    const r = new ProgramRunner(
      "fake-a",
      makeDriver(() => Promise.resolve(snap)),
      makeTree(),
      deps,
      10_000,
      vi.fn(),
    );
    r.announceNextResult("Fake");
    r.start();
    await flush();
    expect(deps.lines.filter(l => l.level === "info").map(l => l.msg)).toEqual(["fake-a: answering (Fake)"]);
    expect(deps.lines.map(l => l.msg)).toContain("[fake-a] polled: 0 download(s), lists incomplete");
  });

  it("writes an unreachable program after a card change on info — later misses stay on debug", async () => {
    const clock = new ManualClock();
    const deps = makeDeps(clock);
    const driver = makeDriver(() => Promise.reject(new UnreachableError("timeout")));
    const r = new ProgramRunner("fake-a", driver, makeTree(), deps, 10_000, vi.fn());
    r.announceNextResult("Fake");
    r.start();
    await flush();
    await clock.tick();
    expect(deps.lines.filter(l => l.level === "info").map(l => l.msg)).toEqual(["fake-a: not reachable — timeout"]);
    expect(deps.lines.filter(l => l.level === "debug").map(l => l.msg)).toContain("[fake-a] not reachable: timeout");
  });

  it("warns a failure after a card change even inside the warn window of the same text", async () => {
    const clock = new ManualClock();
    const deps = { ...makeDeps(clock), now: () => 0 };
    const driver = makeDriver(() => Promise.reject(new ProtocolError("bad answer")));
    const r = new ProgramRunner("fake-a", driver, makeTree(), deps, 10_000, vi.fn());
    r.start();
    await flush();
    r.announceNextResult("Fake");
    await clock.tick();
    expect(deps.lines.filter(l => l.level === "warn")).toHaveLength(2);
  });

  it("names in the login warning what the card holds, and the action of its dialog", async () => {
    const clock = new ManualClock();
    const reports: [string, string, string][] = [];
    const deps = {
      ...makeDeps(clock),
      problems: { report: (k: string, t: string, a: string) => void reports.push([k, t, a]) },
    };
    const driver = makeDriver(() => Promise.reject(new AuthError("transmission: login rejected")));
    const hint = { cause: "no login is set on its card", action: "switch on the login on its card" };
    const r = new ProgramRunner("tr-a", driver, makeTree(), deps, 10_000, vi.fn(), hint);
    r.announceNextResult("Transmission");
    r.start();
    await flush();
    expect(reports).toEqual([
      [
        "auth:tr-a",
        "tr-a: transmission: login rejected (no login is set on its card) — not asked again until its card changes",
        "switch on the login on its card",
      ],
    ]);
    expect(deps.lines.filter(l => l.level === "info")).toHaveLength(0);
    await expect(r.command({ kind: "pauseAll" })).rejects.toThrow(
      "tr-a: the program refused the login — switch on the login on its card",
    );
  });

  it("leaves the cause out when the card holds a login", async () => {
    const clock = new ManualClock();
    const titles: string[] = [];
    const deps = { ...makeDeps(clock), problems: { report: (_k: string, t: string) => void titles.push(t) } };
    const driver = makeDriver(() => Promise.reject(new AuthError("401")));
    const r = new ProgramRunner("q-a", driver, makeTree(), deps, 10_000, vi.fn(), { action: "check it" });
    r.start();
    await flush();
    expect(titles).toEqual(["q-a: 401 — not asked again until its card changes"]);
  });
});

describe("ProgramRunner: a removal that waits until the program has processed the download (core decision D-04)", () => {
  const JOB: DownloadItem = {
    key: "k",
    name: "A name",
    status: "postprocessing",
    sizeBytes: 100,
    doneBytes: 100,
    speedBps: null,
    etaSeconds: null,
    error: "",
  };

  /** A program with one download, asked by a runner. */
  interface World {
    r: ProgramRunner;
    /** The commands the driver got. */
    commands: Command[];
    /** What its driver did before the download was removed. */
    prepared: string[];
    lines: { level: string; msg: string }[];
    /** What the driver says of the removal, what the program lists, and what the driver's calls fail with. */
    now: { when: Removable; list: DownloadItem[]; complete: boolean; poll?: Error; prepare?: Error; command?: Error };
    /** One poll and all that follows from it. */
    poll: () => Promise<void>;
    press: (deleteFiles?: boolean) => Promise<string>;
    /** The program is through with the download, and the driver answers this. */
    ends: (when?: Removable, status?: Status) => void;
  }

  async function world(): Promise<World> {
    const now: World["now"] = { when: "waits", list: [JOB], complete: true };
    const clock = new ManualClock();
    const deps = makeDeps(clock);
    const prepared: string[] = [];
    const driver = makeDriver(() =>
      now.poll ? Promise.reject(now.poll) : Promise.resolve({ ...SNAP, items: now.list, complete: now.complete }),
    );
    driver.removable = () => now.when;
    driver.prepareRemoval = key => {
      prepared.push(key);
      return now.prepare ? Promise.reject(now.prepare) : Promise.resolve();
    };
    driver.command = cmd => {
      if (typeof now.when === "object") {
        return Promise.reject(new RefusedError(now.when.never));
      }
      driver.commands.push(cmd);
      return now.command ? Promise.reject(now.command) : Promise.resolve();
    };
    const r = new ProgramRunner("fake-a", driver, makeTree(), deps, 10_000, vi.fn());
    r.start();
    await flush();
    const poll = async (): Promise<void> => {
      await r.pollNow();
      await flush();
    };
    const press = async (deleteFiles = false): Promise<string> => {
      const said = await r.remove({ kind: "remove", key: "k", deleteFiles });
      await flush();
      return said;
    };
    const ends = (when: Removable = "now", status: Status = "completed"): void => {
      Object.assign(now, { when, list: now.list.map(i => ({ ...i, status })) });
    };
    return { r, commands: driver.commands, prepared, lines: deps.lines, now, poll, press, ends };
  }
  const REMOVE: Command = { kind: "remove", key: "k", deleteFiles: false };
  const loud = (w: World): string[] => w.lines.filter(l => l.level !== "debug").map(l => `${l.level}: ${l.msg}`);

  it("removes at once what can be removed now", async () => {
    const w = await world();
    w.now.when = "now";
    expect(await w.press()).toBe("removed");
    expect([w.commands, w.prepared]).toEqual([[REMOVE], []]);
    await w.poll();
    expect(w.commands).toEqual([REMOVE]);
  });

  it("sends nothing while the program works on it, however often it polls, and removes it once as soon as it can", async () => {
    const w = await world();
    expect(await w.press()).toBe("waits");
    await w.poll();
    await w.poll();
    expect([w.commands, loud(w)]).toEqual([[], []]);
    w.ends();
    await w.poll();
    expect(w.commands).toEqual([REMOVE]);
    expect(loud(w)).toEqual([`info: fake-a: removed "A name" from the program's list`]);
    // it is forgotten: a program that lists it for a moment longer is not asked again
    await w.poll();
    expect(w.commands).toEqual([REMOVE]);
  });

  it("prepares the program at the press and after every poll until the download has ended", async () => {
    const w = await world();
    await w.press();
    // the press, and the poll right after it
    expect(w.prepared).toEqual(["k", "k"]);
    await w.poll();
    expect(w.prepared).toEqual(["k", "k", "k"]);
    // paused with every byte it counts as completed, and the program still has to finish it
    w.ends("waits");
    await w.poll();
    expect(w.prepared).toHaveLength(4);
    w.ends();
    await w.poll();
    expect(w.prepared).toHaveLength(4);
  });

  it("decides only once the download has ended, whatever the driver says before", async () => {
    // SABnzbd puts a job back into its queue to load more for the repair: there a removal takes its files along
    for (const status of STATUSES) {
      const ended = ["completed", "seeding", "failed"].includes(status);
      const w = await world();
      await w.press();
      w.ends("now", status);
      await w.poll();
      expect(w.commands, status).toEqual(ended ? [REMOVE] : []);

      const never = await world();
      await never.press();
      never.ends({ never: "it cannot" }, status);
      await never.poll();
      expect(loud(never), status).toHaveLength(ended ? 1 : 0);
      never.ends();
      await never.poll();
      expect(never.commands, status).toEqual(ended ? [] : [REMOVE]);
    }
  });

  it("reads the program again right after a removal that waited", async () => {
    const w = await world();
    await w.press();
    w.ends();
    const polls = (): number => w.lines.filter(l => l.msg.includes("polled")).length;
    const before = polls();
    await w.poll();
    expect(polls()).toBe(before + 2);
  });

  it("gives up with the driver's reason when the program can remove it no more as asked", async () => {
    const w = await world();
    await w.press();
    w.ends({ never: "it deletes the files of a failed download" }, "failed");
    await w.poll();
    expect(w.commands).toEqual([]);
    const line = `warn: fake-a: removed "A name" from the program's list failed — it deletes the files of a failed download`;
    expect(loud(w)).toEqual([line]);
    // forgotten: nothing is sent when it could be removed later
    w.ends();
    await w.poll();
    expect([w.commands, loud(w)]).toEqual([[], [line]]);
  });

  it("forgets a download two complete polls in a row do not list, and no sooner", async () => {
    // [what the polls after the press list: the download, nothing, or nothing in an incomplete answer; still kept]
    const table: [string, boolean][] = [
      ["nothing", true],
      ["nothing incomplete incomplete", true],
      ["nothing listed nothing", true],
      ["incomplete incomplete incomplete", true],
      ["nothing nothing", false],
      ["nothing incomplete nothing", false],
    ];
    for (const [polls, kept] of table) {
      const w = await world();
      await w.press();
      for (const poll of polls.split(" ")) {
        Object.assign(w.now, { list: poll === "listed" ? [JOB] : [], complete: poll !== "incomplete" });
        await w.poll();
      }
      Object.assign(w.now, { list: [JOB], complete: true });
      w.ends();
      await w.poll();
      expect(w.commands, polls).toEqual(kept ? [REMOVE] : []);
      expect(loud(w).filter(l => l.startsWith("warn"))).toEqual([]);
    }
  });

  it("changes nothing at a second press while the program works on it", async () => {
    const w = await world();
    expect([await w.press(), await w.press(true)]).toEqual(["waits", "waiting"]);
    w.now.when = { never: "not with its files" };
    expect(await w.press(true)).toBe("waiting");
    w.ends();
    await w.poll();
    expect(w.commands).toEqual([REMOVE]);
  });

  it("removes at once at a second press when the program can by then, and only once", async () => {
    const w = await world();
    await w.press();
    w.now.when = "now";
    expect(await w.press()).toBe("removed");
    expect(w.commands).toEqual([REMOVE]);
    w.ends();
    await w.poll();
    expect(w.commands).toEqual([REMOVE]);
  });

  it("keeps the removal when the one a second press sent fails", async () => {
    const w = await world();
    await w.press();
    Object.assign(w.now, { when: "now", command: new ProtocolError("not yet") });
    await expect(w.press()).rejects.toThrow("not yet");
    w.now.command = undefined;
    w.ends();
    await w.poll();
    expect(w.commands).toEqual([REMOVE, REMOVE]);
  });

  it("remembers nothing when the program refuses what the removal needs first", async () => {
    const w = await world();
    w.now.prepare = new ProtocolError("not resumed");
    await expect(w.press()).rejects.toThrow("not resumed");
    w.ends();
    await w.poll();
    expect(w.commands).toEqual([]);
  });

  it("remembers no removal once the program refused the login — it would never get its turn", async () => {
    const w = await world();
    w.now.poll = new AuthError("401");
    await w.poll();
    await expect(w.press()).rejects.toThrow("fake-a: the program refused the login");
    expect([w.prepared, w.commands]).toEqual([[], []]);
  });

  it("removes it with or without its files as it was asked for at the press", async () => {
    for (const deleteFiles of [false, true]) {
      const w = await world();
      await w.press(deleteFiles);
      await w.press(!deleteFiles);
      w.ends();
      await w.poll();
      expect(w.commands).toEqual([{ ...REMOVE, deleteFiles }]);
    }
  });

  it("tries a removal that failed again after every poll, and warns once", async () => {
    const w = await world();
    await w.press();
    w.now.prepare = new UnreachableError("gone away");
    await w.poll();
    const line = `warn: fake-a: removed "A name" from the program's list failed — gone away`;
    expect(loud(w)).toEqual([line]);
    w.ends();
    w.now.command = new UnreachableError("still away");
    await w.poll();
    await w.poll();
    expect([w.commands, loud(w)]).toEqual([[REMOVE, REMOVE], [line]]);
    expect(w.r.online).toBe(true);
    w.now.command = undefined;
    await w.poll();
    await w.poll();
    expect(w.commands).toEqual([REMOVE, REMOVE, REMOVE]);
    expect(loud(w)).toEqual([line, `info: fake-a: removed "A name" from the program's list`]);
  });

  it("sends nothing any more once the adapter stops", async () => {
    const w = await world();
    await w.press();
    w.ends();
    const polled = w.r.pollNow();
    await Promise.all([polled, w.r.stop()]);
    expect(w.commands).toEqual([]);
  });

  it("removes no second one once the adapter stops during the first", async () => {
    const w = await world();
    w.now.list = [JOB, { ...JOB, key: "l" }];
    await w.press();
    await w.r.remove({ ...REMOVE, key: "l" });
    await flush();
    const driver = (w.r as unknown as { driver: ProgramDriver }).driver;
    let stopped: Promise<void> | undefined;
    driver.command = cmd => {
      w.commands.push(cmd);
      stopped = w.r.stop();
      return Promise.resolve();
    };
    w.ends();
    await w.poll();
    await stopped;
    expect(w.commands).toEqual([REMOVE]);
  });
});
