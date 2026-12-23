import { EmulatedPause, memoryPauseStore, type PauseState } from "./emulated-pause";
import { ProtocolError } from "./errors";
import type { DownloadItem, ProgramSnapshot, Status } from "./model";

describe("EmulatedPause (plan § 5.3)", () => {
  it("stops what runs and remembers exactly those", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    const stopped: string[][] = [];
    await p.pause(["a", "b"], keys => {
      stopped.push(keys);
      return Promise.resolve(keys);
    });
    expect(stopped).toEqual([["a", "b"]]);
    expect(await store.load()).toEqual({ paused: true, keys: ["a", "b"] });
    expect(await p.observe(new Set())).toBe(true);
  });

  it("resumes only the remembered ones, never those the user had paused before", async () => {
    const store = memoryPauseStore({ paused: true, keys: ["a"] });
    const started: string[][] = [];
    await new EmulatedPause(store).resume(keys => {
      started.push(keys);
      return Promise.resolve();
    });
    expect(started).toEqual([["a"]]);
    expect(await store.load()).toEqual({ paused: false, keys: [] });
  });

  it("is paused even when nothing ran — new downloads must then be added stopped", async () => {
    const p = new EmulatedPause(memoryPauseStore());
    await p.pause([], keys => Promise.resolve(keys));
    expect(await p.isPaused()).toBe(true);
  });

  it("falls back to not paused when the user starts one of them in the program itself", async () => {
    const store = memoryPauseStore({ paused: true, keys: ["a", "b"] });
    const p = new EmulatedPause(store);
    expect(await p.observe(new Set(["b"]))).toBe(false);
    expect(await store.load()).toEqual({ paused: false, keys: [] });
  });

  it("survives a restart through its store and writes only on a change", async () => {
    const saved: PauseState[] = [];
    const store = {
      load: () => Promise.resolve({ paused: true, keys: ["x"] }),
      save: (s: PauseState): Promise<void> => {
        saved.push(s);
        return Promise.resolve();
      },
    };
    const p = new EmulatedPause(store);
    expect(await p.observe(new Set())).toBe(true);
    expect(await p.observe(new Set())).toBe(true);
    expect(saved).toEqual([]);
  });

  it("a second pause stops only what is new, and nothing is stopped or started for nothing", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    const calls: string[][] = [];
    const record = (keys: string[]): Promise<string[]> => {
      calls.push(keys);
      return Promise.resolve(keys);
    };
    await p.pause([], record);
    expect(calls).toEqual([]);
    await p.pause(["a"], record);
    await p.pause(["a", "b"], record);
    expect(calls).toEqual([["a"], ["b"]]);
    expect(await store.load()).toEqual({ paused: true, keys: ["a", "b"] });
    const idle = new EmulatedPause(memoryPauseStore({ paused: true, keys: [] }));
    await idle.resume(async keys => {
      await record(keys);
    });
    expect(calls).toHaveLength(2);
  });

  it("survives the poll right after the pause, while the program still lists the downloads as running (final review I2)", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    await p.pause(["a"], keys => Promise.resolve(keys));
    expect(await p.observe(new Set(["a"]))).toBe(true);
    expect(await p.observe(new Set(["a"]))).toBe(false);
  });

  it("is not paused while nobody paused it", async () => {
    const p = new EmulatedPause(memoryPauseStore());
    expect(await p.observe(new Set(["x"]))).toBe(false);
  });

  it("forgets keys the program no longer lists", async () => {
    const store = memoryPauseStore({ paused: true, keys: ["gone", "a"] });
    const p = new EmulatedPause(store);
    await p.observe(new Set(), new Set(["a"]));
    expect(await store.load()).toEqual({ paused: true, keys: ["a"] });
  });
  it("remembers only what the program really stopped — one that ended meanwhile does not lose the others (review B7)", async () => {
    const store = memoryPauseStore();
    await new EmulatedPause(store).pause(["a", "done", "b"], keys => Promise.resolve(keys.filter(k => k !== "done")));
    expect(await store.load()).toEqual({ paused: true, keys: ["a", "b"] });
  });

  it("resumes a download added stopped during the pause with the others (review B6)", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    await p.hold("x");
    expect(await store.load()).toEqual({ paused: false, keys: [] });
    await p.pause(["a"], keys => Promise.resolve(keys));
    await p.hold("n");
    await p.hold("n");
    expect(await store.load()).toEqual({ paused: true, keys: ["a", "n"] });
    const started: string[][] = [];
    await p.resume(keys => {
      started.push(keys);
      return Promise.resolve();
    });
    expect(started).toEqual([["a", "n"]]);
  });

  it("takes the next new stopped downloads when the program names no key — as many as were added, never a running one (review B6)", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    await p.observe(new Set(), new Set(["old"]));
    await p.pause([], keys => Promise.resolve(keys));
    await p.holdNext();
    await p.observe(new Set(), new Set(["old"]));
    expect(await store.load()).toEqual({ paused: true, keys: [] });
    await p.observe(new Set(["run"]), new Set(["old", "run", "new", "other"]));
    expect(await store.load()).toEqual({ paused: true, keys: ["new"] });
    await p.observe(new Set(), new Set(["old", "run", "new", "other", "later"]));
    expect(await store.load()).toEqual({ paused: true, keys: ["new"] });
  });

  it("expects nothing outside the pause and forgets an expected download when the pause ends (review B6)", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    await p.observe(new Set(), new Set());
    await p.holdNext();
    await p.pause([], keys => Promise.resolve(keys));
    await p.observe(new Set(), new Set(["early"]));
    expect(await store.load()).toEqual({ paused: true, keys: [] });
    await p.holdNext();
    await p.resume(() => Promise.resolve());
    await p.pause([], keys => Promise.resolve(keys));
    await p.observe(new Set(), new Set(["early", "mine"]));
    expect(await store.load()).toEqual({ paused: true, keys: [] });
  });

  describe("a paused program starts nothing, whoever adds or resumes a download (krobi 2026-12-23 11:44)", () => {
    const set = (...keys: string[]): Set<string> => new Set(keys);
    /**
     * @param store where the pause keeps its state
     * @returns a pause over `a`, which runs, and `idle`, which does not
     */
    const held = async (store = memoryPauseStore()): Promise<EmulatedPause> => {
      const p = new EmulatedPause(store);
      await p.observe(set("a"), set("a", "idle"));
      await p.pause(["a"], keys => Promise.resolve(keys));
      await p.observe(set(), set("a", "idle"));
      return p;
    };
    /** @returns what a poll stops */
    const stopper = (): { stopped: string[]; stop: (key: string) => Promise<void> } => {
      const stopped: string[] = [];
      return { stopped, stop: key => Promise.resolve(void stopped.push(key)) };
    };

    it("stops and holds a download another software added, once, and survives the poll that still lists it running", async () => {
      const store = memoryPauseStore();
      const p = await held(store);
      const { stopped, stop } = stopper();
      expect(await p.observe(set("n"), set("a", "idle", "n"), stop)).toBe(true);
      expect(await p.observe(set("n"), set("a", "idle", "n"), stop)).toBe(true);
      expect(stopped).toEqual(["n"]);
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "n"] });
    });

    it("leaves a download alone that did not run when the pause began and that the user starts in the program", async () => {
      const p = await held();
      const { stopped, stop } = stopper();
      expect(await p.observe(set("idle"), set("a", "idle"), stop)).toBe(true);
      expect(stopped).toEqual([]);
    });

    it("leaves what a resume that broke off already started running, and resumes the rest next time", async () => {
      const store = memoryPauseStore();
      const p = new EmulatedPause(store);
      await p.observe(set("a", "b"), set("a", "b"));
      await p.pause(["a", "b"], keys => Promise.resolve(keys));
      await p.observe(set(), set("a", "b"));
      const gone = new Error("gone");
      const start = (k: string): Promise<void> => (k === "b" ? Promise.reject(gone) : Promise.resolve());
      await expect(p.resumeEach(start, () => undefined)).rejects.toThrow(gone);
      const { stopped, stop } = stopper();
      expect(await p.observe(set("a"), set("a", "b"), stop)).toBe(true);
      expect(stopped).toEqual([]);
      expect(await store.load()).toEqual({ paused: true, keys: ["b"] });
    });

    it("after a restart takes only what is new since then for new", async () => {
      const p = new EmulatedPause(memoryPauseStore({ paused: true, keys: ["a"] }));
      const { stopped, stop } = stopper();
      await p.observe(set("b"), set("a", "b"), stop);
      expect(stopped).toEqual([]);
      await p.observe(set("b", "n"), set("a", "b", "n"), stop);
      expect(stopped).toEqual(["n"]);
    });

    it("stops one the program refused to stop as soon as it lets go, and names each refusal", async () => {
      const store = memoryPauseStore();
      const p = new EmulatedPause(store);
      await p.observe(set("a", "check"), set("a", "check"));
      await p.pause(["a", "check"], keys => Promise.resolve(keys.filter(k => k !== "check")));
      const refused: string[] = [];
      const no = new ProtocolError("initializing");
      await p.observe(
        set("check"),
        set("a", "check"),
        () => Promise.reject(no),
        k => refused.push(k),
      );
      expect(refused).toEqual(["check"]);
      const { stopped, stop } = stopper();
      await p.observe(set("check"), set("a", "check"), stop);
      expect(stopped).toEqual(["check"]);
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "check"] });
    });

    it("tries a stop that did not reach the program again with the next poll", async () => {
      const p = await held();
      const down = new Error("socket hang up");
      const list = set("a", "idle", "n");
      await expect(p.observe(set("n"), list, () => Promise.reject(down))).rejects.toBe(down);
      const { stopped, stop } = stopper();
      expect(await p.observe(set("n"), list, stop)).toBe(true);
      expect(stopped).toEqual(["n"]);
    });

    it("keeps a download resumed on its own for the end of the pause", async () => {
      const store = memoryPauseStore();
      const p = await held(store);
      const { stopped: started, stop: start } = stopper();
      await p.resumeOne("idle", start);
      await p.resumeOne("a", start);
      expect(started).toEqual([]);
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "idle"] });
      expect(await p.observe(set(), set("a", "idle"))).toBe(true);
    });

    it("does not take a download that runs in the pause for one the user started when he resumes it", async () => {
      const store = memoryPauseStore();
      const p = await held(store);
      await p.observe(set("idle"), set("a", "idle"));
      await p.resumeOne("idle", () => Promise.resolve());
      expect(await p.observe(set("idle"), set("a", "idle"))).toBe(true);
      expect(await store.load()).toEqual({ paused: true, keys: ["a"] });
    });

    it("leaves a download paused on its own stopped when the pause ends", async () => {
      const store = memoryPauseStore();
      const p = await held(store);
      const { stopped, stop } = stopper();
      await p.pauseOne("a", stop);
      expect(stopped).toEqual([]);
      expect(await store.load()).toEqual({ paused: true, keys: [] });
      await p.resumeOne("a", stop);
      expect(await store.load()).toEqual({ paused: true, keys: ["a"] });
    });

    it("pauses and resumes a download at once while the program is not paused", async () => {
      const p = new EmulatedPause(memoryPauseStore());
      const { stopped: calls, stop: call } = stopper();
      await p.pauseOne("a", call);
      await p.resumeOne("b", call);
      expect(calls).toEqual(["a", "b"]);
    });

    it("shows what it holds as paused, whatever the program still says", async () => {
      const item = (key: string, status: Status): DownloadItem => ({
        key,
        name: key,
        status,
        sizeBytes: 1,
        doneBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        error: "",
      });
      const snapshot: ProgramSnapshot = {
        status: { version: "1", paused: true, downloadBps: 0 },
        items: [item("a", "downloading"), item("idle", "downloading")],
        complete: true,
      };
      const statuses = (s: ProgramSnapshot): Status[] => s.items.map(i => i.status);
      expect(statuses((await held()).shown(snapshot))).toEqual(["paused", "downloading"]);
      expect(statuses(new EmulatedPause(memoryPauseStore()).shown(snapshot))).toEqual(["downloading", "downloading"]);
    });
  });

  it("pauseEach leaves the program unpaused when the very first stop fails on the way, not a pause of nothing", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    const down = new Error("socket hang up");
    await expect(
      p.pauseEach(
        ["a", "b"],
        () => Promise.reject(down),
        () => undefined,
      ),
    ).rejects.toBe(down);
    expect(await store.load()).toEqual({ paused: false, keys: [] });
  });

  it("stores a poll that forgets one download and takes a new one — the same number of keys, other ones", async () => {
    const store = memoryPauseStore({ paused: true, keys: ["a", "gone"] });
    const p = new EmulatedPause(store);
    await p.holdNext();
    await p.observe(new Set(), new Set(["a", "gone"]));
    await p.observe(new Set(), new Set(["a", "new"]));
    expect(await store.load()).toEqual({ paused: true, keys: ["a", "new"] });
    const started: string[][] = [];
    await p.resume(keys => {
      started.push(keys);
      return Promise.resolve();
    });
    expect(started).toEqual([["a", "new"]]);
  });
});
