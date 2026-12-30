import { recordsIn } from "../../core/answer";
import { errText } from "../../err-text";
import { EmulatedPause, memoryPauseStore } from "../../core/emulated-pause";
import { ProtocolError } from "../../core/errors";
import type { Capability, Command, DriverDeps, ProgramConfig, ProgramDriver, ProgramSnapshot } from "../../core/model";
import { toKiB } from "../../core/units";
import { ProgramVersion } from "../../core/version";
import { NvClient } from "./client";
import { entryOf, isRunning, limitOf, toSnapshot, versionOf, type NvEntry } from "./map";

/**
 * NZBVortex over its Network API (documentation rev. 1.7, API level 2.3). NZBVortex has calls to pause and resume
 * everything (`nzb/pause`, `nzb/resume`), but no answer says whether everything is paused, and the resume would start the
 * NZBs the user paused himself too: the adapter makes the pause for everything from the pause per NZB, as for the other
 * programs without one. A link goes in with `nzb/add?url=`; NZBVortex queues it a little later and names it by the
 * `add_uuid` of its answer, which the entry carries as `addUUID` from then on (API level 2.3, Sonarr NzbVortex.cs) —
 * while the pause holds, the poll that finds it pauses it. It has no history: a removed NZB is in no list any more.
 */
export class NvDriver implements ProgramDriver {
  public readonly type = "nzbvortex";
  public readonly capabilities: ReadonlySet<Capability> = new Set<Capability>([
    "globalPause",
    "itemPause",
    "itemRemove",
    "add",
    "speedLimit",
    "itemSpeed",
    "itemEta",
    "category",
    "itemError",
  ]);
  public readonly extras = [];
  private readonly client: NvClient;
  private readonly pause: EmulatedPause;
  private readonly debug: (msg: string) => void;
  private readonly version = new ProgramVersion();
  /** The entries of the last queue, by id. */
  private entries = new Map<string, NvEntry>();

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(cfg: ProgramConfig, deps: DriverDeps) {
    this.client = new NvClient(cfg, deps);
    this.pause = new EmulatedPause(deps.pauseStore ?? memoryPauseStore());
    this.debug = (m: string): void => deps.log.debug(m);
  }

  /** @returns one complete query */
  public async poll(): Promise<ProgramSnapshot> {
    try {
      return await this.version.poll(
        async () => versionOf(await this.client.get("app/appversion")),
        version => this.query(version),
      );
    } catch (err: unknown) {
      this.client.reset();
      throw err;
    }
  }

  /**
   * @param version the program's version
   * @returns one complete query
   */
  private async query(version: string): Promise<ProgramSnapshot> {
    const entries = await this.list();
    const limit = limitOf(await this.client.get("speedlimit"));
    const paused = await this.pause.observe(
      new Set(entries.filter(isRunning).map(e => e.id)),
      new Set(this.entries.keys()),
      k => this.client.get(`nzb/${k}/pause`),
      (k, err) => this.debug(`nzbvortex: ${k} not paused — ${errText(err)}`),
    );
    return this.pause.shown(toSnapshot(version, entries, limit, paused, this.debug));
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    switch (cmd.kind) {
      case "pause":
        await this.pause.pauseOne(idOf(cmd.key), k => this.client.get(`nzb/${k}/pause`));
        return;
      case "resume":
        await this.pause.resumeOne(idOf(cmd.key), k => this.client.get(`nzb/${k}/resume`));
        return;
      case "remove":
        // `cancel` takes the NZB out of the queue and leaves its files, `cancelDelete` deletes them (documentation p. 20)
        await this.client.get(`nzb/${idOf(cmd.key)}/${cmd.deleteFiles ? "cancelDelete" : "cancel"}`);
        return;
      case "add":
        // a GET with the link in the query, as NZBVortex's web interface and its PHP example send it; NZBVortex starts
        // it: while the adapter holds the program paused, the poll that lists it pauses it
        await this.client.get("nzb/add", { url: cmd.url });
        return;
      case "pauseAll":
        await this.pause.pauseEach(
          (await this.list()).filter(isRunning).map(e => e.id),
          k => this.client.get(`nzb/${k}/pause`),
          (k, err) => this.debug(`nzbvortex: ${k} not paused — ${errText(err)}`),
        );
        return;
      case "resumeAll":
        // a held NZB that is gone meanwhile is skipped without a call
        await this.list();
        await this.pause.resumeEach(
          k => (this.entries.has(k) ? this.client.get(`nzb/${k}/resume`) : Promise.resolve()),
          (k, err) => this.debug(`nzbvortex: ${k} not resumed — ${errText(err)}`),
        );
        return;
      case "setSpeedLimit":
        await (cmd.bps > 0
          ? this.client.get("speedlimit/enable", { speed: String(toKiB(cmd.bps)) })
          : this.client.get("speedlimit/disable"));
        return;
      default:
        throw new ProtocolError("NZBVortex: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }

  /** @returns every entry of the queue */
  private async list(): Promise<NvEntry[]> {
    const answer = await this.client.get("nzb");
    const entries = recordsIn(answer.nzbs, "NZBVortex's queue").map(entryOf);
    this.entries = new Map(entries.map(e => [e.id, e]));
    return entries;
  }
}

/**
 * @param key a download's key from the adapter's tree
 * @returns it, when it is an NZB id — the key goes into the call's path
 */
function idOf(key: string): string {
  if (!/^\d+$/.test(key)) {
    throw new ProtocolError(`NZBVortex: no NZB ${key}`);
  }
  return key;
}
