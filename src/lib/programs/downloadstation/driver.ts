import { errText } from "../../err-text";
import { recordIn, recordsIn } from "../../core/answer";
import { EmulatedPause, memoryPauseStore } from "../../core/emulated-pause";
import { ProtocolError, refuseUnlessNow } from "../../core/errors";
import type {
  Capability,
  Command,
  DriverDeps,
  ProgramConfig,
  ProgramDriver,
  ProgramSnapshot,
  Removable,
} from "../../core/model";
import { asRecord, asText, toKiB } from "../../core/units";
import { DsClient, perId } from "./client";
import { bytesOf, infoOf, isRunning, taskOf, toSnapshot, uploadLimitFields, type DsTask } from "./map";

/** How many polls after a pause a task that runs again is paused once more instead of counting as started. */
const WATCH_POLLS = 2;
/** Raw states of a finished task: Download Station keeps its files on removal (the cmeans spec's `finished` filter). */
const FINISHED: ReadonlySet<string> = new Set(["finished", "seeding"]);
/** Raw states of a task that has loaded everything and is moved or unpacked — it becomes a finished one. */
const PROCESSED: ReadonlySet<string> = new Set(["finishing", "extracting"]);
/** Raw states that tell on their own that a task is unfinished, also in an answer without its byte count. */
const UNFINISHED: ReadonlySet<string> = new Set(["waiting", "downloading", "filehosting_waiting", "error"]);

/**
 * @param t one task
 * @returns whether every byte is loaded, as far as the answer tells it
 */
function isComplete(t: DsTask): boolean {
  const { size, done } = bytesOf(t);
  return size !== null && done === size;
}

/**
 * When Download Station removes a task the way core decision D-04 asks. It keeps the files of a finished task and
 * discards what an unfinished one loaded (cmeans/mcp-synology cd9b9c7, spec `delete_download`; measured there with HTTP
 * tasks only). A task that has every byte becomes a finished one, so its removal waits for that — but one that failed
 * after the download stays as it is, and no source says what becomes of its files (also looked through 2026-12-29:
 * Synology's Web API guide, py-synologydsm-api).
 *
 * @param t one task
 * @param deleteFiles the files go too
 * @returns when it can be removed so
 */
function removableAs(t: DsTask, deleteFiles: boolean): Removable {
  const complete = isComplete(t);
  const failed = t.status === "error";
  if (failed && (complete || asText(asRecord(t.row.status_extra).error_detail).startsWith("extract_failed"))) {
    return { never: "it is not known what Download Station does with the files of a download that failed once loaded" };
  }
  const finished = FINISHED.has(t.status);
  if (finished || complete || PROCESSED.has(t.status)) {
    if (deleteFiles) {
      return { never: "Download Station does not delete the files of a finished download" };
    }
    return finished ? "now" : "waits";
  }
  if (bytesOf(t).done === null && !UNFINISHED.has(t.status)) {
    return { never: "Download Station does not say yet how much of the download is loaded" };
  }
  return deleteFiles ? "now" : { never: "Download Station deletes what an unfinished download loaded" };
}

/**
 * Synology Download Station over the v1 Web API (`SYNO.DownloadStation.Task`, `.Info`) — every call of it has a live
 * answer behind it (cmeans/mcp-synology, DSM 7.2.2). Download Station has no pause for everything: the adapter makes it
 * from the pause per task. A pause on a task that is still starting can come undone — DSM answers ok and the task loads
 * again, mostly within a second; a second pause held in all 69 cases measured (cmeans spec, #243, DSM 7.1–7.4.1). So a
 * task the adapter paused that runs again within the next two polls is paused once more. Download Station adds a link
 * running and names no task (`create` answers success alone): while the pause holds, the next poll pauses the new
 * running tasks. Remove takes a task out of the list with `force_complete=false`: Download Station keeps a finished
 * task's files and discards an unfinished one's partial data (cmeans spec; measured on HTTP tasks only, loading on DSM
 * 7.1 to 7.4.1, paused on 7.1 and 7.2.2; with `force_complete` it depends on the source, cmeans #128 and #208). When a
 * removal goes out and when it waits: {@link removableAs} (core decisions D-04 and D-13).
 */
export class DsDriver implements ProgramDriver {
  public readonly type = "downloadstation";
  public readonly capabilities: ReadonlySet<Capability> = new Set<Capability>([
    "globalPause",
    "itemPause",
    "itemRemove",
    "add",
    // no "speedLimit": Download Station keeps a download limit per protocol, none for the whole program (map.ts)
    "upload",
    "uploadLimit",
    "itemSpeed",
    "itemEta",
    "itemAdded",
    "itemFinished",
    "itemError",
  ]);
  public readonly extras = [];
  private readonly client: DsClient;
  private readonly pause: EmulatedPause;
  private readonly debug: (msg: string) => void;
  /** Version and manager right, read with the first query and again after a failed one; null = read them. */
  private info: { version: string; manager: boolean } | null = null;
  /** The last `getconfig` — which upload limit fields there are. */
  private config: Record<string, unknown> = {};
  /** The tasks of the last list, by id. */
  private tasks = new Map<string, DsTask>();

  /** Tasks the user removes that are not finished yet: no pause of the adapter holds them until they are gone. */
  private readonly leaving = new Set<string>();

  /** Tasks the adapter paused, with the polls left in which one that runs again is paused once more. */
  private readonly watched = new Map<string, number>();

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(cfg: ProgramConfig, deps: DriverDeps) {
    this.client = new DsClient(cfg, deps);
    this.pause = new EmulatedPause(deps.pauseStore ?? memoryPauseStore());
    this.debug = (m: string): void => deps.log.debug(m);
  }

  /** @returns one complete query */
  public async poll(): Promise<ProgramSnapshot> {
    try {
      this.info ??= infoOf(await this.client.call("SYNO.DownloadStation.Info", "getinfo"));
      const tasks = await this.list();
      this.config = recordIn(
        await this.client.call("SYNO.DownloadStation.Info", "getconfig"),
        "Download Station's settings",
      );
      const again = await this.pauseAgain(tasks);
      const paused = await this.pause.observe(
        new Set(this.toHalt(tasks).filter(k => !again.has(k))),
        new Set(this.tasks.keys()),
        k => this.haltOne(k),
        (k, err) => this.debug(`downloadstation: ${k} not paused — ${errText(err)}`),
      );
      return this.pause.shown(toSnapshot(this.info.version, tasks, this.config, this.info.manager, paused, this.debug));
    } catch (err: unknown) {
      this.info = null;
      this.client.reset();
      throw err;
    }
  }

  /**
   * @param key the task id
   * @param deleteFiles the files go too
   * @returns when it can be removed as core decision D-04 asks, as Download Station's last answer stands
   */
  public removable(key: string, deleteFiles: boolean): Removable {
    const t = this.tasks.get(key);
    return t ? removableAs(t, deleteFiles) : { never: "Download Station's last answer does not list this download" };
  }

  /**
   * A paused task with every byte finishes only when it goes on, so exactly this one is resumed — also while the adapter
   * holds the program paused.
   *
   * @param key the task the user removes
   */
  public async prepareRemoval(key: string): Promise<void> {
    const known = this.leaving.has(key);
    this.leaving.add(key);
    this.watched.delete(key);
    const t = this.tasks.get(key);
    if (t?.status !== "paused" || !isComplete(t)) {
      return;
    }
    try {
      await this.each("resume", [key]);
    } catch (err: unknown) {
      if (!known) {
        this.leaving.delete(key);
      }
      throw err;
    }
  }

  /**
   * @param tasks the tasks of one list
   * @returns the ids the adapter's pause halts: what runs, but no task that goes on only to be removed — a failed one is
   *   given up and no longer such a task
   */
  private toHalt(tasks: readonly DsTask[]): string[] {
    for (const t of tasks) {
      if (t.status === "error") {
        this.leaving.delete(t.id);
      }
    }
    return tasks.filter(t => isRunning(t) && !this.leaving.has(t.id)).map(t => t.id);
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    switch (cmd.kind) {
      case "pause":
        await this.pause.pauseOne(cmd.key, k => this.haltOne(k));
        return;
      case "resume":
        await this.pause.resumeOne(cmd.key, k => {
          this.watched.delete(k);
          return this.each("resume", [k]);
        });
        return;
      case "remove": {
        // without force_complete, which Download Station refuses for a finished task (error 405, cmeans #130)
        refuseUnlessNow(this.removable(cmd.key, cmd.deleteFiles === true));
        this.leaving.delete(cmd.key);
        await this.each("delete", [cmd.key], { force_complete: "false" });
        return;
      }
      case "add":
        // one link per call: v1 reads `uri` as a comma-separated list (cmeans tasks.py, #397)
        // Download Station starts the task and names no id: while the pause holds, the poll that lists it pauses it
        await this.client.call("SYNO.DownloadStation.Task", "create", { uri: cmd.url.replace(/,/g, "\\,") });
        return;
      case "pauseAll":
        await this.pause.pause(this.toHalt(await this.list()), keys => this.halt(keys));
        return;
      case "resumeAll":
        // not again: check the codes per id — Download Station names every id (recording task-resume-v1: 0 and 405),
        // and a task it refuses stays paused, like the one aria2 skips (8db57dc)
        await this.pause.resume(async keys => {
          await this.list();
          const listed = keys.filter(k => this.tasks.has(k));
          for (const k of keys) {
            this.watched.delete(k);
          }
          if (listed.length) {
            await this.client.call("SYNO.DownloadStation.Task", "resume", { id: listed.join(",") });
          }
        });
        return;
      case "setUploadLimit":
        await this.setUploadLimit(cmd.bps);
        return;
      default:
        throw new ProtocolError("Download Station: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }

  /** @returns every task (offset 0, limit -1 — the list's `total` is the page, not the queue, cmeans spec) */
  private async list(): Promise<DsTask[]> {
    const data = recordIn(
      await this.client.call("SYNO.DownloadStation.Task", "list", {
        additional: "detail,transfer",
        offset: "0",
        limit: "-1",
      }),
      "Download Station's task list",
    );
    const tasks = recordsIn(data.tasks, "Download Station's task list").map(taskOf);
    this.tasks = new Map(tasks.map(t => [t.id, t]));
    return tasks;
  }

  /**
   * @param method `pause`, `resume` or `delete`
   * @param keys task ids
   * @param extra further fields
   */
  private async each(method: string, keys: readonly string[], extra: Record<string, string> = {}): Promise<void> {
    const codes = perId(
      await this.client.call("SYNO.DownloadStation.Task", method, { id: keys.join(","), ...extra }),
      `${method}`,
    );
    const refused = keys.filter(k => (codes.get(k) ?? 0) !== 0);
    if (refused.length) {
      throw new ProtocolError(
        `Download Station refused ${method} for ${refused.map(k => `${k} (error ${codes.get(k)})`).join(", ")}`,
      );
    }
  }

  /**
   * @param keys tasks that run
   * @returns the ones Download Station paused (a task may have finished meanwhile: 405 for it alone)
   */
  private async halt(keys: string[]): Promise<string[]> {
    const codes = perId(await this.client.call("SYNO.DownloadStation.Task", "pause", { id: keys.join(",") }), "pause");
    const done = keys.filter(k => codes.get(k) === 0);
    for (const k of done) {
      this.watched.set(k, WATCH_POLLS);
    }
    return done;
  }

  /** @param key the task to pause — watched, as Download Station may start it once more */
  private async haltOne(key: string): Promise<void> {
    await this.each("pause", [key]);
    this.watched.set(key, WATCH_POLLS);
  }

  /**
   * The paused tasks this poll still watches: a gone one is forgotten, one that runs again is paused once more.
   *
   * @param tasks this poll's tasks
   * @returns the ids paused again — not newly started ones the pause has to hold
   */
  private async pauseAgain(tasks: readonly DsTask[]): Promise<Set<string>> {
    const again: string[] = [];
    for (const [k, left] of [...this.watched]) {
      const t = this.tasks.get(k);
      if (t && isRunning(t)) {
        again.push(k);
      } else if (!t || left <= 1) {
        this.watched.delete(k);
      } else {
        this.watched.set(k, left - 1);
      }
    }
    if (!again.length) {
      return new Set();
    }
    const codes = perId(await this.client.call("SYNO.DownloadStation.Task", "pause", { id: again.join(",") }), "pause");
    // paused once more only once — a pause that did not reach Download Station stays watched for the next poll
    for (const k of again) {
      this.watched.delete(k);
    }
    const held = new Set(again.filter(k => codes.get(k) === 0));
    for (const t of tasks) {
      if (held.has(t.id)) {
        t.status = "paused";
      }
    }
    return held;
  }

  /**
   * @param bps bytes per second, 0 = unlimited — written into every upload limit field
   */
  private async setUploadLimit(bps: number): Promise<void> {
    this.info ??= infoOf(await this.client.call("SYNO.DownloadStation.Info", "getinfo"));
    if (!this.info.manager) {
      // a non-manager's setserverconfig answers success and changes nothing (live, cmeans #123)
      throw new ProtocolError("Download Station: only a Download Station manager can set the upload limit");
    }
    const value = String(bps > 0 ? toKiB(bps) : 0);
    await this.client.call(
      "SYNO.DownloadStation.Info",
      "setserverconfig",
      Object.fromEntries(uploadLimitFields(this.config).map(f => [f, value])),
    );
  }
}
