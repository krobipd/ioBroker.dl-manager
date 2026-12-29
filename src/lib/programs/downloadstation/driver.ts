import { errText } from "../../err-text";
import { recordIn, recordsIn } from "../../core/answer";
import { EmulatedPause, memoryPauseStore } from "../../core/emulated-pause";
import { ProtocolError, RefusedError } from "../../core/errors";
import type { Capability, Command, DriverDeps, ProgramConfig, ProgramDriver, ProgramSnapshot } from "../../core/model";
import { asRecord, asText, nonNegative, toKiB } from "../../core/units";
import { DsClient, perId } from "./client";
import { infoOf, isRunning, rawStatus, taskOf, toSnapshot, uploadLimitFields, type DsTask } from "./map";

/** How many polls after a pause a task that runs again is paused once more instead of counting as started. */
const WATCH_POLLS = 2;
/** Raw states whose files Download Station keeps on removal: the cmeans spec's `finished` filter. */
const KEPT: ReadonlySet<string> = new Set(["finished", "seeding"]);
/** Raw states of an unfinished task, whose data Download Station discards on removal (cmeans spec `delete_download`). */
const DISCARDED: ReadonlySet<string> = new Set([
  "waiting",
  "downloading",
  "downloading:idle",
  "downloading:metadata",
  "paused",
  "filehosting_waiting",
  "error",
]);

/**
 * What a removal does with the files. No source says it for a task that finishes, extracts or checks its hashes, for a
 * paused one with every byte (or whose byte count is missing), for one whose extraction failed after the download, nor
 * for a state the adapter does not know (cmeans/mcp-synology cd9b9c7, Synology's Web API guide; 2026-12-29).
 *
 * @param t one task
 * @returns what becomes of its files, or undefined where no source says it
 */
function filesOnRemoval(t: DsTask): "kept" | "discarded" | undefined {
  const raw = rawStatus(t);
  const loaded = nonNegative(asRecord(asRecord(t.row.additional).transfer).size_downloaded);
  const detail = asText(asRecord(t.row.status_extra).error_detail);
  if ((raw === "paused" && loaded === null) || (raw === "error" && detail.startsWith("extract_failed"))) {
    return undefined;
  }
  return KEPT.has(raw) ? "kept" : DISCARDED.has(raw) ? "discarded" : undefined;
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
 * 7.1 to 7.4.1, paused on 7.1 and 7.2.2; with `force_complete` it depends on the source, cmeans #128 and #208). So a
 * removal is offered only where it is known what happens to the files, and only as the switch asks
 * ({@link filesOnRemoval}, core decisions D-04 and D-13).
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
        new Set(tasks.filter(t => isRunning(t) && !again.has(t.id)).map(t => t.id)),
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
   * @returns whether removing it reaches what core decision D-04 asks, as Download Station's last answer stands
   */
  public removable(key: string, deleteFiles: boolean): boolean {
    return this.refusal(key, deleteFiles) === undefined;
  }

  /**
   * @param key the task id
   * @param deleteFiles the files go too
   * @returns why Download Station cannot remove the task as asked, or undefined
   */
  private refusal(key: string, deleteFiles: boolean): string | undefined {
    const t = this.tasks.get(key);
    if (!t) {
      return "Download Station's last answer does not list this download";
    }
    const files = filesOnRemoval(t);
    if (!files) {
      return "it is not known what Download Station does with the files of a download in this state";
    }
    if (files === "kept" && deleteFiles) {
      return "Download Station does not delete the files of a finished download";
    }
    if (files === "discarded" && !deleteFiles) {
      return "Download Station deletes what an unfinished download loaded";
    }
    return undefined;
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
        // without force_complete Download Station keeps a finished task's files and discards what an unfinished one
        // loaded (cmeans spec `delete_download`) — a removal it cannot carry out as asked, or whose outcome for the
        // files is not known, is refused (core decision D-13)
        const refused = this.refusal(cmd.key, cmd.deleteFiles === true);
        if (refused) {
          throw new RefusedError(refused);
        }
        await this.each("delete", [cmd.key], { force_complete: "false" });
        return;
      }
      case "add":
        // one link per call: v1 reads `uri` as a comma-separated list (cmeans tasks.py, #397)
        // Download Station starts the task and names no id: while the pause holds, the poll that lists it pauses it
        await this.client.call("SYNO.DownloadStation.Task", "create", { uri: cmd.url.replace(/,/g, "\\,") });
        return;
      case "pauseAll":
        await this.pause.pause(
          (await this.list()).filter(isRunning).map(t => t.id),
          keys => this.halt(keys),
        );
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
