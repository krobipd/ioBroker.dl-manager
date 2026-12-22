import * as utils from "@iobroker/adapter-core";
import { I18n } from "@iobroker/adapter-core";
import { basename, dirname, join } from "node:path";
import { ActionableProblems } from "./lib/actionable-problems";
import { CallBudget, readHeldPlaces, writeHeldPlaces } from "./lib/core/call-budget";
import { checkPollInterval, parseMaxDownloads, parsePollInterval, parseTreeScope } from "./lib/core/config";
import { settleIds } from "./lib/core/device-id";
import { readDevices } from "./lib/core/devices";
import { ProgramManager, type ManagerAdapter } from "./lib/core/manager";
import { coveredBy, KnownObjects } from "./lib/known-objects";
import { Serial } from "./lib/core/serial";
import { KnownStates } from "./lib/core/states";
import { isRow, ProgramStore, SECRET_FIELDS, STORE_FILE, STORE_ID, type SettingsRow } from "./lib/core/store";
import { LAST_CHANNEL, lastChannelObject } from "./lib/core/tree";
import { readDataFile, writeDataFile, type DataFileRead, type DataFileSecrets } from "./lib/data-file";
import { moveDatapoints, resumeMoves, type DatapointMoveAdapter } from "./lib/datapoint-move";
import { deviceIcon } from "./lib/device-icons";
import { DlDeviceManagement, type DmHost } from "./lib/device-management";
import { errText } from "./lib/err-text";
import { tDesc, tName } from "./lib/i18n";
import { migrateNativeKeys, type NativeKeyMigration } from "./lib/native-key-migration";
import { pairFreebox } from "./lib/programs/freebox/client";
import { listMyJdDevices } from "./lib/programs/jdownloader/cloud";
import { failStart } from "./lib/start-failure";
import type { ProgramEntry } from "./lib/core/model";
import { findProgram } from "./lib/programs/registry";
import type { HttpTimers } from "./lib/core/http";
import { testProgram } from "./lib/core/connection-test";

/** Native keys earlier versions declared and this one dropped (fleet helper `native-key-migration`). */
const NATIVE_KEY_MIGRATIONS: NativeKeyMigration[] = [
  // 0.0.1 (the npm placeholder) declared it; the tree settings treeScope and maxDownloads replace it
  { drop: "removeFinished" },
  // up to 0.1.0 the settings table's connection test came in over the old messagebox; `supportedMessages` says it now
  { commonDrop: "messagebox" },
  // up to 0.2.0 the programs lived here — `takeOverPrograms` moved them into the store before this runs
  { drop: "programs" },
];

/** The "last" values up to 0.2.0 → their datapoint in the `last` channel. */
const LAST_MOVES: readonly (readonly [string, string])[] = [
  ["lastFinished", `${LAST_CHANNEL}.finished`],
  ["lastFinishedTime", `${LAST_CHANNEL}.finishedTime`],
  ["lastFailed", `${LAST_CHANNEL}.failed`],
  ["lastFailedTime", `${LAST_CHANNEL}.failedTime`],
];

/** ioBroker adapter that mirrors download programs into the object tree. */
class DownloadManagerAdapter extends utils.Adapter {
  private manager: ProgramManager | null = null;
  private readonly problems: ActionableProblems;
  /** The own object tree, read once at start — an object is written only when it differs. */
  private readonly known: KnownObjects;
  /** The own states, read once at start — read-only ones are compared in memory. */
  private readonly states: KnownStates;
  /**
   * The programs as cards in the admin (device manager) — it answers the `dm:*` messages itself. Built in `onReady` once
   * I18n and the known tree and values are there: dm-utils listens for messages from its constructor on.
   */
  private deviceManagement: DlDeviceManagement | null = null;
  /** Where the programs live (`programs.json` in the instance's data folder). */
  private readonly programs: ProgramStore;
  /** The secrets of `programs.json` — data-file.ts seals them with the installation secret. */
  private readonly storeSecrets: DataFileSecrets = { cipher: this, fields: SECRET_FIELDS };
  /** Changes of the program rows, one after the other (dialogs and a learned My.JDownloader id). */
  private readonly rowChanges = new Serial();
  /** Set first in `onUnload`: a start still under way starts no program. */
  private unloading = false;
  /** The start as it runs — a stop that comes before the programs start waits for it, so nothing writes after the stop. */
  private starting: Promise<void> = Promise.resolve();
  /** The places of every call to a program or to My.JDownloader in the windows `api-limits.json` declares. */
  private readonly budget = new CallBudget();

  /**
   * @param options Adapter options
   * @param find registry lookup — a seam for the tests
   */
  public constructor(
    options: Partial<utils.AdapterOptions> = {},
    private readonly find: (type: string) => ProgramEntry | undefined = findProgram,
  ) {
    super({ ...options, name: "dl-manager" });
    const namespace = (): string => this.namespace;
    this.known = new KnownObjects(this);
    this.states = new KnownStates({
      get namespace(): string {
        return namespace();
      },
      getStates: pattern => this.getStatesAsync(pattern),
      setState: (id, state) => this.setState(id, state),
    });
    this.programs = new ProgramStore({
      read: () => this.readStoreFile(),
      write: value => this.writeStoreFile(value),
      decrypt: v => this.decrypt(v),
    });
    this.problems = new ActionableProblems({
      logWarn: m => this.log.warn(m),
      logInfo: m => this.log.info(m),
      notify: m =>
        void this.registerNotification("dl-manager", "userActionRequired", m).catch((err: unknown) =>
          this.log.debug(`Could not raise a notification: ${errText(err)}`),
        ),
    });
    this.on("ready", this.ready.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }

  /** @returns what the device manager needs of the adapter */
  private dmHost(): DmHost {
    return {
      readRows: () => this.programs.read(),
      updateRows: change => this.updateRows(change),
      hasObject: relId => Promise.resolve(this.known.get(relId) !== undefined),
      readState: relId => Promise.resolve(this.states.get(relId)),
      test: row => testProgram(row, this.find, { ...this.timers, log: this.log }),
      listJdDevices: (email, password) => listMyJdDevices(email, password, this.timers),
      // the Freebox shows app and device on its display and in its list of apps
      pairFreebox: endpoint =>
        pairFreebox(endpoint, this.timers, {
          name: "ioBroker dl-manager",
          version: this.version ?? "",
          device: this.host || "ioBroker",
        }),
      icon: deviceIcon,
      iobHost: () => this.host ?? "",
      deleteFilesAll: () => this.config.deleteFiles === true,
    };
  }

  /** @returns the store file in the instance's data folder (`common.dataFolder`, part of every ioBroker backup) */
  private get storeFile(): string {
    return join(utils.getAbsoluteInstanceDataDir(this), STORE_FILE);
  }

  /** Keeps the call budget's places for the next process — synchronous, at the stop. */
  private keepBudget(): void {
    try {
      writeHeldPlaces(utils.getAbsoluteInstanceDataDir(this), this.budget.handOver());
    } catch (err: unknown) {
      this.log.debug(`call budget not kept: ${errText(err)}`);
    }
  }

  /**
   * Reads the store file through the fleet master data-file.ts, its secrets decrypted.
   *
   * @returns nothing (no file yet), its value, or why it is unusable
   */
  private readStoreFile(): Promise<DataFileRead> {
    return Promise.resolve(readDataFile(dirname(this.storeFile), basename(this.storeFile), this.storeSecrets));
  }

  /**
   * Replaces the store file through the fleet master data-file.ts, its secrets sealed: written next to it, then renamed
   * over it — a crash leaves the old or the new file.
   *
   * @param value the new content
   */
  private writeStoreFile(value: unknown): Promise<void> {
    writeDataFile(dirname(this.storeFile), basename(this.storeFile), value, this.storeSecrets);
    return Promise.resolve();
  }

  /**
   * 0.3.0 and 0.3.1 kept the programs in the object `<ns>.programs`, where every object export showed them. They go
   * into the data folder once — the file first, then the object goes; a start that stopped in between only deletes it.
   */
  private async moveStoreObject(): Promise<void> {
    const id = `${this.namespace}.${STORE_ID}`;
    const obj = await this.getForeignObjectAsync(id);
    if (!obj) {
      return;
    }
    const moved = await this.programs.adopt(obj.native?.rows);
    await this.forgetObject(id, { recursive: false });
    if (moved === undefined) {
      this.log.debug(`${id} removed — the data folder holds the programs already`);
    } else {
      this.log.info(`${moved} program(s) moved from the object ${id} into the data folder of the instance`);
    }
  }

  /**
   * Up to 0.2.0 the programs lived in the instance object (`native.programs`). They go into the store once, before
   * the native-key migration drops the key — an existing store is never overwritten.
   */
  private async takeOverPrograms(): Promise<void> {
    const rows: unknown = this.config.programs;
    if (!Array.isArray(rows)) {
      return;
    }
    if ((await this.programs.stored()) !== undefined) {
      this.log.debug("the instance settings still hold programs — the store has them already, the old copy goes");
      return;
    }
    const kept = rows.filter(isRow);
    await this.programs.write(kept);
    this.log.info(`${kept.length} program(s) moved out of the instance settings — changes no longer restart it`);
  }

  /**
   * The object and state access of a move (`datapoint-move.ts`) — every write below the instance goes through the known
   * tree and values, a room, a function or an alias of the user straight to the database. An old id goes through the
   * known tree's `deleteMoved`, past the user's deletion options — the datapoint lives on under its new id, and a
   * recording deleted here would be the series its new id goes on with. Its value is forgotten with it.
   *
   * The values are read with one call when the first one is asked for, and carried on from there: a second move may
   * take on what the first one wrote.
   *
   * @returns the access for one run of moves
   */
  private makeMover(): DatapointMoveAdapter {
    const own = (id: string): boolean => id.startsWith(`${this.namespace}.`);
    let held: Record<string, unknown> | undefined;
    return {
      namespace: this.namespace,
      log: this.log,
      getObjectListAsync: params => this.getObjectListAsync(params),
      getForeignObjectsAsync: (pattern, type) => this.foreignObjects(pattern, type),
      getForeignObjectAsync: id => this.getForeignObjectAsync(id),
      setForeignObject: (id, obj) => {
        const whole = obj as unknown as ioBroker.SettableObject;
        return own(id) ? this.known.replace(id, whole) : this.setForeignObject(id, whole);
      },
      extendForeignObjectAsync: (id, part) => this.known.extend(id, part),
      getStateAsync: async id => {
        held ??= await this.getStatesAsync(`${this.namespace}.*`);
        return held[id];
      },
      setState: async (id, state) => {
        await this.states.set(id, state as ioBroker.SettableState);
        if (held) {
          held[id] = state;
        }
      },
      delForeignObjectAsync: async id => {
        await this.known.deleteMoved(id);
        this.states.forget(id);
      },
    };
  }

  /** Completes every move a stop interrupted — before the own tree is read, so the tree is read as it is now. */
  private async finishMoves(): Promise<void> {
    for (const [from, moved] of await resumeMoves(this.makeMover(), errText)) {
      this.log.info(`${from}: a move the last stop interrupted is complete — ${moved.objects} object(s)`);
    }
  }

  /**
   * Moves a program's device to a new id, with everything that belongs to it.
   *
   * @param oldId the device id so far
   * @param newId the device id from now on
   */
  private async moveDevice(oldId: string, newId: string): Promise<void> {
    const ns = this.namespace;
    const r = await moveDatapoints(this.makeMover(), `${ns}.${oldId}`, `${ns}.${newId}`, errText);
    this.log.info(
      `${oldId} is now ${newId} — ${r.objects} object(s), ${r.enums} room/function entr${r.enums === 1 ? "y" : "ies"}`,
    );
  }

  /**
   * Before the programs start: gives every row from before 0.3.0 its id (moving its device), and moves the "last"
   * values into their channel.
   */
  private async settleDevices(): Promise<void> {
    const devices = await readDevices(this.managerAdapter());
    const stored = await this.programs.read();
    const { rows, moves } = settleIds(stored, this.host ?? "");
    for (const [oldId, newId] of moves) {
      if (devices.has(oldId)) {
        await this.moveDevice(oldId, newId);
      }
    }
    await this.programs.write(rows);
    await this.moveLastValues(rows.map(r => r.id).filter((id): id is string => typeof id === "string"));
  }

  /**
   * Up to 0.2.0 the four "last" values sat directly below each device and below `summary`; they move into the `last`
   * channel with value, recording, rooms and aliases.
   *
   * @param programIds the device ids of the programs
   */
  private async moveLastValues(programIds: readonly string[]): Promise<void> {
    const ns = this.namespace;
    const mover = this.makeMover();
    let values = 0;
    let entries = 0;
    for (const base of ["summary", ...programIds]) {
      const found = LAST_MOVES.filter(([from]) => this.known.get(`${base}.${from}`) !== undefined);
      if (!found.length) {
        continue;
      }
      await this.known.extend(`${base}.${LAST_CHANNEL}`, lastChannelObject());
      for (const [from, to] of found) {
        const old = `${ns}.${base}.${from}`;
        const r = await moveDatapoints(mover, old, `${ns}.${base}.${to}`, errText);
        values++;
        entries += r.enums;
      }
    }
    if (values) {
      this.log.info(`${values} "last" value(s) moved into the "${LAST_CHANNEL}" channels`);
      this.log.debug(`last values: ${entries} room/function entries`);
    }
  }

  /**
   * Changes the program rows and takes them over at once — no restart. Read, change, store and apply run as one step after
   * the step before: a dialog that waited for its user changes the rows as they are now, and a row still waiting for its
   * My.JDownloader id gets its device id as soon as it has one.
   *
   * @param change gets the rows (secrets readable), returns the rows to store or undefined to store nothing
   * @param byCard whether a card change caused it — then the result goes to info
   * @returns when the rows are stored and running
   */
  private updateRows(change: (rows: SettingsRow[]) => SettingsRow[] | undefined, byCard = true): Promise<void> {
    return this.rowChanges.run(async () => {
      const next = change(await this.programs.read());
      if (!next) {
        return;
      }
      const settled = settleIds(next, this.host ?? "");
      await this.programs.write(settled.rows);
      await this.manager?.apply(settled.rows, settled.moves, byCard);
    });
  }

  /**
   * My.JDownloader named the id of a program's instance: it goes into the row — and a row that waited for it gets its
   * device id (the device moves).
   *
   * @param programId the program's device id
   * @param deviceId the account's id for the instance
   */
  private learnDeviceId(programId: string, deviceId: string): void {
    void (async () => {
      try {
        await this.updateRows(rows => {
          const i = rows.findIndex(r => r.id === programId);
          if (i < 0 || rows[i].deviceId === deviceId) {
            return undefined;
          }
          const next = [...rows];
          next[i] = { ...rows[i], deviceId };
          return next;
        }, false);
      } catch (err: unknown) {
        this.log.warn(`${programId}: could not store the My.JDownloader id (${errText(err)})`);
      }
    })();
  }

  /**
   * Re-applies names and explanations of the manifest objects, so an update reaches existing installations — each only
   * when it differs: js-controller already wrote every manifest object once before `onReady`.
   */
  private async refreshManifestObjects(): Promise<void> {
    let patch: ioBroker.PartialObject;
    patch = { common: { name: tName("channelInfo") } };
    if (!coveredBy(patch, this.known.get("info"))) {
      await this.extendObject("info", patch);
    }
    patch = { common: { name: tName("connection"), desc: tDesc("descConnection") } };
    if (!coveredBy(patch, this.known.get("info.connection"))) {
      await this.extendObject("info.connection", patch);
    }
    patch = { common: { name: tName("programsTotal"), desc: tDesc("descProgramsTotal") } };
    if (!coveredBy(patch, this.known.get("info.programsTotal"))) {
      await this.extendObject("info.programsTotal", patch);
    }
    patch = { common: { name: tName("programsOnline"), desc: tDesc("descProgramsOnline") } };
    if (!coveredBy(patch, this.known.get("info.programsOnline"))) {
      await this.extendObject("info.programsOnline", patch);
    }
    patch = { common: { name: tName("programsAllOnline"), desc: tDesc("descProgramsAllOnline") } };
    if (!coveredBy(patch, this.known.get("info.programsAllOnline"))) {
      await this.extendObject("info.programsAllOnline", patch);
    }
    patch = { common: { name: tName("channelSummary") } };
    if (!coveredBy(patch, this.known.get("summary"))) {
      await this.extendObject("summary", patch);
    }
    patch = { common: { name: tName("summaryDownloading"), desc: tDesc("descSummaryDownloading") } };
    if (!coveredBy(patch, this.known.get("summary.downloading"))) {
      await this.extendObject("summary.downloading", patch);
    }
    patch = { common: { name: tName("summaryActive"), desc: tDesc("descSummaryActive") } };
    if (!coveredBy(patch, this.known.get("summary.active"))) {
      await this.extendObject("summary.active", patch);
    }
    patch = { common: { name: tName("summaryQueued"), desc: tDesc("descSummaryQueued") } };
    if (!coveredBy(patch, this.known.get("summary.queued"))) {
      await this.extendObject("summary.queued", patch);
    }
    patch = { common: { name: tName("summaryDownloadSpeed"), desc: tDesc("descSummaryDownloadSpeed") } };
    if (!coveredBy(patch, this.known.get("summary.downloadSpeed"))) {
      await this.extendObject("summary.downloadSpeed", patch);
    }
    patch = { common: { name: tName("summaryUploadSpeed"), desc: tDesc("descSummaryUploadSpeed") } };
    if (!coveredBy(patch, this.known.get("summary.uploadSpeed"))) {
      await this.extendObject("summary.uploadSpeed", patch);
    }
    patch = { common: { name: tName("summaryPauseAll"), desc: tDesc("descSummaryPauseAll") } };
    if (!coveredBy(patch, this.known.get("summary.pauseAll"))) {
      await this.extendObject("summary.pauseAll", patch);
    }
    patch = { common: { name: tName("channelLast") } };
    if (!coveredBy(patch, this.known.get("summary.last"))) {
      await this.extendObject("summary.last", patch);
    }
    patch = { common: { name: tName("lastFinished"), desc: tDesc("descLastFinished") } };
    if (!coveredBy(patch, this.known.get("summary.last.finished"))) {
      await this.extendObject("summary.last.finished", patch);
    }
    patch = { common: { name: tName("lastFinishedTime"), desc: tDesc("descLastFinishedTime") } };
    if (!coveredBy(patch, this.known.get("summary.last.finishedTime"))) {
      await this.extendObject("summary.last.finishedTime", patch);
    }
    patch = { common: { name: tName("lastFailed"), desc: tDesc("descLastFailed") } };
    if (!coveredBy(patch, this.known.get("summary.last.failed"))) {
      await this.extendObject("summary.last.failed", patch);
    }
    patch = { common: { name: tName("lastFailedTime"), desc: tDesc("descLastFailedTime") } };
    if (!coveredBy(patch, this.known.get("summary.last.failedTime"))) {
      await this.extendObject("summary.last.failedTime", patch);
    }
  }

  /** The adapter's timers — they are cleared when the adapter stops — and the call budget every request waits for. */
  private get timers(): HttpTimers {
    return {
      setTimeout: (cb, ms) => this.setTimeout(cb, ms),
      clearTimeout: t => this.clearTimeout(t),
      budget: this.budget,
    };
  }

  /**
   * Reads objects by pattern and type.
   *
   * @param pattern e.g. `dl-manager.0.*`
   * @param type the object type
   * @returns full id → object
   */
  private foreignObjects(pattern: string, type: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>> {
    return this.getForeignObjectsAsync(pattern, type) as Promise<Record<string, ioBroker.Object>>;
  }

  /**
   * Removes an own object through the fleet's removal (`known-objects.ts` → `object-removal.ts`, which keeps a datapoint
   * the user's deletion options keep) and forgets it in the object and the value memory — js-controller deletes the
   * value of a removed state with it.
   *
   * @param id own or full id
   * @param opts delete the children too
   * @param opts.recursive whether the children go as well
   */
  private async forgetObject(id: string, opts: { recursive: boolean }): Promise<void> {
    await this.known.remove(id, opts);
    this.states.remove(id, opts);
  }

  /** @returns the object and state access of the program manager */
  private managerAdapter(): ManagerAdapter {
    return {
      namespace: this.namespace,
      log: this.log,
      extendObject: (id, obj) => this.known.extend(id, obj),
      setForeignObject: (id, obj) => this.known.replace(id, obj),
      removeObject: (id, opts) => this.forgetObject(id, opts),
      knownObject: id => this.known.get(id),
      getForeignObjects: (pattern, type) => this.foreignObjects(pattern, type),
      getForeignObjectAsync: id => this.getForeignObjectAsync(id),
      knownValue: id => this.states.get(id),
      setState: (id, state) => this.states.set(id, state),
      setStateChanged: (id, state) => this.states.put(id, state),
    };
  }

  private makeManager(): ProgramManager {
    return new ProgramManager(
      {
        adapter: this.managerAdapter(),
        timers: this.timers,
        find: this.find,
        problems: {
          report: (key, title, action) => this.problems.report({ key, title, action }),
          forget: key => this.problems.forget(key),
        },
        moveDevice: (oldId, newId) => this.moveDevice(oldId, newId),
        onDeviceId: (programId, deviceId) => this.learnDeviceId(programId, deviceId),
      },
      {
        intervalMs: parsePollInterval(this.config.pollInterval),
        scope: parseTreeScope(this.config.treeScope),
        limit: parseMaxDownloads(this.config.maxDownloads),
        addResumes: this.config.addResumes === true,
        deleteFiles: this.config.deleteFiles === true,
      },
    );
  }

  private async onReady(): Promise<void> {
    try {
      await I18n.init(join(this.adapterDir, "admin"), this);
      // a wrong setting ends the start before anything is read or moved (start-failure standard)
      checkPollInterval(this.config.pollInterval);
      // the places the last process left, before any call — a stop during the start waits for this start, then hands
      // them over again
      this.budget.takeOver(readHeldPlaces(utils.getAbsoluteInstanceDataDir(this), Date.now()));
      await this.moveStoreObject();
      await this.takeOverPrograms();
      if (await migrateNativeKeys(this, NATIVE_KEY_MIGRATIONS, errText)) {
        return;
      }
      await this.finishMoves();
      await this.known.load();
      await this.states.load();
      this.log.debug(`start: own objects and values read`);
      await this.settleDevices();
      // after the moves: a value moved onto a manifest object of `summary.last` brought its old name along
      await this.refreshManifestObjects();
      this.log.debug(`start: devices settled`);
      this.deviceManagement = new DlDeviceManagement(this, this.dmHost());
      // the messages dm-utils leaves alone: the connection test for scripts, an answer for anything unknown
      this.on("message", this.onMessage.bind(this));
      // subscribed before the start: a write that arrives while the programs start is forgotten like any other
      await this.subscribeStatesAsync("*");
      // a stop during the start: no program starts — onUnload waits for this start and writes the last word
      if (this.unloading) {
        return;
      }
      this.manager = this.makeManager();
      const rows = await this.programs.read();
      this.log.debug(`start: ${rows.length} program row(s) in the store`);
      await this.manager.start(rows);
    } catch (err: unknown) {
      // src/lib/start-failure.ts (fleet master): one error line, the close, then exit code 11 (settings) or 6
      await failStart(this, err, { stopping: this.unloading, cleanup: () => this.closeAll() });
    }
  }

  /**
   * The messages that are not the device manager's (`dm:*` go to dm-utils): `testConnection` with `{ id }` runs the test
   * of that program's card; any other command is answered with an error, so its sender does not wait for a timeout.
   *
   * @param obj the message
   */
  private async onMessage(obj: ioBroker.Message): Promise<void> {
    try {
      if (typeof obj?.command !== "string" || obj.command.startsWith("dm:")) {
        return;
      }
      let answer: { result: string } | { error: string };
      if (obj.command === "testConnection") {
        try {
          answer = await this.testConnection(obj.message);
        } catch (err: unknown) {
          // the sender gets the failure instead of waiting for its timeout
          this.log.error(`testConnection failed: ${errText(err)}`);
          answer = { error: errText(err) };
        }
      } else {
        this.log.debug(`unknown message ${obj.command}`);
        answer = { error: `unknown command ${obj.command}` };
      }
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, answer, obj.callback);
      }
    } catch (err: unknown) {
      this.log.error(`onMessage failed: ${errText(err)}`);
    }
  }

  /**
   * @param message `{ id: "<device id>" }`
   * @returns the card test's text in the system language — `result` when the program answered, else `error`
   */
  private async testConnection(message: unknown): Promise<{ result: string } | { error: string }> {
    const id =
      message && typeof message === "object" && typeof (message as { id?: unknown }).id === "string"
        ? (message as { id: string }).id
        : "";
    const tested = await this.deviceManagement?.testCard(id);
    if (!tested) {
      return { error: `no program with the id "${id}"` };
    }
    const config = await this.getForeignObjectAsync("system.config");
    const language = (config?.common as { language?: ioBroker.Languages } | undefined)?.language ?? "en";
    const text = typeof tested.text === "string" ? tested.text : (tested.text[language] ?? tested.text.en);
    return tested.ok ? { result: text } : { error: text };
  }

  private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
    try {
      if (!state || state.ack) {
        return;
      }
      // a user or a script wrote it: the next poll writes the program's value, even the one written before
      this.states.forget(id);
      if (!this.manager) {
        return;
      }
      await this.manager.onUserWrite(id.slice(this.namespace.length + 1), state.val);
    } catch (err: unknown) {
      this.log.error(`onStateChange failed: ${errText(err)}`);
    }
  }

  /** @returns the start, kept for a stop that comes while it runs */
  private ready(): Promise<void> {
    this.starting = this.onReady();
    return this.starting;
  }

  /**
   * Stops the programs, writes the last word and keeps the call budget's places — the stop's path, and the close a failed
   * start hands `failStart` (`terminate` skips `onUnload`). It never waits for the start: a failed start runs it itself.
   */
  private async closeAll(): Promise<void> {
    const manager = this.manager;
    this.manager = null;
    try {
      await (manager ? manager.stop() : this.states.put("info.connection", { val: false, ack: true }));
    } finally {
      // after the stop closed every client: no call is still waiting for its place
      this.keepBudget();
    }
  }

  private onUnload(callback: () => void): void {
    this.unloading = true;
    try {
      // no manager yet: the start may still be writing — it starts no program now, the last word comes after it
      void (this.manager ? this.closeAll() : this.starting.then(() => this.closeAll()))
        .catch((err: unknown) => this.log.debug(`onUnload: final writes rejected: ${errText(err)}`))
        .finally(callback);
    } catch {
      callback();
    }
  }
}

if (require.main !== module) {
  module.exports = Object.assign(
    (options: Partial<utils.AdapterOptions> | undefined) => new DownloadManagerAdapter(options),
    { DownloadManagerAdapter },
  );
} else {
  (() => new DownloadManagerAdapter())();
}
