import { idIn, recordIn, recordsIn } from "../../core/answer";
import { EmulatedPause, memoryPauseStore } from "../../core/emulated-pause";
import { ProtocolError } from "../../core/errors";
import type { Capability, Command, DriverDeps, ProgramConfig, ProgramDriver, ProgramSnapshot } from "../../core/model";
import { asText } from "../../core/units";
import { ProgramVersion } from "../../core/version";
import { errText } from "../../err-text";
import { TblClient } from "./client";
import { toSnapshot } from "./map";

/** Stopped already: the global pause leaves these. */
const STOPPED = new Set(["STOPPED", "STOPPED_ON_ERROR"]);

/**
 * Statuses that hide whether the download is stopped: its libtorrent handle is not there yet (anonymous circuits or the
 * DHT, downloads_endpoint.py `_get_extended_status`), its files are checked — a stopped one stands again after the check
 * (download.py `force_recheck`) — or moved (download_state.py `get_status`).
 */
const HIDES_STOP = new Set([
  "LOADING",
  "CIRCUITS",
  "EXIT_NODES",
  "ALLOCATING_DISKSPACE",
  "WAITING_FOR_HASHCHECK",
  "HASHCHECKING",
  "MOVING",
]);

/** The two rates the limit commands change (bytes per second, 0 = unlimited). */
type RateKey = "max_download_rate" | "max_upload_rate";

/**
 * Tribler over its REST API. It has no pause for everything — the adapter makes it (plan § 5.3), like Transmission's.
 * A stop that reaches a download before its libtorrent handle exists only marks it `user_stopped`, and Tribler may start
 * it once the handle comes: the same add and stop held in one run (recording `early-stop`) and not in another (8.4.2
 * `lost-early-stop`). From 8.2 on the list names that mark: a download that runs with it was not started by anyone, its
 * stop was lost and goes out once more.
 */
export class TblDriver implements ProgramDriver {
  public readonly type = "tribler";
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
    "itemError",
  ]);
  public readonly extras = [];
  private readonly client: TblClient;
  private readonly pause: EmulatedPause;
  private readonly version = new ProgramVersion();
  private running: string[] = [];
  /** Downloads the user paused over the adapter, until they are started again or gone. */
  private readonly halted = new Set<string>();

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(
    cfg: ProgramConfig,
    private readonly deps: DriverDeps,
  ) {
    this.client = new TblClient(cfg, deps);
    this.pause = new EmulatedPause(deps.pauseStore ?? memoryPauseStore());
  }

  /** @returns one complete query */
  public poll(): Promise<ProgramSnapshot> {
    return this.version.poll(
      async () =>
        asText(
          recordIn(await this.client.send("GET", "/api/versioning/versions/current"), "Tribler's version").version,
        ),
      version => this.query(version),
    );
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    switch (cmd.kind) {
      case "pause":
        await this.pause.pauseOne(cmd.key, k => this.stop(k));
        this.halted.add(cmd.key);
        return;
      case "resume":
        await this.pause.resumeOne(cmd.key, k => this.client.send("PATCH", `/api/downloads/${k}`, { state: "resume" }));
        return;
      case "remove":
        // remove_data decides whether the files go too (downloads_endpoint.py delete_download)
        await this.client.send("DELETE", `/api/downloads/${cmd.key}`, { remove_data: cmd.deleteFiles === true });
        return;
      case "add": {
        // the uri alone: hops and safe seeding are the installation's download defaults, as in Tribler's own dialog
        const added = recordIn(
          await this.client.send("PUT", "/api/downloads", { uri: cmd.url }),
          "Tribler's add",
        ).infohash;
        // asked after the answer, so a pause set meanwhile counts
        if (typeof added === "string" && (await this.pause.isPaused())) {
          await this.stop(added);
          await this.pause.hold(added);
        }
        return;
      }
      case "pauseAll":
        // one download per call: one Tribler no longer knows (404, ended or gone meanwhile) is skipped
        await this.pause.pauseEach(
          this.running,
          k => this.stop(k),
          (k, err) => this.deps.log.debug(`tribler: ${k} not paused — ${errText(err)}`),
        );
        return;
      case "resumeAll":
        await this.pause.resumeEach(
          k => this.client.send("PATCH", `/api/downloads/${k}`, { state: "resume" }),
          (k, err) => this.deps.log.debug(`tribler: ${k} not resumed — ${errText(err)}`),
        );
        return;
      case "setSpeedLimit":
        await this.setRate("max_download_rate", cmd.bps);
        return;
      case "setUploadLimit":
        await this.setRate("max_upload_rate", cmd.bps);
        return;
      default:
        throw new ProtocolError("Tribler: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }

  /**
   * @param version the program version
   * @returns the snapshot of the download list and the settings
   */
  private async query(version: string): Promise<ProgramSnapshot> {
    const what = "Tribler's download list";
    const downloads = recordsIn(recordIn(await this.client.send("GET", "/api/downloads"), what).downloads, what);
    const settings = recordIn(
      recordIn(await this.client.send("GET", "/api/settings"), "Tribler's settings").settings,
      "Tribler's settings",
    );
    const hashes = downloads.map(d => idIn(d, "infohash", what, "text"));
    // the mark is missing before 8.2: there a status that hides a stop leaves the download alone until it runs
    const marks = new Map(hashes.map((h, i) => [h, downloads[i].user_stopped]));
    const running = hashes.filter((h, i) => {
      const status = asText(downloads[i].status);
      return !STOPPED.has(status) && !(HIDES_STOP.has(status) && marks.get(h) !== false);
    });
    // what the global pause stops: every download that runs or waits to, not one whose stop was lost
    this.running = running.filter(h => marks.get(h) !== true);
    await this.stopAgain(
      running.filter(h => marks.get(h) === true),
      marks,
    );
    const debug = (m: string): void => this.deps.log.debug(m);
    const paused = await this.pause.observe(
      new Set(this.running),
      new Set(hashes),
      k => this.stop(k),
      (k, err) => debug(`tribler: ${k} not paused — ${errText(err)}`),
    );
    return this.pause.shown(toSnapshot(version, downloads, settings, paused, debug));
  }

  /**
   * Stops the downloads whose stop was lost once more — that stop holds (8.4.2 `lost-running`): every one while the
   * adapter holds the program paused, else only one the user paused over the adapter.
   *
   * @param lost downloads that run although Tribler marks them as stopped
   * @param marks the mark `user_stopped` of every download of this poll
   */
  private async stopAgain(lost: readonly string[], marks: ReadonlyMap<string, unknown>): Promise<void> {
    for (const h of [...this.halted]) {
      if (marks.get(h) !== true) {
        this.halted.delete(h);
      }
    }
    const paused = await this.pause.isPaused();
    for (const h of lost) {
      if (!paused && !this.halted.has(h)) {
        continue;
      }
      try {
        await this.stop(h);
      } catch (err) {
        this.deps.log.debug(`Tribler: stopping ${h} again failed: ${errText(err)}`);
      }
    }
  }

  /** @param key the download to stop */
  private async stop(key: string): Promise<void> {
    await this.client.send("PATCH", `/api/downloads/${key}`, { state: "stop" });
  }

  /**
   * Writes the whole libtorrent section back with the one rate changed: 8.0.7 replaces the section with the body's
   * (settings_endpoint.py `_recursive_merge_settings`, 8.0.7 `partial` — the section down to the one key sent, the
   * download defaults and the port among the lost), 8.4 merges value by value. Bytes per second, 0 = unlimited
   * (download_manager.py hands them to libtorrent unchanged; Tribler's settings page writes KiB/s × 1024,
   * ui/…/Settings/Bandwidth.tsx).
   *
   * @param key the rate
   * @param bps bytes per second, 0 = unlimited
   */
  private async setRate(key: RateKey, bps: number): Promise<void> {
    const settings = recordIn(
      recordIn(await this.client.send("GET", "/api/settings"), "Tribler's settings").settings,
      "Tribler's settings",
    );
    const lt = recordIn(settings.libtorrent, "Tribler's libtorrent settings");
    await this.client.send("POST", "/api/settings", { libtorrent: { ...lt, [key]: Math.max(0, Math.round(bps)) } });
  }
}
