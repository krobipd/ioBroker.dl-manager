import { ProtocolError } from "./errors";
import type { ProgramSnapshot } from "./model";
import { heldStatus } from "./status";

/** What an emulated pause has to remember across a restart. */
export interface PauseState {
  /** The adapter paused the program. */
  paused: boolean;
  /** The downloads the pause stopped — only these are resumed. */
  keys: string[];
}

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
  let state: PauseState = { paused: initial.paused, keys: [...initial.keys] };
  return {
    load: () => Promise.resolve({ paused: state.paused, keys: [...state.keys] }),
    save: s => {
      state = { paused: s.paused, keys: [...s.keys] };
      return Promise.resolve();
    },
  };
}

/**
 * A global pause for programs that do not have one (Transmission, aria2, qBittorrent < 5.3 — plan § 5.3): stop what
 * runs, remember exactly those, resume exactly those. While it holds, the program starts nothing, as with a pause of its
 * own (krobi 2026-12-23 11:44): a download added meanwhile, by whomever, waits with the others, and one resumed on its
 * own runs when the pause ends. A held download the user starts in the program itself ends it.
 */
export class EmulatedPause {
  private state: PauseState | null = null;
  /** The poll right after a pause may still list the downloads as running (aria2 unregisters from trackers first). */
  private settling = false;
  /** Downloads added stopped whose key the program did not name — the next new stopped ones are theirs. */
  private expected = 0;
  /** Every key of the last poll, to tell a new download. */
  private listed: ReadonlySet<string> | null = null;
  /** What runs in spite of the pause, as far as the last poll and the commands since tell. */
  private running = new Set<string>();
  /**
   * The downloads that did not run when the pause began, or that a resume started before it broke off — never the
   * pause's to stop; null = the next poll tells.
   */
  private idle: Set<string> | null = null;

  /** @param store where the state survives a restart */
  public constructor(private readonly store: PauseStore) {}

  /** @returns whether the adapter holds the program paused */
  public async isPaused(): Promise<boolean> {
    return (await this.load()).paused;
  }

  /**
   * @param running keys of the downloads that run or wait now
   * @param stop stops these downloads in the program and returns the ones it stopped (one may have ended meanwhile)
   */
  public async pause(running: readonly string[], stop: (keys: string[]) => Promise<string[]>): Promise<void> {
    const s = await this.load();
    let add = running.filter(k => !s.keys.includes(k));
    if (add.length) {
      add = await stop(add);
    }
    this.settling = true;
    // one the program refused to stop is no idle one: the next poll that finds it running stops it
    const ran = new Set([...running, ...s.keys]);
    this.idle = this.listed && new Set([...this.listed].filter(k => !ran.has(k)));
    this.running = new Set(running.filter(k => !s.keys.includes(k) && !add.includes(k)));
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
      this.idle?.add(key);
      await this.write({ paused: true, keys: s.keys.filter(k => k !== key) });
    }
  }

  /**
   * The user resumes one download. In a paused program it starts with the others when the pause ends.
   *
   * @param key the download
   * @param start starts it in the program
   */
  public async resumeOne(key: string, start: (key: string) => Promise<unknown>): Promise<void> {
    if (!(await this.load()).paused) {
      await start(key);
    } else if (!this.running.has(key)) {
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
      await this.write({ paused: true, keys: [...s.keys, key] });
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
   * held, so the next poll neither takes it for one the user started nor stops it again.
   *
   * @param startOne starts one download in the program
   * @param refused hears a download the program refused to start
   */
  public async resumeEach(
    startOne: (key: string) => Promise<unknown>,
    refused: (key: string, err: ProtocolError) => void,
  ): Promise<void> {
    const left = [...(await this.load()).keys];
    while (left.length) {
      try {
        await startOne(left[0]);
      } catch (err: unknown) {
        if (!(err instanceof ProtocolError)) {
          await this.write({ paused: true, keys: left });
          throw err;
        }
        refused(left[0], err);
      }
      this.idle?.add(left[0]);
      left.shift();
    }
    await this.write({ paused: false, keys: [] });
  }

  /**
   * One poll's view: ends the pause when the user started a remembered download himself, forgets gone ones, takes
   * new stopped ones the adapter added without a key, stops and holds the ones that began to run since the pause. A
   * stop the program refuses (`ProtocolError`) or that does not reach it is tried again with the next poll.
   *
   * @param running keys that run or wait now
   * @param listed every key the program lists (omit when unknown)
   * @param stopOne stops one download in the program
   * @param refused hears a download the program refused to stop
   * @returns whether the program counts as paused
   */
  public async observe(
    running: ReadonlySet<string>,
    listed?: ReadonlySet<string>,
    stopOne?: (key: string) => Promise<unknown>,
    refused?: (key: string, err: ProtocolError) => void,
  ): Promise<boolean> {
    const s = await this.load();
    this.running = new Set(running);
    const before = this.listed;
    this.listed = listed ?? null;
    if (!s.paused) {
      return false;
    }
    const settling = this.settling;
    this.settling = false;
    if (!settling && s.keys.some(k => running.has(k))) {
      await this.write({ paused: false, keys: [] });
      return false;
    }
    const kept = listed ? s.keys.filter(k => listed.has(k)) : s.keys;
    const added =
      this.expected && listed && before
        ? [...listed].filter(k => !before.has(k) && !running.has(k) && !kept.includes(k)).slice(0, this.expected)
        : [];
    this.expected -= added.length;
    if (kept.length !== s.keys.length || added.length) {
      await this.write({ paused: true, keys: [...kept, ...added] });
    }
    // the first poll after a restart: what runs or not then is no news
    this.idle ??= new Set(listed);
    for (const key of stopOne ? running : []) {
      if (this.idle.has(key) || kept.includes(key)) {
        continue;
      }
      try {
        await stopOne?.(key);
      } catch (err: unknown) {
        if (!(err instanceof ProtocolError)) {
          throw err;
        }
        refused?.(key, err);
        continue;
      }
      this.running.delete(key);
      this.settling = true;
      await this.hold(key);
    }
    return true;
  }

  private async load(): Promise<PauseState> {
    if (!this.state) {
      const s = await this.store.load();
      this.state = { paused: s.paused, keys: [...s.keys] };
    }
    return this.state;
  }

  private async write(next: PauseState): Promise<void> {
    const s = this.state;
    if (
      s &&
      s.paused === next.paused &&
      s.keys.length === next.keys.length &&
      s.keys.every((k, i) => k === next.keys[i])
    ) {
      return;
    }
    if (!next.paused) {
      this.expected = 0;
      this.idle = null;
    }
    this.state = next;
    await this.store.save(next);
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
      return {
        paused: s.paused === true,
        keys: Array.isArray(s.keys) ? s.keys.filter((k): k is string => typeof k === "string") : [],
      };
    },
    save: async state => {
      const obj = await adapter.getForeignObjectAsync(id);
      if (!obj) {
        return;
      }
      obj.native = { ...obj.native, emulatedPause: { paused: state.paused, keys: [...state.keys] } };
      await adapter.setForeignObject(id, obj);
    },
  };
}
