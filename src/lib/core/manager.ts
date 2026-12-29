import { deviceIcon } from "../device-icons";
import { errText } from "../err-text";
import { routeState, type RouteTarget } from "./commands";
import { addressOf, parsePrograms, type ProgramRow } from "./config";
import { keepOldIds, RESERVED_IDS } from "./device-id";
import { readDevices, stampOffline, type DevicesAdapter } from "./devices";
import { objectPauseStore, type PauseObjectAdapter } from "./emulated-pause";
import { objectRemovalStore } from "./own-removals";
import { classify } from "./errors";
import { programInfo } from "../programs/catalog";
import { commandLine, startLine, waitingLine } from "./log-lines";
import { loginHint } from "./login-hint";
import type { Command, DriverDeps, ProgramDriver, ProgramEntry } from "./model";
import { redact } from "./redact";
import { ProgramRunner, type RunnerDeps } from "./runner";
import type { HeldIds } from "./held-ids";
import { computeSummary, idleSummary, REACHABILITY_IDS, type SummaryInput } from "./summary";
import {
  LAST_CHANNEL,
  newest,
  ProgramTree,
  writeLastEvents,
  type ProgramEvents,
  type TreeAdapter,
  type TreeScope,
} from "./tree";
import { Serial } from "./serial";

/** The adapter methods the manager uses on top of the tree's. */
export interface ManagerAdapter extends TreeAdapter, DevicesAdapter, PauseObjectAdapter {}

/** Everything the manager needs from outside. */
export interface ManagerDeps {
  /** Object and state access. */
  adapter: ManagerAdapter;
  /** The adapter's timers and the instance's call budget. */
  timers: Pick<RunnerDeps, "setTimeout" | "clearTimeout" | "budget">;
  /** Registry lookup. */
  find: (type: string) => ProgramEntry | undefined;
  /** Actionable problems (rejected login): raised by a runner, forgotten when the program's card changes. */
  problems: RunnerDeps["problems"] & { forget(key: string): void };
  /** Moves a program's device with everything below it to a new id (`datapoint-move.ts`) — false when it stays. */
  moveDevice: (oldId: string, newId: string) => Promise<boolean | void>;
  /** The ids of moves that are not complete in this run: no device is made, moved or deleted there. */
  held?: Pick<HeldIds, "has">;
  /** My.JDownloader named the id of a program's instance (first connect) — the adapter stores it. */
  onDeviceId?: (programId: string, deviceId: string) => void;
}

/** Options from the adapter settings. */
export interface ManagerOptions {
  /** Poll interval in ms. */
  intervalMs: number;
  /** Which downloads the object tree shows. */
  scope: TreeScope;
  /** At most this many download channels per program, 0 = no limit. */
  limit: number;
  /** A link added while its program is paused resumes the program — off or absent: the pause holds and the link waits. */
  addResumes?: boolean;
  /** Removing a download deletes its files too, at every program (core decision D-04) — off or absent: each card decides. */
  deleteFiles?: boolean;
}

interface Running {
  driver: ProgramDriver;
  tree: ProgramTree;
  runner: ProgramRunner;
}

/**
 * @param row a program row
 * @returns what decides how the program runs — a row whose signature changed is started anew
 */
const signature = (row: ProgramRow): string =>
  JSON.stringify([row.enabled, row.scheme, row.problem, row.entry ? row.cfg : row.cfg.type]);

/**
 * All configured programs: reads the program rows, keeps the device tree in line with them, runs one isolated
 * runner per program, routes user writes to them and keeps the adapter-wide summary. A change of the rows is taken
 * over while the adapter runs ({@link ProgramManager.apply}) — only the programs it touches start anew.
 */
export class ProgramManager {
  private readonly a: ManagerAdapter;
  private rows: ProgramRow[] = [];
  private readonly running = new Map<string, Running>();
  private stopped = false;
  /** Changes of the rows, one after the other. */
  private readonly changes = new Serial();
  /** Summary writes, one after the other. */
  private readonly summaries = new Serial();
  /** Programs started with the adapter whose first successful sync is still to come. */
  private readonly firstSync = new Set<string>();
  /** A first sync of this start has written its finish into the summary, and others of the start are still to come. */
  private startNews = false;

  /**
   * @param deps outside services
   * @param opts adapter options
   */
  public constructor(
    private readonly deps: ManagerDeps,
    private readonly opts: ManagerOptions,
  ) {
    this.a = deps.adapter;
  }

  /**
   * Stamps every known program offline, removes the devices no row keeps and starts one runner per usable program.
   * Queued like a change of the rows: a card change in the start window waits for it, a stop before it starts nothing.
   *
   * @param raw the program rows (secrets readable)
   * @returns when the start is through
   */
  public start(raw: unknown): Promise<void> {
    return this.changes.run(() => this.startNow(raw));
  }

  private async startNow(raw: unknown): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.rows = parsePrograms(raw, this.deps.find);
    const existing = await readDevices(this.a);
    // a retired program keeps no device: its row stands only until the user deletes the card (core decision D-14)
    const ids = new Set(this.rows.filter(r => !r.retired).map(r => r.id));
    // a device without a row is one of a deleted or retired program — or the part of an open move that stands at its new id
    const without = [...existing.keys()].filter(id => !ids.has(id));
    const open = new Set(without.filter(id => this.deps.held?.has(id)));
    await stampOffline(
      this.a,
      [...existing.keys()].filter(id => !open.has(id)),
    );
    for (const oldId of without) {
      if (!open.has(oldId)) {
        this.a.log.debug(`${oldId} is no longer configured or supported — removing its objects`);
        await this.a.removeObject(`${this.a.namespace}.${oldId}`, { recursive: true });
      }
    }
    for (const row of this.rows) {
      if (await this.startProgram(row)) {
        // a changed tree setting restarts the instance: what the first sync takes out of the tree is its effect
        this.firstSync.add(row.id);
      }
    }
    for (const { id, retired } of this.rows) {
      if (retired) {
        this.a.log.warn(
          `${id}: ${retired.label} loads nothing itself and is no longer supported — add the program behind it (${retired.behind}) and delete this card`,
        );
      }
    }
    this.a.log.info(startLine(this.rows));
    // nothing asked yet: the sums of a run that crashed do not stand as current
    await this.writeIdleSummary();
    // a stop that came while the programs started: stop() waits for this start and stops runners that never asked
    if (this.stopped) {
      return;
    }
    for (const r of this.running.values()) {
      r.runner.start();
    }
  }

  /**
   * Takes over changed program rows while the adapter runs: a removed program goes with its device, a moved one moves
   * its device first, a changed or switched one starts anew (its rejected login is forgotten), the others run on.
   * A card change reports its result on info — deleted, switched off, or the first answer of the program.
   *
   * @param raw the program rows (secrets readable)
   * @param moves old device id → new device id of the programs whose id changed
   * @param byCard whether a card change caused it (false: the adapter stored a learned My.JDownloader id)
   * @returns when the change is through: the old ids of the devices that did not move — their programs run on there —,
   *   undefined when the stop came first and nothing was taken over
   */
  public apply(
    raw: unknown,
    moves: ReadonlyMap<string, string> = new Map(),
    byCard = true,
  ): Promise<ReadonlySet<string> | undefined> {
    return this.changes.run(() => this.applyNow(raw, moves, byCard));
  }

  private async applyNow(
    raw: unknown,
    moves: ReadonlyMap<string, string>,
    byCard: boolean,
  ): Promise<ReadonlySet<string> | undefined> {
    if (this.stopped) {
      return undefined;
    }
    let next = parsePrograms(raw, this.deps.find);
    const before = new Map(this.rows.map(r => [r.id, r]));
    const nextIds = new Set(next.map(r => r.id));
    // started anew without a line about it: the card's user changed nothing
    const moved = new Set<string>();
    const stayed = new Set<string>();
    for (const [oldId, newId] of moves) {
      if (before.has(oldId) && nextIds.has(newId)) {
        await this.stopProgram(oldId);
        const stays = (await this.deps.moveDevice(oldId, newId)) === false;
        before.delete(oldId);
        moved.add(stays ? oldId : newId);
        if (stays) {
          stayed.add(oldId);
        }
      }
    }
    if (stayed.size) {
      next = parsePrograms(keepOldIds(raw as Record<string, unknown>[], moves, stayed), this.deps.find);
    }
    for (const oldId of before.keys()) {
      if (!nextIds.has(oldId)) {
        await this.stopProgram(oldId);
        if (this.deps.held?.has(oldId)) {
          this.a.log.info(
            `${oldId}: deleted — its move to a new id is not complete, the next start removes its datapoints`,
          );
          continue;
        }
        const pattern = `${this.a.namespace}.${oldId}.*`;
        const before = Object.keys(await this.a.getForeignObjects(pattern, "state")).length;
        await this.a.removeObject(`${this.a.namespace}.${oldId}`, { recursive: true });
        // a datapoint the user's deletion options keep stays — the removal names it in its own line
        const kept = Object.keys(await this.a.getForeignObjects(pattern, "state")).length;
        this.a.log.info(`${oldId}: deleted — removed ${before - kept} datapoint(s)`);
      }
    }
    this.rows = next;
    for (const row of next) {
      const was = before.get(row.id);
      if (was && signature(was) === signature(row)) {
        // the card's own files switch needs no new start, but it changes which downloads can be removed so (D-13):
        // the program is asked at once, and its tree offers the remove datapoints anew
        if (was.deleteFiles !== row.deleteFiles) {
          void this.running.get(row.id)?.runner.pollNow();
        }
        continue;
      }
      await this.stopProgram(row.id);
      const started = await this.startProgram(row);
      const announce = byCard && !moved.has(row.id);
      if (started) {
        if (announce) {
          started.runner.announceNextResult(programInfo(row.cfg.type)?.label ?? row.cfg.type);
        }
        // a stop that came during this change: the runner never asks, stop() stops it once the change is through
        if (!this.stopped) {
          started.runner.start();
        }
      } else if (announce && !row.enabled) {
        this.a.log.info(`${row.id}: switched off — the program is no longer asked`);
      }
    }
    await this.writeSummary();
    return stayed;
  }

  /**
   * Creates the device of one row and its runner (not started yet).
   *
   * @param row the row
   * @returns what runs the program, undefined for a switched-off or unusable row
   */
  private async startProgram(row: ProgramRow): Promise<Running | undefined> {
    if (!row.enabled) {
      return undefined;
    }
    if (RESERVED_IDS.has(row.id)) {
      this.a.log.warn(`${row.id}: this id belongs to the adapter itself — add the program again`);
      return undefined;
    }
    const name = row.cfg.name || row.id;
    if (!row.entry) {
      // a type outside the catalog is no download program of this adapter: no device (D-14)
      if (programInfo(row.cfg.type)) {
        const bare = { type: row.cfg.type, capabilities: new Set<never>(), extras: [] };
        await new ProgramTree(this.a, row.id, name, bare, this.opts, row.scheme).ensureBareDevice();
      }
      this.a.log.warn(`${row.id}: ${row.problem} — check the program in the adapter settings`);
      return undefined;
    }
    const driver = row.entry.create(row.cfg, this.driverDeps(row.id));
    const tree = new ProgramTree(this.a, row.id, name, driver, this.opts, row.scheme, () => this.withFiles(row.id));
    await tree.load();
    // a program reached through an account has no address — its account never goes into the object tree
    await tree.ensureDevice(deviceIcon(row.cfg.type), row.cfg.host ? addressOf(row.cfg) : null);
    const runner = new ProgramRunner(
      row.id,
      driver,
      tree,
      { ...this.deps.timers, log: this.a.log, problems: this.deps.problems },
      Math.max(this.opts.intervalMs, driver.minIntervalMs ?? 0),
      (events, ok) => void this.changed(row.id, events, ok),
      loginHint(row.cfg),
    );
    const running = { driver, tree, runner };
    this.running.set(row.id, running);
    return running;
  }

  /**
   * Stops the runner of one program — a poll under way finishes first, so nothing writes into its device afterwards —
   * and forgets its rejected login without a line: the caller logs what became of the program.
   *
   * @param id the program's device id
   */
  private async stopProgram(id: string): Promise<void> {
    const r = this.running.get(id);
    this.running.delete(id);
    this.firstSync.delete(id);
    if (r) {
      await r.runner.stop();
    }
    this.deps.problems.forget(`auth:${id}`);
  }

  /**
   * A user wrote a datapoint (`ack: false`).
   *
   * @param relId the state id below the instance
   * @param val the written value
   */
  public async onUserWrite(relId: string, val: ioBroker.StateValue): Promise<void> {
    const route = routeState(relId, val, id => this.target(id));
    if (route.kind === "ignore") {
      return;
    }
    if (route.kind === "pauseAll") {
      await this.pauseAll(route.on);
      return;
    }
    const p = this.running.get(route.program);
    if (!p) {
      return;
    }
    const cmd = route.cmd.kind === "remove" ? this.removal(route.program, route.cmd.key) : route.cmd;
    const name = (key: string): string => p.runner.lastSnapshot?.items.find(i => i.key === key)?.name ?? key;
    const what = commandLine(cmd, name);
    // the program's own pause, as the last poll read it — the user chose whether a new link ends it
    const resume =
      route.cmd.kind === "add" &&
      this.opts.addResumes === true &&
      p.driver.capabilities.has("globalPause") &&
      p.runner.lastSnapshot?.status.paused === true;
    try {
      if (resume) {
        await p.runner.command({ kind: "resumeAll" });
      }
      let done: string | null = `${what}${resume ? " — resumed the program" : ""}`;
      if (cmd.kind === "remove") {
        const became = await p.runner.remove(cmd);
        // a second press on a removal that waits already changes nothing
        done = became === "waits" ? waitingLine(name(cmd.key)) : became === "waiting" ? null : done;
      } else {
        await p.runner.command(cmd);
      }
      if (done !== null) {
        this.a.log.info(`${route.program}: ${done}`);
      }
      if (route.confirm) {
        // only write-only datapoints are confirmed here: a button falls back to false, `add` empties
        await this.a.setState(relId, { val: route.cmd.kind === "add" ? "" : false, ack: true });
      }
    } catch (err: unknown) {
      this.a.log.warn(`${route.program}: ${what} failed — ${redact(errText(err))}`);
    }
  }

  /**
   * How a download is removed (core decision D-04): with its files when the general switch says so, or the card's own
   * choice where the card offers one (the program can delete files).
   *
   * @param id the program's device id
   * @param key the download
   * @returns the command
   */
  private removal(id: string, key: string): Command {
    return { kind: "remove", key, deleteFiles: this.withFiles(id) };
  }

  /**
   * @param id the program's device id
   * @returns whether removing one of its downloads deletes the files too (core decision D-04)
   */
  private withFiles(id: string): boolean {
    const row = this.rows.find(r => r.id === id);
    const own = programInfo(row?.cfg.type ?? "")?.deletesFiles === true && row?.deleteFiles === true;
    return this.opts.deleteFiles === true || own;
  }

  /** Stops every runner (they mark their program Unknown) and marks the adapter disconnected. */
  public async stop(): Promise<void> {
    this.stopped = true;
    // every program stops asking at once: a change under way (a learned My.JDownloader id moves its device) can take
    // longer than js-controller waits for the stop — the runners that change still builds are stopped after it
    await Promise.all([this.stopRunners(), this.changes.idle()]);
    await this.stopRunners();
    this.running.clear();
    // nothing runs any more: every count and speed goes to nothing, the connection markers to false
    await this.writeIdleSummary();
  }

  /** @returns when every runner that runs now is stopped */
  private stopRunners(): Promise<unknown> {
    return Promise.allSettled([...this.running.values()].map(r => r.runner.stop()));
  }

  /** @returns when the summary of an adapter that asks nothing (yet, or any more) is written */
  private writeIdleSummary(): Promise<void> {
    return this.summaries.run(async () => {
      const total = this.rows.filter(r => r.enabled).length;
      for (const [id, val] of Object.entries(idleSummary(total))) {
        await this.a.setStateChanged(id, { val, ack: true });
      }
    });
  }

  private driverDeps(programId: string): DriverDeps {
    return {
      ...this.deps.timers,
      log: this.a.log,
      pauseStore: objectPauseStore(this.a, `${this.a.namespace}.${programId}.paused`),
      removalStore: objectRemovalStore(this.a, `${this.a.namespace}.${programId}.downloads`),
      onDeviceId: (deviceId: string) => this.deps.onDeviceId?.(programId, deviceId),
    };
  }

  private target(id: string): RouteTarget | undefined {
    const p = this.running.get(id);
    return p
      ? { capabilities: p.driver.capabilities, extras: p.driver.extras, itemKey: ch => p.tree.itemKey(ch) }
      : undefined;
  }

  private async pauseAll(on: boolean): Promise<void> {
    const targets = [...this.running.entries()].filter(([, p]) => p.driver.capabilities.has("globalPause"));
    if (!targets.length) {
      this.a.log.info(`${on ? "pause" : "resume"} all: no configured program can pause`);
      return;
    }
    let done = 0;
    const missed: string[] = [];
    const refused: string[] = [];
    for (const [id, p] of targets) {
      if (!p.runner.online) {
        missed.push(id);
        continue;
      }
      try {
        await p.runner.command({ kind: on ? "pauseAll" : "resumeAll" });
        done++;
      } catch (err: unknown) {
        this.a.log.debug(`${id}: ${on ? "pause" : "resume"} failed — ${redact(errText(err))}`);
        // a program that answered and said no is no unreachable one
        (classify(err) === "unreachable" ? missed : refused).push(id);
      }
    }
    const verb = on ? "pause all: paused" : "resume all: resumed";
    const tail =
      (missed.length ? ` — not reachable: ${missed.join(", ")}` : "") +
      (refused.length ? ` — refused: ${refused.join(", ")}` : "");
    this.a.log.info(`${verb} ${done} of ${targets.length} program(s)${tail}`);
  }

  private async changed(programId: string, events: ProgramEvents, ok: boolean): Promise<void> {
    if (this.stopped) {
      return;
    }
    const first = ok && this.firstSync.delete(programId);
    const starting = this.firstSync.size > 0;
    if (events.removedFromTree > 0) {
      const line = `${programId}: removed ${events.removedFromTree} download(s) from the object tree (tree settings)`;
      if (first) {
        this.a.log.info(line);
      } else {
        this.a.log.debug(line);
      }
    }
    try {
      await this.summaries.run(() => this.writeLast(events, starting));
      // a failed poll changes reachability only: the sums it did not read stay, and a pauseAll the programs have not
      // confirmed yet is not confirmed by it
      await this.writeSummary(ok ? undefined : REACHABILITY_IDS);
    } catch (err: unknown) {
      this.a.log.debug(`summary not written: ${errText(err)}`);
    }
  }

  /**
   * What a poll found finished and failed, one poll after the other: polls that end together would otherwise write the
   * name of one download beside the time of another. What a program's first sync finds ended while nobody asked it (the
   * adapter stood, its card was off, its device moved): the newest of all programs stays, in whatever order they
   * answer, and at the start the same name from a second program is no second finish. Every other finish is written as
   * it is seen, also when the name repeats (docs, `last.finished`).
   *
   * @param events what the poll found
   * @param starting whether programs started with the adapter have not answered yet
   */
  private async writeLast(events: ProgramEvents, starting: boolean): Promise<void> {
    const last = `summary.${LAST_CHANNEL}`;
    const finish = events.first ? newest(events.finished) : undefined;
    const news = this.startNews;
    this.startNews = starting && (news || finish !== undefined);
    const held = this.a.knownValue(`${last}.finishedTime`);
    if (typeof finish?.finishedMs === "number" && typeof held === "number" && held >= finish.finishedMs) {
      return;
    }
    const named = finish && news && this.a.knownValue(`${last}.finished`) === finish.name;
    await writeLastEvents(
      (id, st) => (named && id === `${last}.finished` ? Promise.resolve() : this.a.setState(id, st)),
      "summary",
      events,
    );
  }

  /**
   * The summary over all programs, one write after the other: polls that end together would otherwise write their
   * summaries interleaved, and an older one could be written last. Each one is computed when it is its turn.
   *
   * @param only the ids to write, all when absent
   * @returns when this summary is written
   */
  private writeSummary(only?: readonly string[]): Promise<void> {
    return this.summaries.run(() => this.writeSummaryNow(only));
  }

  private async writeSummaryNow(only?: readonly string[]): Promise<void> {
    const inputs: SummaryInput[] = this.rows
      .filter(r => r.enabled)
      .map(r => {
        const p = this.running.get(r.id);
        return p
          ? {
              online: p.runner.online,
              canPause: p.driver.capabilities.has("globalPause"),
              snapshot: p.runner.lastSnapshot,
            }
          : { online: false, canPause: false, snapshot: null };
      });
    for (const [id, val] of Object.entries(computeSummary(inputs))) {
      if (only && !only.includes(id)) {
        continue;
      }
      await this.a.setStateChanged(id, { val, ack: true });
    }
  }
}
