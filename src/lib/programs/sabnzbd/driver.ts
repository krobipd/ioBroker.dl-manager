import { AuthError, ProtocolError, RefusedError } from "../../core/errors";
import type {
  Capability,
  Command,
  ExtraDefinition,
  ProgramDriver,
  ProgramSnapshot,
  DriverDeps,
  ProgramConfig,
} from "../../core/model";
import { idIn, recordIn, recordsIn } from "../../core/answer";
import { asText, toKiB } from "../../core/units";
import { RETRY_EXTRA } from "../retry-extra";
import { SabClient } from "./client";
import { toSnapshot, userPause } from "./map";

/** History entries the driver mirrors — without a limit SABnzbd applies its own (short) history_limit. */
const HISTORY_LIMIT = "1000";

/**
 * History states a removal reaches: a job waiting for post-processing, a completed and a failed one. A job SABnzbd
 * post-processes right now it does not remove at all (postproc.py `delete`, SABnzbd 4.5.5 and 5.1.3).
 */
const REMOVABLE = new Set(["Queued", "Completed", "Failed"]);

/** Retry of a failed job (a new nzo_id: the old channel goes, a new one comes). */
const EXTRAS: readonly ExtraDefinition[] = [RETRY_EXTRA];

/** SABnzbd 4.x / 5.x. Real global pause; no speed or ETA per job (SABnzbd reports neither). */
export class SabDriver implements ProgramDriver {
  public readonly type = "sabnzbd";
  public readonly capabilities: ReadonlySet<Capability> = new Set<Capability>([
    "globalPause",
    "itemPause",
    "itemRemove",
    "add",
    "speedLimit",
    "freeSpace",
    "itemAdded",
    "itemFinished",
    "category",
    "itemError",
  ]);
  public readonly extras = EXTRAS;
  private readonly client: SabClient;
  private historyUpdate = "0";
  private history: unknown[] = [];
  private inQueue = new Set<string>();
  /** The user's pause as last seen or sent — SABnzbd's own pause for post-processing looks the same without a job. */
  private paused: boolean | undefined;

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(
    cfg: ProgramConfig,
    private readonly deps: DriverDeps,
  ) {
    this.client = new SabClient(cfg, deps);
  }

  /** @returns one complete query */
  public async poll(): Promise<ProgramSnapshot> {
    const queue = recordIn((await this.client.call({ mode: "queue" })).queue, "SABnzbd's queue");
    const slots = recordsIn(queue.slots, "SABnzbd's queue slots").map(s =>
      idIn(s, "nzo_id", "SABnzbd's queue", "text"),
    );
    const h = (
      await this.client.call({ mode: "history", limit: HISTORY_LIMIT, last_history_update: this.historyUpdate })
    ).history;
    // an unchanged history comes as `false` — the one read before stays
    if (h !== false) {
      const hist = recordIn(h, "SABnzbd's history");
      const history = recordsIn(hist.slots, "SABnzbd's history slots");
      history.forEach(e => idIn(e, "nzo_id", "SABnzbd's history", "text"));
      this.history = history;
      const update = hist.last_history_update;
      this.historyUpdate = typeof update === "number" || typeof update === "string" ? String(update) : "0";
    }
    this.inQueue = new Set(slots);
    this.paused = userPause(queue, this.history, this.paused);
    return toSnapshot(queue, this.history, m => this.deps.log.debug(m), this.paused);
  }

  /**
   * Removes a job (core decisions D-04 and D-13). Without `del_files` SABnzbd keeps what it loaded; with it, it deletes a
   * queued job's data and a failed job's folder, never a completed job's files (api.py `_api_queue_delete`,
   * `_api_history_delete`; database.py `get_incomplete_path`; nzbstuff.py / nzb/object.py `purge_data`; SABnzbd 4.5.5
   * and 5.1.3).
   *
   * @param key the job's nzo_id
   * @param deleteFiles the files go too
   */
  private async remove(key: string, deleteFiles: boolean): Promise<void> {
    const refused = this.refusal(key, deleteFiles);
    if (refused) {
      throw new RefusedError(refused);
    }
    const del: Record<string, string> = deleteFiles ? { del_files: "1" } : {};
    const mode = this.inQueue.has(key) ? "queue" : "history";
    await this.client.call({ mode, name: "delete", value: key, ...del });
    this.historyUpdate = "0";
  }

  /**
   * @param key the job's nzo_id
   * @param deleteFiles the files go too
   * @returns whether removing it reaches what core decision D-04 asks, as SABnzbd's last answer stands
   */
  public removable(key: string, deleteFiles: boolean): boolean {
    return this.refusal(key, deleteFiles) === undefined;
  }

  /**
   * @param key the job's nzo_id
   * @param deleteFiles the files go too
   * @returns why SABnzbd cannot remove the job as asked, or undefined
   */
  private refusal(key: string, deleteFiles: boolean): string | undefined {
    if (this.inQueue.has(key)) {
      return undefined;
    }
    const entry = this.history.find(e => (e as Record<string, unknown>).nzo_id === key) as Record<string, unknown>;
    const status = entry ? asText(entry.status) : undefined;
    if (status === undefined) {
      return "SABnzbd's last answer does not list this download";
    }
    if (!REMOVABLE.has(status)) {
      return "SABnzbd removes no download while it post-processes it";
    }
    if (deleteFiles && status === "Completed") {
      return "SABnzbd does not delete the files of a finished download";
    }
    return undefined;
  }

  /** @returns the version, after SABnzbd confirmed the key as its full API key (`mode=auth`, no warning on a miss) */
  public async test(): Promise<string> {
    const auth = (await this.client.callWithoutKey({ mode: "auth", key: this.client.apiKey })).auth;
    if (typeof auth !== "string") {
      throw new ProtocolError("sabnzbd: mode=auth answered no key kind — answer refused");
    }
    if (auth !== "apikey") {
      throw new AuthError(
        auth === "nzbkey"
          ? "sabnzbd: this is the NZB key — the adapter needs the API key"
          : "sabnzbd: the API key was not accepted",
      );
    }
    const version = (await this.client.callWithoutKey({ mode: "version" })).version;
    return asText(version);
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    switch (cmd.kind) {
      case "pause":
      case "resume":
        if (!this.inQueue.has(cmd.key)) {
          throw new ProtocolError("sabnzbd: only a job in the queue can be paused or resumed");
        }
        await this.client.call({ mode: "queue", name: cmd.kind, value: cmd.key });
        return;
      case "remove":
        await this.remove(cmd.key, cmd.deleteFiles === true);
        return;
      case "add":
        await this.client.call({ mode: "addurl", name: cmd.url });
        return;
      case "pauseAll":
        await this.client.call({ mode: "pause" });
        this.paused = true;
        return;
      case "resumeAll":
        await this.client.call({ mode: "resume" });
        this.paused = false;
        return;
      case "setSpeedLimit":
        // with a unit: a bare 1–100 would be a percentage of bandwidth_max
        await this.client.call({
          mode: "config",
          name: "speedlimit",
          value: cmd.bps > 0 ? `${toKiB(cmd.bps)}K` : "0",
        });
        return;
      case "extra":
        if (cmd.name === "retry" && cmd.key) {
          await this.client.call({ mode: "retry", value: cmd.key });
          this.historyUpdate = "0";
          return;
        }
        throw new ProtocolError(`sabnzbd: unknown extra ${cmd.name}`);
      default:
        throw new ProtocolError("sabnzbd: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }
}
