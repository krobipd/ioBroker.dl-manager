import { classify, ProtocolError } from "./errors";
import type { PauseObjectAdapter } from "./emulated-pause";
import { Serial } from "./serial";

/** What the adapter removed itself and the program may still list. */
export interface RemovalState {
  /** The run of the program these belong to — after a restart of the program a key may be another download. */
  session: string;
  /** Removals the program took. */
  taken: string[];
  /** Removals sent whose answer never came — whether the program took them only its list can tell. */
  asked: string[];
}

const NONE: RemovalState = { session: "", taken: [], asked: [] };

/**
 * @param state a state
 * @returns a copy of its own
 */
const copyOf = (state: RemovalState): RemovalState => ({
  session: state.session,
  taken: [...state.taken],
  asked: [...state.asked],
});

/**
 * @param state a state
 * @param key a download
 * @returns the state without it
 */
const without = (state: RemovalState, key: string): RemovalState => ({
  session: state.session,
  taken: state.taken.filter(k => k !== key),
  asked: state.asked.filter(k => k !== key),
});

/** Where the state lives (the `native` of the program's `downloads` folder, written only when a removal is open). */
export interface RemovalStore {
  /** Reads the state. */
  load(): Promise<RemovalState>;
  /** Writes the state. */
  save(state: RemovalState): Promise<void>;
}

/** @returns a store in memory (tests, or a program without an object yet) */
export function memoryRemovalStore(): RemovalStore {
  let state = copyOf(NONE);
  return {
    load: () => Promise.resolve(copyOf(state)),
    save: s => {
      state = copyOf(s);
      return Promise.resolve();
    },
  };
}

/** A removed download as the program lists it now. */
export interface Listed {
  /** It still ends — the program has not put it among its results yet. */
  running: boolean;
  /** The program itself calls it removed. */
  removed: boolean;
}

/**
 * The downloads the adapter removed from a program that lists a removed one on as a result (aria2). Core decision D-04
 * wants it gone from the program's list, so the adapter clears that entry — only its own: what the user removed in the
 * program himself stays. The state is written before the removal is sent, so a restart of the adapter in between leaves
 * no entry behind.
 */
export class OwnRemovals {
  private state: RemovalState | null = null;
  /** The writes of a command and of a poll under way, one after the other. */
  private readonly writes = new Serial();

  /**
   * @param store where the state survives a restart
   * @param session reads which run of the program answers, "" when it does not say
   */
  public constructor(
    private readonly store: RemovalStore,
    private readonly session: () => Promise<string>,
  ) {}

  /**
   * Sends one removal and remembers it.
   *
   * @param key the download
   * @param remove removes it in the program
   */
  public async remove(key: string, remove: () => Promise<unknown>): Promise<void> {
    const session = await this.session();
    await this.load();
    await this.change(s => {
      const same = s.session === session ? without(s, key) : NONE;
      return { session, taken: same.taken, asked: [...same.asked, key] };
    });
    try {
      await remove();
    } catch (err: unknown) {
      if (classify(err) !== "unreachable") {
        await this.change(s => without(s, key));
      }
      throw err;
    }
    // a poll may have settled it already
    await this.change(s => (s.asked.includes(key) ? { ...without(s, key), taken: [...s.taken, key] } : s));
  }

  /**
   * One poll's view: clears every own removal the program has ended.
   *
   * @param listed how the poll lists a download, undefined when it does not
   * @param clear takes one entry out of the program's results
   * @returns the downloads that are gone with it — the poll still listed them
   */
  public async settle(
    listed: (key: string) => Listed | undefined,
    clear: (key: string) => Promise<unknown>,
  ): Promise<ReadonlySet<string>> {
    const gone = new Set<string>();
    const { session, taken, asked } = await this.load();
    if (!taken.length && !asked.length) {
      return gone;
    }
    const now = await this.session();
    if (now === "" || now !== session) {
      await this.change(s => (s.session === session ? NONE : s));
      return gone;
    }
    for (const key of [...taken, ...asked]) {
      const entry = listed(key);
      if (entry?.running) {
        continue;
      }
      if (taken.includes(key) || entry?.removed) {
        try {
          await clear(key);
        } catch (err: unknown) {
          // the program lists no result of it (any more)
          if (!(err instanceof ProtocolError)) {
            throw err;
          }
        }
        gone.add(key);
      }
      await this.change(s => without(s, key));
    }
    return gone;
  }

  private async load(): Promise<RemovalState> {
    this.state ??= copyOf(await this.store.load());
    return this.state;
  }

  /**
   * @param next the state after the change, from the one that holds now
   * @returns when it is written
   */
  private change(next: (state: RemovalState) => RemovalState): Promise<void> {
    const state = next(this.state ?? NONE);
    this.state = state.taken.length || state.asked.length ? state : NONE;
    return this.writes.run(() => this.store.save(copyOf(this.state ?? NONE)));
  }
}

/**
 * @param adapter object access
 * @param id full id of the program's `downloads` folder
 * @returns the store in that object's `native`; nothing is stored while the object does not exist
 */
export function objectRemovalStore(adapter: PauseObjectAdapter, id: string): RemovalStore {
  return {
    load: async () => {
      const saved: unknown = (await adapter.getForeignObjectAsync(id))?.native?.ownRemovals;
      const s = saved && typeof saved === "object" ? (saved as Partial<RemovalState>) : {};
      const texts = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
      return {
        session: typeof s.session === "string" ? s.session : "",
        taken: texts(s.taken),
        asked: texts(s.asked),
      };
    },
    save: async state => {
      const obj = await adapter.getForeignObjectAsync(id);
      if (!obj) {
        return;
      }
      obj.native = { ...obj.native, ownRemovals: copyOf(state) };
      await adapter.setForeignObject(id, obj);
    },
  };
}
