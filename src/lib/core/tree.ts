import { tDesc, tName, tNameOf, tState, type I18nKey } from "../i18n";
import { forCapabilities, ITEM_DATAPOINTS, PROGRAM_DATAPOINTS, type DatapointDef } from "./datapoints";
import { ID_SCHEME } from "./device-id";
import { ItemIds } from "./ids";
import { shownKeys, type TreeOptions } from "./visibility";
import { transitions } from "./transitions";
import {
  STATUSES,
  type AdapterLog,
  type Capability,
  type DownloadItem,
  type ExtraDefinition,
  type ProgramSnapshot,
  type Removable,
  type Status,
} from "./model";

/** The adapter methods the tree uses — a seam, so the tests run against an in-memory store. */
export interface TreeAdapter {
  /** e.g. "dl-manager.0" */
  namespace: string;
  /** The adapter log. */
  log: AdapterLog;
  /** Merges into an object (own namespace or full id). */
  extendObject(id: string, obj: ioBroker.PartialObject): Promise<unknown>;
  /**
   * Removes an own object (with `recursive` its children and their values) the way the user's two deletion options
   * say — the adapter's removal goes through the fleet master `object-removal.ts`.
   */
  removeObject(id: string, opts: { recursive: boolean }): Promise<unknown>;
  /** An own object as the adapter holds it (read once at start) — no database read. */
  knownObject(id: string): unknown;
  /** Reads objects by pattern and type. */
  getForeignObjects(pattern: string, type: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>>;
  /** The value of an own state as the adapter holds it (read once at start) — no database read. */
  knownValue(id: string): ioBroker.StateValue | undefined;
  /** Writes a state. */
  setState(id: string, state: ioBroker.SettableState): Promise<unknown>;
  /** Writes a state only when the value or ack changed. */
  setStateChanged(id: string, state: ioBroker.SettableState): Promise<unknown>;
}

/** What one sync reports back. */
export interface ProgramEvents {
  /** Downloads that finished (completed or started seeding) in this sync. */
  finished: DownloadItem[];
  /** Downloads that failed in this sync. */
  failed: DownloadItem[];
  /** Download channels taken out of the object tree by the tree settings (scope and limit). */
  removedFromTree: number;
  /** The tree's first sync: what it finds finished ended while nobody asked the program. */
  first: boolean;
}

export type { TreeOptions, TreeScope } from "./visibility";

/** The driver facts the tree needs. */
export interface TreeDriver {
  /** Program type. */
  readonly type: string;
  /** Capabilities. */
  readonly capabilities: ReadonlySet<Capability>;
  /** Program-specific datapoints. */
  readonly extras: readonly ExtraDefinition[];
  /** When the download can be removed as core decision D-04 asks (`ProgramDriver.removable`). */
  removable?(key: string, deleteFiles: boolean): Removable;
}

/** More download channels than this per program get a warning — unless the limit keeps them at or below it. */
const WARN_ABOVE = 200;
const STATUS_LABEL: Readonly<Record<Status, I18nKey>> = {
  queued: "statusQueued",
  downloading: "statusDownloading",
  waiting: "statusWaiting",
  paused: "statusPaused",
  checking: "statusChecking",
  postprocessing: "statusPostprocessing",
  seeding: "statusSeeding",
  completed: "statusCompleted",
  failed: "statusFailed",
};

/** The channel of the "last" values, below a program's device and below `summary`. */
export const LAST_CHANNEL = "last";

/** @returns the object of the {@link LAST_CHANNEL} channel */
export function lastChannelObject(): ioBroker.PartialObject {
  return { type: "channel", common: { name: tName("channelLast") }, native: {} };
}

/**
 * @param items downloads that ended in one poll
 * @returns the one that ended last — by the program's finish time, else the last listed
 */
export function newest(items: readonly DownloadItem[]): DownloadItem | undefined {
  const at = (i: DownloadItem): number => i.finishedMs ?? -Infinity;
  return items.reduce<DownloadItem | undefined>((best, i) => (!best || at(i) >= at(best) ? i : best), undefined);
}

/**
 * The newest finished and the newest failed download of a poll into `<prefix>.last.finished*` / `.last.failed*` —
 * below a program's device and in the adapter's summary alike.
 *
 * @param setState writes a state
 * @param prefix the id the four states sit below
 * @param events what the poll found
 */
export async function writeLastEvents(
  setState: (id: string, state: ioBroker.SettableState) => Promise<unknown>,
  prefix: string,
  events: Pick<ProgramEvents, "finished" | "failed">,
): Promise<void> {
  const last = newest(events.finished);
  if (last) {
    await setState(`${prefix}.${LAST_CHANNEL}.finished`, { val: last.name, ack: true });
    await setState(`${prefix}.${LAST_CHANNEL}.finishedTime`, { val: last.finishedMs ?? Date.now(), ack: true });
  }
  const failed = newest(events.failed);
  if (failed) {
    await setState(`${prefix}.${LAST_CHANNEL}.failed`, { val: failed.name, ack: true });
    await setState(`${prefix}.${LAST_CHANNEL}.failedTime`, { val: Date.now(), ack: true });
  }
}

/**
 * Mirrors ONE program into the object tree: its device, its datapoints and one channel per download. Every object is
 * offered once per start (the adapter's `extendObject` writes only what differs), later only when it is new or
 * changed; values only when they changed. Nothing is removed from an incomplete poll.
 */
export class ProgramTree {
  private readonly dev: string;
  private readonly itemDefs: DatapointDef[];
  private readonly itemExtras: readonly ExtraDefinition[];
  private readonly programDefs: DatapointDef<ProgramSnapshot>[];
  private readonly programExtras: readonly ExtraDefinition[];
  private ids = new ItemIds(new Map());
  /**
   * Raw key → channel name; `fresh` once this start offered the channel's objects (a channel read from the database
   * gets them once, so a changed datapoint set or text reaches an existing installation).
   */
  private readonly known = new Map<string, { name: string; fresh: boolean; leftSig: boolean; removable?: boolean }>();
  /** The device still carries the removed list the 0.0.1 placeholder wrote (`native.removed`). */
  private leftRemoved = false;
  private warned = false;
  private prev: Map<string, Status> | null = null;
  private baselineFinished: number | null = null;
  /** The program stops: a sync under way writes no further download (the stop has to answer within `stopTimeout`). */
  private halted = false;

  /**
   * @param adapter the adapter seam
   * @param programId device id, e.g. `qbittorrent-nas`
   * @param programName the user's display name
   * @param driver capabilities and extras of the program's driver
   * @param opts adapter options that shape the tree (which downloads, how many)
   * @param scheme the device id follows the id scheme (`native.idScheme`) — not yet for a My.JDownloader program
   *   whose instance id is still unknown
   * @param withFiles whether removing a download of this program deletes its files (core decision D-04)
   */
  public constructor(
    private readonly adapter: TreeAdapter,
    private readonly programId: string,
    private readonly programName: string,
    private readonly driver: TreeDriver,
    private readonly opts: TreeOptions,
    private readonly scheme = true,
    private readonly withFiles: () => boolean = () => false,
  ) {
    this.dev = `${adapter.namespace}.${programId}`;
    this.itemDefs = forCapabilities(ITEM_DATAPOINTS, driver.capabilities);
    this.itemExtras = driver.extras.filter(e => e.level === "item");
    this.programDefs = forCapabilities(PROGRAM_DATAPOINTS, driver.capabilities);
    this.programExtras = driver.extras.filter(e => e.level === "program");
  }

  /** @returns the id of the program's online indicator */
  public onlineId(): string {
    return `${this.dev}.online`;
  }

  /**
   * @param channel the id segment of a download channel below `downloads`
   * @returns the program's raw key of that download, undefined for an unknown channel
   */
  public itemKey(channel: string): string | undefined {
    return this.ids.keyOf(channel);
  }

  /** Reads the stored channels and the last recorded finish. Runs before the first sync. */
  public async load(): Promise<void> {
    const channels = await this.adapter.getForeignObjects(`${this.dev}.downloads.*`, "channel");
    const stored = new Map<string, string>();
    for (const [id, obj] of Object.entries(channels)) {
      const key: unknown = obj.native?.key;
      if (typeof key !== "string") {
        continue;
      }
      stored.set(key, id.slice(`${this.dev}.downloads.`.length));
      const name: unknown = obj.common?.name;
      this.known.set(key, {
        name: typeof name === "string" ? name : "",
        fresh: false,
        // the 0.0.1 placeholder stored a datapoint signature on every channel — nulled with the channel's first write
        leftSig: obj.native?.sig !== undefined && obj.native?.sig !== null,
      });
    }
    this.ids = new ItemIds(stored);
    const device = this.adapter.knownObject(this.dev) as { native?: { removed?: unknown } } | undefined;
    this.leftRemoved = device?.native?.removed !== undefined && device.native.removed !== null;
    const last = this.adapter.knownValue(`${this.dev}.${LAST_CHANNEL}.finishedTime`);
    this.baselineFinished = typeof last === "number" ? last : null;
  }

  /**
   * Creates the device, the downloads folder and every program datapoint; marks the program offline.
   *
   * @param icon inline data URI of the program's pictogram
   * @param address the program's address (`addressOf`); null for a program reached through an account — the account
   *   stays out of the object tree, and an address stored by an earlier version is emptied
   */
  public async ensureDevice(icon: string | undefined, address: string | null = ""): Promise<void> {
    await this.writeDevice(icon, address);
    await this.adapter.extendObject(`${this.dev}.downloads`, {
      type: "folder",
      common: { name: tName("folderDownloads") },
      native: {},
    });
    await this.adapter.extendObject(`${this.dev}.${LAST_CHANNEL}`, lastChannelObject());
    for (const d of this.programDefs) {
      await this.adapter.extendObject(`${this.dev}.${d.id}`, this.stateObject(d));
    }
    for (const e of this.programExtras) {
      await this.adapter.extendObject(`${this.dev}.${e.id}`, this.stateObject(e));
    }
    await this.markOffline("Unknown");
  }

  /**
   * @param icon the pictogram, none for a row that cannot run
   * @param address the program's address, null for a program reached through an account, none for a row that cannot run
   */
  private async writeDevice(icon?: string, address?: string | null): Promise<void> {
    await this.adapter.extendObject(this.dev, {
      type: "device",
      common: {
        name: this.programName,
        statusStates: { onlineId: this.onlineId() },
        ...(icon ? { icon } : {}),
      },
      native: {
        type: this.driver.type,
        nameSource: "api",
        ...(this.scheme ? { idScheme: ID_SCHEME } : {}),
        ...(address !== undefined ? { address } : {}),
        ...(this.leftRemoved ? { removed: null } : {}),
      },
    });
  }

  /**
   * A settings row that cannot run (unknown type, missing field): only the device, `online` and `error` — no
   * datapoints of a program that is never asked. The program was never asked, so the reason is the fleet's `Unknown`;
   * what is wrong with the row goes to the log and onto its card.
   */
  public async ensureBareDevice(): Promise<void> {
    await this.writeDevice();
    for (const d of PROGRAM_DATAPOINTS.filter(x => x.id === "online" || x.id === "error")) {
      await this.adapter.extendObject(`${this.dev}.${d.id}`, this.stateObject(d));
    }
    await this.markOffline("Unknown");
  }

  /**
   * The program failed with a text of its own (or is not asked yet): online false, the reason in `error`.
   *
   * @param reason the fleet reason text — `Unknown` or the program's own message
   */
  public async markOffline(reason: string): Promise<void> {
    await this.put(`${this.dev}.online`, false);
    await this.put(`${this.dev}.error`, reason);
  }

  /** The program cannot be reached: online false, nothing else — what it said last stays. */
  public async markUnreachable(): Promise<void> {
    await this.put(`${this.dev}.online`, false);
  }

  /** The program stops — a sync under way ends after the download it writes; the marks still write. */
  public halt(): void {
    this.halted = true;
  }

  /**
   * One poll result into the tree.
   *
   * @param snapshot what the driver read
   * @returns the finished and failed downloads of this sync
   */
  public async sync(snapshot: ProgramSnapshot): Promise<ProgramEvents> {
    const events: ProgramEvents = {
      ...transitions(snapshot.items, this.prev, this.baselineFinished),
      removedFromTree: 0,
      first: this.prev === null,
    };
    const next = new Map<string, Status>();
    const present = new Set<string>();
    const shown = shownKeys(snapshot.items, this.opts);

    for (const item of snapshot.items) {
      if (this.halted) {
        return events;
      }
      present.add(item.key);
      next.set(item.key, item.status);
      if (!shown.has(item.key)) {
        if (this.known.has(item.key)) {
          await this.removeChannel(item.key);
          events.removedFromTree++;
        }
        continue;
      }
      await this.writeItem(item);
    }

    if (snapshot.complete) {
      for (const key of [...this.known.keys()]) {
        if (this.halted) {
          return events;
        }
        if (!present.has(key)) {
          await this.removeChannel(key);
        }
      }
    }
    if (this.halted) {
      return events;
    }
    this.warnAboutMany(shown.size);
    this.prev = next;
    await this.writeProgram(snapshot);
    await this.writeEvents(events);
    return events;
  }

  private warnAboutMany(shown: number): void {
    if (this.warned || shown <= WARN_ABOVE) {
      return;
    }
    this.warned = true;
    this.adapter.log.warn(
      `${this.programId}: ${shown} downloads in the object tree — this many can slow ioBroker down; limit them in the adapter settings (100 or fewer recommended)`,
    );
  }

  private async writeItem(item: DownloadItem): Promise<void> {
    const id = this.ids.idFor(item.key);
    const ch = `${this.dev}.downloads.${id}`;
    const known = this.known.get(item.key);
    // a download has its remove datapoint while removing it reaches what core decision D-04 asks, now or later (D-13)
    const removable = typeof (this.driver.removable?.(item.key, this.withFiles()) ?? "now") === "string";
    if (!known || !known.fresh) {
      await this.adapter.extendObject(ch, {
        type: "channel",
        common: { name: item.name },
        native: { key: item.key, nameSource: "api", ...(known?.leftSig ? { sig: null } : {}) },
      });
      await this.writeItemStates(ch, item.name, removable);
      this.known.set(item.key, { name: item.name, fresh: true, leftSig: false, removable });
    } else if (known.name !== item.name || known.removable !== removable) {
      if (known.name !== item.name) {
        await this.adapter.extendObject(ch, { common: { name: item.name } });
      }
      await this.writeItemStates(ch, item.name, removable);
      known.name = item.name;
      known.removable = removable;
    }
    await this.putValues(ch, this.itemDefs, item, this.itemExtras, item.extra);
  }

  /**
   * The datapoint objects of a download channel, each named after its download — so a renamed download renames them.
   *
   * @param ch the channel id
   * @param download the download's name
   * @param removable removing the download reaches what core decision D-04 asks — else it has no remove datapoint
   */
  private async writeItemStates(ch: string, download: string, removable: boolean): Promise<void> {
    for (const d of this.itemDefs) {
      if (d.capability === "itemRemove" && !removable) {
        if (this.adapter.knownObject(`${ch}.${d.id}`)) {
          await this.adapter.removeObject(`${ch}.${d.id}`, { recursive: false });
        }
        continue;
      }
      await this.adapter.extendObject(`${ch}.${d.id}`, this.stateObject(d, tNameOf(download, d.nameKey)));
    }
    for (const e of this.itemExtras) {
      await this.adapter.extendObject(`${ch}.${e.id}`, this.stateObject(e, tNameOf(download, e.nameKey)));
    }
  }

  private async writeProgram(snapshot: ProgramSnapshot): Promise<void> {
    await this.putValues(this.dev, this.programDefs, snapshot, this.programExtras, snapshot.status.extra);
  }

  /**
   * @param base the id the datapoints sit below
   * @param defs the datapoints of this level
   * @param source what their values are read from
   * @param extras the driver's own datapoints of this level
   * @param extra the values the driver delivered for them
   */
  private async putValues<S>(
    base: string,
    defs: readonly DatapointDef<S>[],
    source: S,
    extras: readonly ExtraDefinition[],
    extra: Readonly<Record<string, ioBroker.StateValue>> | undefined,
  ): Promise<void> {
    for (const d of defs) {
      const v = d.value?.(source);
      if (v !== undefined) {
        await this.put(`${base}.${d.id}`, v);
      }
    }
    for (const e of extras) {
      const v = extra?.[e.id];
      if (v !== undefined) {
        await this.put(`${base}.${e.id}`, v);
      }
    }
  }

  private async writeEvents(events: ProgramEvents): Promise<void> {
    await writeLastEvents((id, st) => this.adapter.setState(id, st), this.dev, events);
  }

  private async put(id: string, val: ioBroker.StateValue): Promise<void> {
    await this.adapter.setStateChanged(id, { val, ack: true });
  }

  private async removeChannel(key: string): Promise<void> {
    const id = this.ids.idFor(key);
    await this.adapter.removeObject(`${this.dev}.downloads.${id}`, { recursive: true });
    this.ids.release(key);
    this.known.delete(key);
  }

  /**
   * @param d a core datapoint or a driver's extra — both describe a state the same way
   * @param name its name — the datapoint's own unless it belongs to one download of many
   * @returns its object
   */
  private stateObject(
    d: Pick<
      DatapointDef,
      "id" | "type" | "role" | "unit" | "states" | "min" | "read" | "write" | "nameKey" | "descKey"
    >,
    name: ioBroker.StringOrTranslated = tName(d.nameKey),
  ): ioBroker.PartialObject {
    const common: Partial<ioBroker.StateCommon> = {
      name,
      type: d.type,
      role: d.role,
      read: d.read,
      write: d.write,
    };
    if (d.unit) {
      common.unit = d.unit;
    }
    if (d.descKey) {
      common.desc = tDesc(d.descKey);
    }
    if (d.id === "status") {
      common.states = Object.fromEntries(STATUSES.map(s => [s, tState(STATUS_LABEL[s])]));
    }
    if (d.states) {
      common.states = { ...d.states };
    }
    if (d.min !== undefined) {
      common.min = d.min;
    }
    if (d.role === "button") {
      common.def = false;
    }
    return { type: "state", common, native: {} };
  }
}
