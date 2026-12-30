import { errText } from "../../err-text";
import { EmulatedPause, memoryPauseStore } from "../../core/emulated-pause";
import { ProtocolError } from "../../core/errors";
import type {
  Capability,
  Command,
  ExtraDefinition,
  ProgramDriver,
  ProgramSnapshot,
  DriverDeps,
  ProgramConfig,
} from "../../core/model";
import { QbClient } from "./client";
import { hasSessionPause, MaindataState, parseQbVersion, qbRunning, sessionPaused, toSnapshot } from "./map";

/** Extras of a torrent: recheck (button) and force start (switch, mirrored from `force_start`). */
const EXTRAS: readonly ExtraDefinition[] = [
  {
    id: "recheck",
    level: "item",
    type: "boolean",
    role: "button",
    write: true,
    read: false,
    nameKey: "recheck",
    descKey: "descRecheck",
  },
  {
    id: "forceStart",
    level: "item",
    type: "boolean",
    role: "switch",
    write: true,
    read: true,
    nameKey: "forceStart",
    descKey: "descForceStart",
  },
];

/** qBittorrent 4.6 – 5.3 over WebAPI v2. */
export class QbDriver implements ProgramDriver {
  public readonly type = "qbittorrent";
  public readonly capabilities: ReadonlySet<Capability> = new Set<Capability>([
    "globalPause",
    "itemPause",
    "itemRemove",
    "add",
    "speedLimit",
    "upload",
    "uploadLimit",
    "altSpeed",
    "freeSpace",
    "itemSpeed",
    "itemEta",
    "itemAdded",
    "itemFinished",
    "category",
  ]);
  public readonly extras = EXTRAS;
  private readonly client: QbClient;
  private readonly maindata = new MaindataState();
  private readonly pause: EmulatedPause;
  private version = "";
  /** A query failed — the program may have restarted for an update, so the next query reads its version again. */
  private versionStale = false;

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(
    cfg: ProgramConfig,
    private readonly deps: DriverDeps,
  ) {
    this.client = new QbClient(cfg, deps);
    this.pause = new EmulatedPause(deps.pauseStore ?? memoryPauseStore());
  }

  /** @returns one complete query */
  public async poll(): Promise<ProgramSnapshot> {
    try {
      return await this.query();
    } catch (err: unknown) {
      this.versionStale = true;
      throw err;
    }
  }

  /** @returns one complete query */
  private async query(): Promise<ProgramSnapshot> {
    if (this.client.needsLogin || !this.version || this.versionStale) {
      this.version = (await this.client.get("app/version")).text.trim();
      this.versionStale = false;
      this.maindata.reset();
    }
    if (hasSessionPause(this.version) && (await this.pause.isPaused())) {
      // updated to 5.3 while the adapter held it: its own pause takes over, and what the adapter stopped waits in it (K4)
      await this.client.post("transfer/pauseSession");
      await this.pause.resume(async keys => {
        await this.client.post(this.verbs.start, { hashes: keys.join("|") });
      });
    }
    this.maindata.apply((await this.client.get(`sync/maindata?rid=${this.maindata.rid}`)).json());
    const listed = new Set(Object.keys(this.maindata.torrents));
    const debug = (m: string): void => this.deps.log.debug(m);
    if (hasSessionPause(this.version)) {
      return toSnapshot(this.version, this.maindata, sessionPaused(this.version, this.maindata) === true, debug);
    }
    const paused = await this.pause.observe(
      qbRunning(this.maindata),
      listed,
      k => this.client.post(this.verbs.stop, { hashes: k }),
      (k, err) => debug(`qbittorrent: ${k} not paused — ${errText(err)}`),
    );
    return this.pause.shown(toSnapshot(this.version, this.maindata, paused, debug));
  }

  /** @returns qBittorrent's words for pausing and resuming a torrent — 5.0 renamed both */
  private get verbs(): { stop: string; start: string } {
    return parseQbVersion(this.version)[0] >= 5
      ? { stop: "torrents/stop", start: "torrents/start" }
      : { stop: "torrents/pause", start: "torrents/resume" };
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    const { stop, start } = this.verbs;
    switch (cmd.kind) {
      case "pause":
        await (hasSessionPause(this.version)
          ? this.client.post(stop, { hashes: cmd.key })
          : this.pause.pauseOne(cmd.key, k => this.client.post(stop, { hashes: k })));
        return;
      case "resume":
        await (hasSessionPause(this.version)
          ? this.client.post(start, { hashes: cmd.key })
          : this.pause.resumeOne(cmd.key, k => this.client.post(start, { hashes: k })));
        return;
      case "remove":
        // deleteFiles deletes what qBittorrent loaded for the torrent, finished or not (WebUI API `torrents/delete`)
        await this.client.post("torrents/delete", { hashes: cmd.key, deleteFiles: cmd.deleteFiles ? "true" : "false" });
        return;
      case "add": {
        const held = (await this.pause.isPaused()) && !hasSessionPause(this.version);
        const stopped = held ? { [parseQbVersion(this.version)[0] >= 5 ? "stopped" : "paused"]: "true" } : {};
        await this.client.post("torrents/add", { urls: cmd.url, ...stopped }, true);
        if (held) {
          // qBittorrent loads a link after it answers — the poll that lists the new torrent hands it to the pause
          await this.pause.holdNext();
        }
        return;
      }
      case "pauseAll":
        if (hasSessionPause(this.version)) {
          await this.client.post("transfer/pauseSession");
          return;
        }
        await this.pause.pause([...qbRunning(this.maindata)], async keys => {
          await this.client.post(stop, { hashes: keys.join("|") });
          return keys;
        });
        return;
      case "resumeAll":
        if (hasSessionPause(this.version)) {
          await this.client.post("transfer/resumeSession");
          return;
        }
        await this.pause.resume(async keys => {
          await this.client.post(start, { hashes: keys.join("|") });
        });
        return;
      case "setSpeedLimit":
        await this.client.post("transfer/setDownloadLimit", { limit: String(cmd.bps) });
        return;
      case "setUploadLimit":
        await this.client.post("transfer/setUploadLimit", { limit: String(cmd.bps) });
        return;
      case "setAltSpeed":
        await this.client.post("transfer/setSpeedLimitsMode", { mode: cmd.on ? "1" : "0" });
        return;
      case "extra":
        if (cmd.name === "recheck" && cmd.key) {
          await this.client.post("torrents/recheck", { hashes: cmd.key });
          return;
        }
        if (cmd.name === "forceStart" && cmd.key) {
          await this.client.post("torrents/setForceStart", {
            hashes: cmd.key,
            value: cmd.value === true ? "true" : "false",
          });
          return;
        }
        throw new ProtocolError(`qbittorrent: unknown extra ${cmd.name}`);
      default:
        throw new ProtocolError("qbittorrent: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }
}
