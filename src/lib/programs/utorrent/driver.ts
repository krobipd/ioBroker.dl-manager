import { errText } from "../../err-text";
import { listIn, recordIn } from "../../core/answer";
import { EmulatedPause, memoryPauseStore } from "../../core/emulated-pause";
import { ProtocolError } from "../../core/errors";
import type { Capability, Command, DriverDeps, ProgramConfig, ProgramDriver, ProgramSnapshot } from "../../core/model";
import { num, toKiB } from "../../core/units";
import { ProgramVersion } from "../../core/version";
import { UtClient } from "./client";
import { isRunning, PAUSED, runs, toSnapshot, torrentOf } from "./map";

/**
 * @param keys info hashes
 * @returns the hash list of one action (`hash=A&hash=B`, as µTorrent's Web UI sends several — webui.js `perform`)
 */
const hashes = (keys: readonly string[]): string => keys.map(k => `hash=${encodeURIComponent(k)}`).join("&");

/**
 * µTorrent over its Web UI API. It has no pause for everything — the adapter makes it from µTorrent's own pause over a
 * hash list, the torrents the Web UI's "pause all" pauses (webui.js `perform("pauseall")`); unpause gives each back as
 * it was, a forced one forced (run 43684983680 — a stop and start made the forced magnet a queued one, run 43684732968).
 */
export class UtDriver implements ProgramDriver {
  public readonly type = "utorrent";
  public readonly capabilities: ReadonlySet<Capability> = new Set<Capability>([
    "globalPause",
    "itemPause",
    "itemRemove",
    "add",
    "speedLimit",
    "upload",
    "uploadLimit",
    "itemSpeed",
    "itemEta",
    "itemAdded",
    "itemFinished",
    "category",
    "itemError",
  ]);
  public readonly extras = [];
  private readonly client: UtClient;
  private readonly pause: EmulatedPause;
  private readonly debug: (msg: string) => void;
  private readonly version = new ProgramVersion();
  /**
   * This build does not know `getversion` — the build number of every answer is its version. It stays across a failed
   * poll (not again: reset it there — such a build would be asked for `getversion` on every poll, test of 0e066d2).
   */
  private noGetVersion = false;
  /** The status bits of the last poll, by hash. */
  private statuses = new Map<string, number>();

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(cfg: ProgramConfig, deps: DriverDeps) {
    this.client = new UtClient(cfg, deps);
    this.pause = new EmulatedPause(deps.pauseStore ?? memoryPauseStore());
    this.debug = (m: string): void => deps.log.debug(m);
  }

  /** @returns one complete query */
  public poll(): Promise<ProgramSnapshot> {
    return this.version.poll(
      () => this.readVersion(),
      version => this.query(version),
    );
  }

  /**
   * @param version the program's version
   * @returns one complete query
   */
  private async query(version: string): Promise<ProgramSnapshot> {
    const list = await this.client.call("list=1");
    const settings = await this.client.call("action=getsettings");
    const torrents = listIn(list.torrents, "µTorrent's torrent list").map(torrentOf);
    this.statuses = new Map(torrents.map(t => [t.hash, t.status]));
    const paused = await this.pause.observe(
      new Set(torrents.filter(isRunning).map(t => t.hash)),
      new Set(this.statuses.keys()),
      k => this.client.call(`action=pause&${hashes([k])}`),
      (k, err) => this.debug(`utorrent: ${k} not paused — ${errText(err)}`),
    );
    const build = num(list.build);
    const shown = version || (build === null ? "" : String(build));
    return this.pause.shown(toSnapshot(shown, torrents, settings.settings, paused, this.debug));
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    switch (cmd.kind) {
      case "pause":
        await this.pause.pauseOne(cmd.key, k => this.client.call(`action=pause&${hashes([k])}`));
        return;
      case "resume":
        // a paused one wakes with unpause, a stopped one with start (webui.js `getHashes`: unpause only takes bit 32)
        await this.pause.resumeOne(cmd.key, k =>
          this.client.call(`action=${(this.statuses.get(k) ?? 0) & PAUSED ? "unpause" : "start"}&${hashes([k])}`),
        );
        return;
      case "remove":
        // remove takes the torrent out of the list and leaves its files; removedata deletes them (Sonarr UTorrentProxy.cs)
        await this.client.call(`action=${cmd.deleteFiles ? "removedata" : "remove"}&${hashes([cmd.key])}`);
        return;
      case "add":
        // add-url names no hash and the torrent starts at once: while the adapter holds the program paused, the poll
        // that lists it pauses it
        await this.client.call(`action=add-url&s=${encodeURIComponent(cmd.url)}`);
        return;
      case "pauseAll":
        await this.pause.pause(
          [...this.statuses].filter(([, st]) => runs(st)).map(([k]) => k),
          async keys => {
            await this.client.call(`action=pause&${hashes(keys)}`);
            return keys;
          },
        );
        return;
      case "resumeAll":
        await this.pause.resume(async keys => {
          await this.client.call(`action=unpause&${hashes(keys)}`);
          // one the user resumed during the pause may be a stopped one, which unpause does not wake
          const off = keys.filter(k => {
            const status = this.statuses.get(k);
            return status !== undefined && !runs(status) && !(status & PAUSED);
          });
          if (off.length) {
            await this.client.call(`action=start&${hashes(off)}`);
          }
        });
        return;
      case "setSpeedLimit":
        await this.client.call(`action=setsetting&s=max_dl_rate&v=${cmd.bps > 0 ? toKiB(cmd.bps) : 0}`);
        return;
      case "setUploadLimit":
        await this.client.call(`action=setsetting&s=max_ul_rate&v=${cmd.bps > 0 ? toKiB(cmd.bps) : 0}`);
        return;
      default:
        throw new ProtocolError("µTorrent: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }

  /**
   * @returns `<major>.<minor>.<tiny>.<build>` from `getversion` (recording `probe/getversion`: 3.3.0.30470), "" for a
   *   build without it — then the build number of the answers stands for the version; an answer that lost a part is
   *   refused, so the version of the last poll stays
   */
  private async readVersion(): Promise<string> {
    if (this.noGetVersion) {
      return "";
    }
    const answer = await this.client.tryCall("action=getversion");
    if (!answer) {
      this.noGetVersion = true;
      return "";
    }
    const v = recordIn(answer.version, "µTorrent's version");
    const parts = [v.major_version, v.minor_version, v.tiny_version, answer.build];
    if (!parts.every(p => typeof p === "number" && Number.isInteger(p) && p >= 0)) {
      throw new ProtocolError("µTorrent's version is incomplete — answer refused");
    }
    return parts.join(".");
  }
}
