import { ProtocolError } from "./errors";
import type { ProgramSnapshot } from "./model";
import { heldStatus } from "./status";

/** What an emulated pause has to remember across a restart. */
export interface PauseState {
  /** The adapter paused the program. */
  paused: boolean;
  /** The downloads the pause holds — only these are resumed. */
  keys: string[];
  /** What a resume that broke off has started already — it runs on; left out while there is none. */
  started?: string[];
}

/**
 * @param state a state
 * @returns a copy of its own, `started` only while it names a download
 */
const copyOf = (state: PauseState): PauseState => ({
  paused: state.paused,
  keys: [...state.keys],
  ...(state.started?.length ? { started: [...state.started] } : {}),
});

/** Where the state lives (the `paused` datapoint's object `native`, written only on a change). */
export interface PauseStore {
  /** Reads the state. */
  load(): Promise<PauseState>;
  /** Writes the state. */
  save(state: PauseState): Promise<void>;
}

/**
 * @param initial starting state
 * @returns a store in memory (tests, or a program without an object yet)
 */
export function memoryPauseStore(initial: PauseState = { paused: false, keys: [] }): PauseStore {
  let state = copyOf(initial);
  return {
    load: () => Promise.resolve(copyOf(state)),
    save: s => {
      state = copyOf(s);
      return Promise.resolve();
    },
  };
}

/**
 * A global pause for programs that do not have one (every one but JDownloader, Deluge, SABnzbd, NZBGet, pyLoad and
 * qBittorrent from 5.3 on): stop what runs, remember exactly those, resume exactly those. While it holds, the program starts nothing, as with a pause of its
 * own (krobi 2026-12-23 11:44; how those programs treat a single start: recordings `paused-single-started`): a download
 * added or started meanwhile, by whomever, also while the adapter was away, is stopped and runs when the pause ends.
 */
export class EmulatedPause {
  private state: PauseState | null = null;
  /** Stopped since the last poll — the next one may still list them as running (aria2 unregisters from trackers first). */
  private fresh = new Set<string>();
  /** Downloads added stopped whose key the program did not name — the next new stopped ones are theirs. */
  private expected = 0;
  /** Every key of the last poll, to tell a new download. */
  private listed: ReadonlySet<string> | null = null;

  /** @param store where the state survives a restart */
  public constructor(private readonly store: PauseStore) {}

  /** @returns whether the adapter holds the program paused */
  public async isPaused(): Promise<boolean> {
    return (await this.load()).paused;
  }

  /**
   * @param running keys of the downloads that run or wait now
   * @param stop stops these downloads in the program and returns the ones it stopped (one may have ended meanwhile, one
   *   the program refused is tried again with the next poll)
   */
  public async pause(running: readonly string[], stop: (keys: string[]) => Promise<string[]>): Promise<void> {
    const s = await this.load();
    let add = running.filter(k => !s.keys.includes(k));
    if (add.length) {
      add = await stop(add);
    }
    this.fresh = new Set(add);
    await this.write({ paused: true, keys: [...s.keys, ...add] });
  }

  /**
   * `pause` for a program that stops one download per call: one it refuses (ended or gone meanwhile, a
   * `ProtocolError`) runs on and is skipped; any other failure ends the command — after the downloads stopped up to
   * then are remembered, so the resume starts them too. A failure before the first stop leaves the pause as it was.
   *
   * @param running keys of the downloads that run or wait now
   * @param stopOne stops one download in the program
   * @param refused hears a download the program refused to stop
   */
  public async pauseEach(
    running: readonly string[],
    stopOne: (key: string) => Promise<unknown>,
    refused: (key: string, err: ProtocolError) => void,
  ): Promise<void> {
    let failure: { err: unknown } | undefined;
    await this.pause(running, async keys => {
      const stopped: string[] = [];
      for (const k of keys) {
        try {
          await stopOne(k);
          stopped.push(k);
        } catch (err: unknown) {
          if (err instanceof ProtocolError) {
            refused(k, err);
            continue;
          }
          if (!stopped.length) {
            throw err;
          }
          failure = { err };
          break;
        }
      }
      return stopped;
    });
    if (failure) {
      throw failure.err;
    }
  }

  /**
   * The user pauses one download. One the pause holds is stopped already — it is no longer the pause's and stays
   * stopped when that ends.
   *
   * @param key the download
   * @param stop stops it in the program
   */
  public async pauseOne(key: string, stop: (key: string) => Promise<unknown>): Promise<void> {
    const s = await this.load();
    if (!s.paused || !s.keys.includes(key)) {
      await stop(key);
    }
    if (s.paused) {
      this.fresh.add(key);
      const others = (keys: string[] = []): string[] => keys.filter(k => k !== key);
      await this.write({ paused: true, keys: others(s.keys), started: others(s.started) });
    }
  }

  /**
   * The user resumes one download. In a paused program it starts with the others when the pause ends, unless a resume
   * that broke off started it already.
   *
   * @param key the download
   * @param start starts it in the program
   */
  public async resumeOne(key: string, start: (key: string) => Promise<unknown>): Promise<void> {
    const s = await this.load();
    if (!s.paused) {
      await start(key);
    } else if (!s.started?.includes(key)) {
      await this.hold(key);
    }
  }

  /**
   * @param snapshot a poll
   * @returns it, with what the pause holds shown as stopped — a program may list a download as running for a moment
   *   after its stop
   */
  public shown(snapshot: ProgramSnapshot): ProgramSnapshot {
    if (!this.state?.paused) {
      return snapshot;
    }
    const held = new Set(this.state.keys);
    const items = snapshot.items.map(i => (held.has(i.key) ? { ...i, status: heldStatus(i.status) } : i));
    return { ...snapshot, items };
  }

  /** @param key a download the adapter added stopped because it holds the program paused — resumed with the others */
  public async hold(key: string): Promise<void> {
    const s = await this.load();
    if (s.paused && !s.keys.includes(key)) {
      await this.write({ ...s, keys: [...s.keys, key] });
    }
  }

  /** A download was added stopped, but the program names no key (qBittorrent loads a link later): a later poll does. */
  public async holdNext(): Promise<void> {
    if ((await this.load()).paused) {
      this.expected++;
    }
  }

  /** @param start starts these downloads in the program */
  public async resume(start: (keys: string[]) => Promise<void>): Promise<void> {
    const s = await this.load();
    if (s.keys.length) {
      await start([...s.keys]);
    }
    await this.write({ paused: false, keys: [] });
  }

  /**
   * `resume` for a program that starts one download per call: one it refuses (gone meanwhile) is skipped; any other
   * failure ends the command and keeps the pause for the downloads not started yet — a started one no longer counts as
   * held and runs on.
   *
   * @param startOne starts one download in the program
   * @param refused hears a download the program refused to start
   */
  public async resumeEach(
    startOne: (key: string) => Promise<unknown>,
    refused: (key: string, err: ProtocolError) => void,
  ): Promise<void> {
    const s = await this.load();
    const left = [...s.keys];
    const started = [...(s.started ?? [])];
    while (left.length) {
      try {
        await startOne(left[0]);
        started.push(left[0]);
      } catch (err: unknown) {
        if (!(err instanceof ProtocolError)) {
          await this.write({ paused: true, keys: left, started });
          throw err;
        }
        refused(left[0], err);
      }
      left.shift();
    }
    await this.write({ paused: false, keys: [] });
  }

  /**
   * One poll's view: while the pause holds, forgets gone downloads, takes new stopped ones the adapter added without a
   * key, and stops and holds every one that runs. A stop the program refuses (`ProtocolError`) or that does not reach it
   * is tried again with the next poll.
   *
   * @param running keys that run or wait now — not one that is only checked: a check is no start, and one the user had
   *   stopped before stands again after it
   * @param listed every key the program lists
   * @param stopOne stops one download in the program
   * @param refused hears a download the program refused to stop
   * @returns whether the program counts as paused
   */
  public async observe(
    running: ReadonlySet<string>,
    listed: ReadonlySet<string>,
    stopOne: (key: string) => Promise<unknown>,
    refused?: (key: string, err: ProtocolError) => void,
  ): Promise<boolean> {
    const s = await this.load();
    const before = this.listed;
    this.listed = listed;
    if (!s.paused) {
      return false;
    }
    const spared = new Set([...this.fresh, ...(s.started ?? [])]);
    this.fresh = new Set();
    const kept = s.keys.filter(k => listed.has(k));
    const added =
      this.expected && before
        ? [...listed].filter(k => !before.has(k) && !running.has(k) && !kept.includes(k)).slice(0, this.expected)
        : [];
    this.expected -= added.length;
    await this.write({ paused: true, keys: [...kept, ...added], started: s.started?.filter(k => listed.has(k)) });
    for (const key of running) {
      if (spared.has(key)) {
        continue;
      }
      try {
        await stopOne(key);
      } catch (err: unknown) {
        if (!(err instanceof ProtocolError)) {
          throw err;
        }
        refused?.(key, err);
        continue;
      }
      this.fresh.add(key);
      await this.hold(key);
    }
    return true;
  }

  private async load(): Promise<PauseState> {
    if (!this.state) {
      this.state = copyOf(await this.store.load());
    }
    return this.state;
  }

  private async write(next: PauseState): Promise<void> {
    const same = (a: string[] = [], b: string[] = []): boolean =>
      a.length === b.length && a.every((k, i) => k === b[i]);
    const s = this.state;
    if (s && s.paused === next.paused && same(s.keys, next.keys) && same(s.started, next.started)) {
      return;
    }
    if (!next.paused) {
      this.expected = 0;
    }
    this.state = copyOf(next);
    await this.store.save(this.state);
  }
}

/** The object access an emulated pause needs to keep its state. */
export interface PauseObjectAdapter {
  /** Reads an object by its full id. */
  getForeignObjectAsync(id: string): Promise<ioBroker.Object | null | undefined>;
  /** Replaces an object completely — a merge would keep stale keys in the list. */
  setForeignObject(id: string, obj: ioBroker.SettableObject): Promise<unknown>;
}

/**
 * The emulated pause of one program keeps its state in the `native` of that program's `paused` datapoint — written
 * only on a change, read back after a restart (plan § 5.3). Nothing is stored while the object does not exist.
 *
 * @param adapter object access
 * @param id full id of the `paused` datapoint
 * @returns the store
 */
export function objectPauseStore(adapter: PauseObjectAdapter, id: string): PauseStore {
  return {
    load: async () => {
      const saved: unknown = (await adapter.getForeignObjectAsync(id))?.native?.emulatedPause;
      const s = saved && typeof saved === "object" ? (saved as Partial<PauseState>) : {};
      const texts = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
      return copyOf({ paused: s.paused === true, keys: texts(s.keys), started: texts(s.started) });
    },
    save: async state => {
      const obj = await adapter.getForeignObjectAsync(id);
      if (!obj) {
        return;
      }
      obj.native = { ...obj.native, emulatedPause: copyOf(state) };
      await adapter.setForeignObject(id, obj);
    },
  };
}
