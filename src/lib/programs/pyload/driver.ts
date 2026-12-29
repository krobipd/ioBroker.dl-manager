import { errText } from "../../err-text";
import { ProtocolError, refuseUnlessNow } from "../../core/errors";
import { ProgramVersion } from "../../core/version";
import type {
  Capability,
  Command,
  ProgramDriver,
  ProgramSnapshot,
  DriverDeps,
  ProgramConfig,
  Removable,
} from "../../core/model";
import { PyClient } from "./client";
import { toSnapshot } from "./map";
import { asText, num, toKiB } from "../../core/units";

/** Polls between two reads of the speed limit — a poll is four calls, pyLoad's limit is in `api-limits.json`. */
const LIMIT_EVERY = 10;

/**
 * @param url the link the user added
 * @returns the package name: the link's file name (last path segment), else its host, else "download"
 */
function packageName(url: string): string {
  try {
    const u = new URL(url);
    const file = u.pathname.split("/").filter(Boolean).pop();
    return file ? decodeURIComponent(file) : u.hostname || "download";
  } catch {
    return "download";
  }
}

/** pyLoad-ng 0.5. A download is a package; no pause per package (only abort), a real server pause. */
export class PyDriver implements ProgramDriver {
  public readonly type = "pyload";
  public readonly capabilities: ReadonlySet<Capability> = new Set<Capability>([
    "globalPause",
    "itemRemove",
    "add",
    "speedLimit",
    "freeSpace",
    "itemSpeed",
    "itemEta",
    "itemError",
  ]);
  public readonly extras = [];
  private readonly client: PyClient;
  private readonly version = new ProgramVersion();
  private limit: { on: boolean; kib: number } | null = null;
  private polls = 0;

  /**
   * @param cfg the settings row
   * @param deps adapter services
   */
  public constructor(
    cfg: ProgramConfig,
    private readonly deps: DriverDeps,
  ) {
    this.client = new PyClient(cfg, deps);
  }

  /** @returns one complete query */
  public poll(): Promise<ProgramSnapshot> {
    return this.version.poll(
      async () => asText(await this.client.get("get_server_version")),
      version => this.query(version),
    );
  }

  /**
   * @param version the program's version
   * @returns one complete query
   */
  private async query(version: string): Promise<ProgramSnapshot> {
    const server = await this.client.get("status_server");
    const queue = await this.client.get("get_queue_data");
    const active = await this.client.get("status_downloads");
    const free = await this.client.get("free_space");
    if (this.polls++ % LIMIT_EVERY === 0) {
      await this.readLimit();
    }
    return toSnapshot(version, server, queue, active, free, this.limit, m => this.deps.log.debug(m));
  }

  /**
   * @param key the download
   * @param deleteFiles the files go too
   * @returns when it can be removed as core decision D-04 asks: at once without its files, which pyLoad keeps
   */
  public removable(key: string, deleteFiles: boolean): Removable {
    return deleteFiles ? { never: "pyLoad deletes no files" } : "now";
  }

  /** @param cmd the command */
  public async command(cmd: Command): Promise<void> {
    switch (cmd.kind) {
      case "remove":
        // only the list entry — pyLoad keeps the files (file_manager.py `remove_package`): a removal that is to delete
        // them is refused
        refuseUnlessNow(this.removable(cmd.key, cmd.deleteFiles === true));
        await this.client.post("delete_packages", { package_ids: [Number(cmd.key)] });
        return;
      case "add": {
        await this.client.post("add_package", { name: packageName(cmd.url), links: [cmd.url], dest: 1 });
        return;
      }
      case "pauseAll":
        await this.client.post("pause_server");
        return;
      case "resumeAll":
        await this.client.post("unpause_server");
        return;
      case "setSpeedLimit":
        if (cmd.bps > 0) {
          await this.client.post("set_config_value", {
            category: "download",
            option: "max_speed",
            value: toKiB(cmd.bps),
          });
        }
        await this.client.post("set_config_value", { category: "download", option: "limit_speed", value: cmd.bps > 0 });
        this.polls = 0;
        return;
      default:
        throw new ProtocolError("pyload: command not supported");
    }
  }

  /** Aborts what is still waiting. */
  public close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }

  private async readLimit(): Promise<void> {
    try {
      const on = await this.client.get("get_config_value", { category: "download", option: "limit_speed" });
      const kib = await this.client.get("get_config_value", { category: "download", option: "max_speed" });
      this.limit = { on: on === true || on === "True", kib: num(kib) ?? 0 };
    } catch (err: unknown) {
      this.deps.log.debug(`pyload: speed limit not read: ${errText(err)}`);
    }
  }
}
