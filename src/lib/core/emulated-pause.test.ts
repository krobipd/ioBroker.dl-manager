import { EmulatedPause, memoryPauseStore, type PauseState } from "./emulated-pause";
import { ProtocolError } from "./errors";
import type { DownloadItem, ProgramSnapshot, Status } from "./model";

/** A stop of a program that takes every one. */
const noStop = (): Promise<void> => Promise.resolve();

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
    expect(await p.observe(new Set(), new Set(["a", "b"]), noStop)).toBe(true);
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

  it("stops one of them again that the user starts in the program itself, and still resumes all of them", async () => {
    const store = memoryPauseStore({ paused: true, keys: ["a", "b"] });
    const p = new EmulatedPause(store);
    const stopped: string[] = [];
    const stop = (key: string): Promise<void> => Promise.resolve(void stopped.push(key));
    expect(await p.observe(new Set(["b"]), new Set(["a", "b"]), stop)).toBe(true);
    expect(stopped).toEqual(["b"]);
    expect(await store.load()).toEqual({ paused: true, keys: ["a", "b"] });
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
    expect(await p.observe(new Set(), new Set(["x"]), noStop)).toBe(true);
    expect(await p.observe(new Set(), new Set(["x"]), noStop)).toBe(true);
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
    const stopped: string[] = [];
    const stop = (key: string): Promise<void> => Promise.resolve(void stopped.push(key));
    expect(await p.observe(new Set(["a"]), new Set(["a"]), stop)).toBe(true);
    expect(stopped).toEqual([]);
    expect(await p.observe(new Set(["a"]), new Set(["a"]), stop)).toBe(true);
    expect(stopped).toEqual(["a"]);
  });

  it("is not paused while nobody paused it", async () => {
    const p = new EmulatedPause(memoryPauseStore());
    expect(await p.observe(new Set(["x"]), new Set(["x"]), noStop)).toBe(false);
  });

  it("forgets keys the program no longer lists", async () => {
    const store = memoryPauseStore({ paused: true, keys: ["gone", "a"] });
    const p = new EmulatedPause(store);
    await p.observe(new Set(), new Set(["a"]), noStop);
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
    await p.observe(new Set(), new Set(["old"]), noStop);
    await p.pause([], keys => Promise.resolve(keys));
    await p.holdNext();
    await p.observe(new Set(), new Set(["old"]), noStop);
    expect(await store.load()).toEqual({ paused: true, keys: [] });
    await p.observe(new Set(["run"]), new Set(["old", "run", "new", "other"]), noStop);
    expect(await store.load()).toEqual({ paused: true, keys: ["new", "run"] });
    await p.observe(new Set(), new Set(["old", "run", "new", "other", "later"]), noStop);
    expect(await store.load()).toEqual({ paused: true, keys: ["new", "run"] });
  });

  it("expects nothing outside the pause and forgets an expected download when the pause ends (review B6)", async () => {
    const store = memoryPauseStore();
    const p = new EmulatedPause(store);
    await p.observe(new Set(), new Set(), noStop);
    await p.holdNext();
    await p.pause([], keys => Promise.resolve(keys));
    await p.observe(new Set(), new Set(["early"]), noStop);
    expect(await store.load()).toEqual({ paused: true, keys: [] });
    await p.holdNext();
    await p.resume(() => Promise.resolve());
    await p.pause([], keys => Promise.resolve(keys));
    await p.observe(new Set(), new Set(["early", "mine"]), noStop);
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
      await p.observe(set("a"), set("a", "idle"), noStop);
      await p.pause(["a"], keys => Promise.resolve(keys));
      await p.observe(set(), set("a", "idle"), noStop);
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

    it("stops and holds a download that did not run when the pause began and that the user starts in the program", async () => {
      const store = memoryPauseStore();
      const p = await held(store);
      const { stopped, stop } = stopper();
      expect(await p.observe(set("idle"), set("a", "idle"), stop)).toBe(true);
      expect(stopped).toEqual(["idle"]);
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "idle"] });
    });

    it("leaves what a resume that broke off already started running, and resumes the rest next time", async () => {
      const store = memoryPauseStore();
      const p = new EmulatedPause(store);
      await p.observe(set("a", "b"), set("a", "b"), noStop);
      await p.pause(["a", "b"], keys => Promise.resolve(keys));
      await p.observe(set(), set("a", "b"), noStop);
      const gone = new Error("gone");
      const start = (k: string): Promise<void> => (k === "b" ? Promise.reject(gone) : Promise.resolve());
      await expect(p.resumeEach(start, () => undefined)).rejects.toThrow(gone);
      const { stopped, stop } = stopper();
      expect(await p.observe(set("a"), set("a", "b"), stop)).toBe(true);
      // the adapter restarts before the user tries again
      expect(await new EmulatedPause(store).observe(set("a"), set("a", "b"), stop)).toBe(true);
      expect(stopped).toEqual([]);
      expect(await store.load()).toEqual({ paused: true, keys: ["b"], started: ["a"] });
      // paused once more, it is one of the pause's again
      await p.pause(["a"], keys => Promise.resolve(keys));
      expect(await store.load()).toEqual({ paused: true, keys: ["b", "a"] });
    });

    it("no longer spares a download a broken-off resume started once the user paused it or it is gone", async () => {
      const state = { paused: true, keys: ["b"], started: ["a", "gone"] };
      const store = memoryPauseStore(state);
      const p = new EmulatedPause(store);
      const { stopped, stop } = stopper();
      await p.observe(set("a"), set("a", "b"), stop);
      expect(await store.load()).toEqual({ ...state, started: ["a"] });
      await p.pauseOne("a", stop);
      expect(await store.load()).toEqual({ paused: true, keys: ["b"] });
      // the poll right after may still list it as running
      await p.observe(set("a"), set("a", "b"), stop);
      expect(stopped).toEqual(["a"]);
      expect(await store.load()).toEqual({ paused: true, keys: ["b"] });
      await p.resumeOne("a", stop);
      expect(await store.load()).toEqual({ paused: true, keys: ["b", "a"] });
    });

    it("after a restart stops and holds what was started while the adapter was away", async () => {
      const store = memoryPauseStore({ paused: true, keys: ["a"] });
      const p = new EmulatedPause(store);
      const { stopped, stop } = stopper();
      await p.observe(set("b"), set("a", "b"), stop);
      expect(stopped).toEqual(["b"]);
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "b"] });
    });

    it("stops one the program refused to stop as soon as it lets go, and names each refusal", async () => {
      const store = memoryPauseStore();
      const p = new EmulatedPause(store);
      await p.observe(set("a", "check"), set("a", "check"), noStop);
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
      expect(await p.observe(set(), set("a", "idle"), noStop)).toBe(true);
    });

    it("does not hold a download that a broken-off resume started when the user resumes it on its own", async () => {
      const state = { paused: true, keys: ["a"], started: ["b"] };
      const store = memoryPauseStore(state);
      const p = new EmulatedPause(store);
      const { stopped: calls, stop: call } = stopper();
      await p.observe(set("b"), set("a", "b"), call);
      await p.resumeOne("b", call);
      expect(calls).toEqual([]);
      expect(await store.load()).toEqual(state);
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
    await p.observe(new Set(), new Set(["a", "gone"]), noStop);
    await p.observe(new Set(), new Set(["a", "new"]), noStop);
    expect(await store.load()).toEqual({ paused: true, keys: ["a", "new"] });
    const started: string[][] = [];
    await p.resume(keys => {
      started.push(keys);
      return Promise.resolve();
    });
    expect(started).toEqual([["a", "new"]]);
  });
});
