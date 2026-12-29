import { recordsIn } from "../../core/answer";
import { ProtocolError, refuseUnlessNow } from "../../core/errors";
import { ProgramVersion } from "../../core/version";
import type {
  Capability,
  Command,
  ExtraDefinition,
  ProgramDriver,
  ProgramSnapshot,
  DriverDeps,
  ProgramConfig,
  Removable,
} from "../../core/model";
import { RETRY_EXTRA } from "../retry-extra";
import { NzbClient } from "./client";
import { toSnapshot } from "./map";
import { asText, toKiB } from "../../core/units";

/**
 * The states of a queued job a removal reaches. In every other one NZBGet post-processes it: the job has its `PostInfo`
 * (XmlRpc.cpp `DetectStatus`), and with it no delete action takes it out of the queue (PrePostProcessor.cpp
 * `DownloadQueueUpdate`, NZBGet 24.8 and 26.3): the removal waits until the job stands in the history, where it keeps its
 * NZBID (HistoryCoordinator.cpp `AddToHistory`).
 */
const REMOVABLE: ReadonlySet<string> = new Set(["QUEUED", "PAUSED", "DOWNLOADING", "FETCHING"]);

const KEEPS_FINISHED = "NZBGet does not delete the files of a finished download";

/** How often a removed link is looked for in NZBGet's lists, and how long the driver waits between. */
const PARK_ATTEMPTS = 5;
const PARK_WAIT_MS = 1_000;

/** One entry of the queue or the history. */
type Entry = Record<string, unknown>;

/** The queued jobs and the history entries of one answer, by NZBID. */
interface Lists {
  queue: ReadonlyMap<string, Entry>;
  history: ReadonlyMap<string, Entry>;
}

const byId = (list: unknown, what: string): ReadonlyMap<string, Entry> =>
  new Map(recordsIn(list, what).map(e => [String(e.NZBID), e]));

const isLink = (e: Entry | undefined): boolean => asText(e?.Kind) === "URL";

/** Download a failed job again (`HistoryRedownload`). */
const EXTRAS: readonly ExtraDefinition[] = [RETRY_EXTRA];

/** NZBGet (nzbgetcom 24 – 26). Real global pause; no speed, ETA or added time per job. */
export class NzbDriver implements ProgramDriver {
  public readonly type = "nzbget";
  public readonly capabilities: ReadonlySet<Capability> = new Set<Capability>([
    "globalPause",
    "itemPause",
    "itemRemove",
    "add",
    "speedLimit",
    "freeSpace",
    "itemFinished",
    "category",
    "itemError",
  ]);
  public readonly extras = EXTRAS;
  private readonly client: NzbClient;
  private readonly version = new ProgramVersion();
  /** The lists of the last answer. */
  private lists: Lists = { queue: new Map(), history: new Map() };

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(
    cfg: ProgramConfig,
    private readonly deps: DriverDeps,
  ) {
    this.client = new NzbClient(cfg, deps);
  }

  /** @returns one complete query */
  public poll(): Promise<ProgramSnapshot> {
    return this.version.poll(
      async () => asText(await this.client.call("version")),
      version => this.query(version),
    );
  }

  /**
   * @param version the program's version
   * @returns one complete query
   */
  private async query(version: string): Promise<ProgramSnapshot> {
    const status = await this.client.call("status");
    const groups = await this.client.call("listgroups", [0]);
    const history = await this.client.call("history", [false]);
    // toSnapshot refuses a list out of shape — the queue is taken only from an answer it accepted
    const snapshot = toSnapshot(version, status, groups, history, m => this.deps.log.debug(m));
    this.lists = { queue: byId(groups, "NZBGet's listgroups"), history: byId(history, "NZBGet's history") };
    return snapshot;
  }

  /** @returns NZBGet's lists now — the queue first: what leaves it meanwhile stands in the history */
  private async readLists(): Promise<Lists> {
    const queue = byId(await this.client.call("listgroups", [0]), "NZBGet's listgroups");
    return { queue, history: byId(await this.client.call("history", [false]), "NZBGet's history") };
  }

  /**
   * The edit actions that remove a download as asked, so that neither the queue nor the history lists it any more (core
   * decisions D-04 and D-13). Out of the queue only GroupFinalDelete leaves no history entry, and it deletes what the job
   * loaded (QueueEditor.cpp `EditGroup`, `SetAvoidHistory`, `SetCleanupDisk`). GroupParkDelete would keep the files, but
   * its history entry goes only together with them. A link NZBGet has not made a job of yet loaded nothing: whatever the
   * action, it goes into the history while it waits (UrlCoordinator.cpp `DeleteQueueEntry`) and is deleted there. But it
   * can become a loading job under the same id at any moment (QueueCoordinator.cpp `AddNzbFileToQueue`), so with the
   * switch off it is parked, which never deletes a file, and {@link parked} says whether it still was a link. From the
   * history HistoryDelete deletes the folder of a job that was deleted or failed its repair or unpack, and keeps every
   * other's (HistoryCoordinator.cpp `HistoryDelete`); a URL entry loaded nothing. What NZBGet cannot remove as asked is
   * refused.
   *
   * @param key the NZBID
   * @param deleteFiles the files go too
   * @param lists NZBGet's lists
   * @returns the edit actions, or when else NZBGet can remove the job as asked
   */
  private removal(
    key: string,
    deleteFiles: boolean,
    lists: Lists,
  ): { actions: readonly string[] } | Exclude<Removable, "now"> {
    const job = lists.queue.get(key);
    if (job) {
      if (!REMOVABLE.has(asText(job.Status))) {
        return deleteFiles ? { never: KEEPS_FINISHED } : "waits";
      }
      if (isLink(job)) {
        return { actions: [deleteFiles ? "GroupFinalDelete" : "GroupParkDelete", "HistoryDelete"] };
      }
      if (!deleteFiles) {
        return { never: "NZBGet keeps the files of an unfinished download only in its history" };
      }
      return { actions: ["GroupFinalDelete"] };
    }
    const entry = lists.history.get(key);
    if (!entry) {
      return { never: "NZBGet's last answer does not list this download" };
    }
    if (asText(entry.Kind) === "NZB") {
      const deletesFolder =
        asText(entry.DeleteStatus) !== "NONE" ||
        asText(entry.ParStatus) === "FAILURE" ||
        ["FAILURE", "PASSWORD"].includes(asText(entry.UnpackStatus));
      if (deletesFolder && !deleteFiles) {
        return { never: "NZBGet deletes the files of a deleted or failed download" };
      }
      if (!deletesFolder && deleteFiles) {
        return { never: KEEPS_FINISHED };
      }
    }
    return { actions: ["HistoryDelete"] };
  }

  /**
   * @param key the NZBID
   * @param deleteFiles the files go too
   * @returns when it can be removed as core decision D-04 asks, as NZBGet's last answer stands
   */
  public removable(key: string, deleteFiles: boolean): Removable {
    const removal = this.removal(key, deleteFiles, this.lists);
    return typeof removal === "object" && "actions" in removal ? "now" : removal;
  }

  /**
   * Looks where a link went that was parked. NZBGet ends the fetching of a link first and moves it only then
   * (UrlCoordinator.cpp `UrlCompleted`).
   *
   * @param key the NZBID
   * @returns whether it stands in the history as a link; false: NZBGet lists it no more, it keeps no history
   */
  private async parked(key: string): Promise<boolean> {
    for (let attempt = 0; attempt < PARK_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await new Promise<void>(resolve => {
          // the adapter refuses a timer while it stops — then there is nothing left to wait for
          if (this.deps.setTimeout(resolve, PARK_WAIT_MS) === undefined) {
            resolve();
          }
        });
      }
      const { queue, history } = await this.readLists();
      const entry = queue.get(key) ?? history.get(key);
      if (entry && !isLink(entry)) {
        throw new ProtocolError("nzbget: the link became a download before it was removed");
      }
      if (!queue.has(key)) {
        return entry !== undefined;
      }
    }
    throw new ProtocolError("nzbget: the link is still in the queue");
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    const id = (key: string): number[] => [Number(key)];
    switch (cmd.kind) {
      case "pause":
      case "resume":
        if (!this.lists.queue.has(cmd.key)) {
          throw new ProtocolError("nzbget: only a job in the queue can be paused or resumed");
        }
        await this.client.call("editqueue", [cmd.kind === "pause" ? "GroupPause" : "GroupResume", "", id(cmd.key)]);
        return;
      case "remove": {
        const deleteFiles = cmd.deleteFiles === true;
        // a link may have become a job since the last poll
        const reread = !deleteFiles && isLink(this.lists.queue.get(cmd.key));
        const removal = this.removal(cmd.key, deleteFiles, reread ? await this.readLists() : this.lists);
        if (removal === "waits" || "never" in removal) {
          return refuseUnlessNow(removal);
        }
        for (const action of removal.actions) {
          // an action that finds nothing answers false and is no failure
          await this.client.call("editqueue", [action, "", id(cmd.key)]);
          if (action === "GroupParkDelete" && !(await this.parked(cmd.key))) {
            return;
          }
        }
        return;
      }
      case "add":
        await this.client.call("append", ["", cmd.url, "", 0, false, false, "", 0, "SCORE", false, []]);
        return;
      case "pauseAll":
        await this.client.call("pausedownload");
        return;
      case "resumeAll":
        await this.client.call("resumedownload");
        return;
      case "setSpeedLimit":
        // rate() takes KB/s (1024), status() reports B/s
        await this.client.call("rate", [cmd.bps > 0 ? toKiB(cmd.bps) : 0]);
        return;
      case "extra":
        if (cmd.name === "retry" && cmd.key) {
          await this.client.call("editqueue", ["HistoryRedownload", "", id(cmd.key)]);
          return;
        }
        throw new ProtocolError(`nzbget: unknown extra ${cmd.name}`);
      default:
        throw new ProtocolError("nzbget: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }
}
