import { ownId } from "./ids";
/** The adapter methods the state store needs. */
export interface KnownStatesAdapter {
  /** e.g. "dl-manager.0" */
  namespace: string;
  /** Reads every state matching a pattern. */
  getStates(pattern: string): Promise<Record<string, ioBroker.State | null | undefined>>;
  /** Writes a state. */
  setState(id: string, state: ioBroker.SettableState): Promise<unknown>;
}

interface Written {
  val: ioBroker.StateValue;
  ack: boolean;
  q: number;
}

/**
 * @param state a state to write
 * @returns what decides whether the next one differs from it
 */
function written(state: ioBroker.SettableState): Written {
  return { val: state.val ?? null, ack: state.ack === true, q: state.q ?? 0 };
}

/**
 * The adapter's own states, read once at start and then known from its own writes — the one place that decides
 * whether a value has to be written. `setStateChangedAsync` would read the database on every call.
 *
 * What this instance did not write itself is forgotten the moment it happens: a user or script write
 * ({@link KnownStates.forget}), so the next poll writes the program's value even when it is the one written before and
 * a lost command gets corrected; and a deleted object ({@link KnownStates.remove}), whose value js-controller deletes
 * with it, so a channel that comes back gets every value again.
 *
 * Whatever changes this memory for one state happens in the order it was asked for: a write waits for the one before,
 * compares when it is its turn and remembers its value once the database has it; forgetting waits its turn as well. Side
 * by side, the second of two values of one moment would compare with the value before the first, and stay away.
 */
export class KnownStates {
  private readonly last = new Map<string, Written>();
  /** The last one in line per state being written — it settles with its turn and never rejects. */
  private readonly turns = new Map<string, Promise<void>>();

  /** @param a the adapter */
  public constructor(private readonly a: KnownStatesAdapter) {}

  private full(id: string): string {
    return ownId(this.a.namespace, id);
  }

  /**
   * @param key the full id
   * @param task what is done once everything asked for this state before is done
   * @returns the task's own end
   */
  private async inTurn(key: string, task: () => Promise<void> | void): Promise<void> {
    const before = this.turns.get(key);
    let done: () => void = () => undefined;
    const turn = new Promise<void>(resolve => (done = resolve));
    this.turns.set(key, turn);
    try {
      if (before) {
        await before;
      }
      await task();
    } finally {
      if (this.turns.get(key) === turn) {
        this.turns.delete(key);
      }
      done();
    }
  }

  /**
   * The write itself, in its turn.
   *
   * @param key the full id
   * @param id the id as given
   * @param state the state
   * @param now what is remembered of it
   */
  private async write(key: string, id: string, state: ioBroker.SettableState, now: Written): Promise<void> {
    try {
      await this.a.setState(id, state);
      this.last.set(key, now);
    } catch (err: unknown) {
      // whether it reached the database is open: the next put writes
      this.last.delete(key);
      throw err;
    }
  }

  /** @returns when no write waits any more */
  public async idle(): Promise<void> {
    while (this.turns.size > 0) {
      await Promise.all(this.turns.values());
    }
  }

  /**
   * Reads the own states with one call, so a restart writes nothing blindly.
   *
   * @param deviceId only the states below this device — it moved here, and the move writes past this memory
   */
  public async load(deviceId?: string): Promise<void> {
    const states = await this.a.getStates(`${deviceId === undefined ? this.a.namespace : this.full(deviceId)}.*`);
    if (deviceId === undefined) {
      this.last.clear();
    }
    for (const [id, st] of Object.entries(states)) {
      if (st) {
        this.last.set(id, { val: st.val, ack: st.ack, q: st.q ?? 0 });
      }
    }
  }

  /**
   * @param id own or full id
   * @returns the value as this instance knows it, undefined for a state it holds no value of
   */
  public get(id: string): ioBroker.StateValue | undefined {
    return this.last.get(this.full(id))?.val;
  }

  /**
   * Writes a state only when it differs from what this instance knows of it.
   *
   * @param id own or full id
   * @param state the state
   */
  public put(id: string, state: ioBroker.SettableState): Promise<void> {
    const key = this.full(id);
    const now = written(state);
    return this.inTurn(key, () => {
      const was = this.last.get(key);
      if (was && was.val === now.val && was.ack === now.ack && was.q === now.q) {
        return undefined;
      }
      return this.write(key, id, state, now);
    });
  }

  /**
   * Writes a state unconditionally (an event, a command echo) and remembers it.
   *
   * @param id own or full id
   * @param state the state
   */
  public set(id: string, state: ioBroker.SettableState): Promise<void> {
    const key = this.full(id);
    return this.inTurn(key, () => this.write(key, id, state, written(state)));
  }

  /**
   * Forgets a state at once, or after the writes that are still under way for it.
   *
   * @param key the full id
   */
  private drop(key: string): void {
    if (this.turns.has(key)) {
      void this.inTurn(key, () => void this.last.delete(key)).catch(() => undefined);
    } else {
      this.last.delete(key);
    }
  }

  /**
   * Someone else wrote this state — its next put writes, whatever this instance wrote before.
   *
   * @param id own or full id
   */
  public forget(id: string): void {
    this.drop(this.full(id));
  }

  /**
   * The object is deleted, and js-controller deletes its value with it (with `recursive` the children's as well).
   *
   * @param id own or full id
   * @param opts options of the delete
   * @param opts.recursive whether the children went too
   */
  public remove(id: string, opts: { recursive: boolean }): void {
    const key = this.full(id);
    // a state on its way for the first time is not remembered yet
    for (const k of new Set([...this.last.keys(), ...this.turns.keys()])) {
      if (k === key || (opts.recursive && k.startsWith(`${key}.`))) {
        this.drop(k);
      }
    }
  }
}
