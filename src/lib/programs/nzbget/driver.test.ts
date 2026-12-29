import { runDriverContract, type ContractServer } from "../../../../test/helpers/contract";
import { startFixtureServer } from "../../../../test/helpers/fixture-server";
import { firstUrl } from "../../../../test/helpers/first-url";
import { loadFixture } from "../../../../test/helpers/fixtures";
import { RefusedError } from "../../core/errors";
import { NzbClient } from "./client";
import type { ProgramConfig } from "../../core/model";
import { NzbDriver } from "./driver";
import { mapNzbStatus, statusTable } from "./map";

const timers = {
  setTimeout: (cb: () => void, ms: number): ioBroker.Timeout =>
    globalThis.setTimeout(cb, ms) as unknown as ioBroker.Timeout,
  clearTimeout: (t: ioBroker.Timeout | undefined): void =>
    globalThis.clearTimeout(t as unknown as ReturnType<typeof setTimeout>),
};
const log = { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined };
const cfg = (base: string, password = "good"): ProgramConfig => {
  const u = new URL(base);
  return {
    type: "nzbget",
    deviceId: "",
    name: "",
    host: u.hostname,
    port: Number(u.port),
    https: false,
    path: "",
    username: "admin",
    password,
    apiKey: "",
    device: "",
  };
};

/**
 * NZBGet from the recordings: basic auth (401 without), reads by method.
 *
 * @param version recorded version
 */
async function nzbServer(version = "26.3"): Promise<ContractServer> {
  const good = `Basic ${Buffer.from("admin:good").toString("base64")}`;
  const READS: Record<string, [string, string]> = {
    version: ["auth", "version"],
    status: ["running", "status"],
    listgroups: ["running", "listgroups"],
    history: ["running", "history"],
  };
  return startFixtureServer(call => {
    if (call.headers.authorization !== good) {
      return { status: 401, body: "" };
    }
    const method = (JSON.parse(call.body) as { method: string }).method;
    const read = READS[method];
    return {
      body: read ? loadFixture("nzbget", version, read[0], read[1]).body : { version: "1.1", id: 1, result: true },
    };
  });
}

describe("NZBGet version", () => {
  it("reads the version again after a failed query — an update of the program shows (review B15)", async () => {
    let version = "24.8";
    let down = false;
    const s = await startFixtureServer(call => {
      const method = (JSON.parse(call.body) as { method: string }).method;
      if (method === "version") {
        return { body: { version: "1.1", id: 1, result: version } };
      }
      if (down) {
        return { status: 500, body: "" };
      }
      const name = method === "status" ? "status" : method === "listgroups" ? "listgroups" : "history";
      return { body: loadFixture("nzbget", "26.3", "running", name).body };
    });
    try {
      const d = new NzbDriver(cfg(s.baseUrl, "good"), { ...timers, log });
      expect((await d.poll()).status.version).toBe("24.8");
      version = "26.3";
      down = true;
      await expect(d.poll()).rejects.toThrow();
      down = false;
      expect((await d.poll()).status.version).toBe("26.3");
    } finally {
      await s.close();
    }
  });
});

runDriverContract({
  type: "nzbget",
  server: () => nzbServer(),
  makeDriver: (base, creds) => new NzbDriver(cfg(base, creds.good ? "good" : "bad"), { ...timers, log }),
  mapStatus: mapNzbStatus,
  statusTable,
  unknownStatus: "q:SOMETHING_NEW",
  commandCalls: {
    pauseAll: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"pausedownload"' },
    resumeAll: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"resumedownload"' },
    pause: { method: "POST", path: "/jsonrpc", bodyContains: '"GroupPause","",[4]' },
    resume: { method: "POST", path: "/jsonrpc", bodyContains: '"GroupResume","",[4]' },
    // the first listed download loads: NZBGet would keep it in its history, or delete its files
    remove: "refused",
    add: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"append","params":["","magnet:' },
    setSpeedLimit: { method: "POST", path: "/jsonrpc", bodyContains: '"method":"rate","params":[1953]' },
  },
  removeWithFiles: { method: "POST", path: "/jsonrpc", bodyContains: '"GroupFinalDelete","",[4]' },
  isLoginCall: call => call.headers.authorization !== `Basic ${Buffer.from("admin:good").toString("base64")}`,
});

describe("NZBGet driver", () => {
  it("removes a history entry through the history as NZBGet deletes its files, and retries a failed job", async () => {
    const s = await nzbServer("24.8");
    try {
      const d = new NzbDriver(cfg(s.baseUrl), { ...timers, log });
      const snap = await d.poll();
      expect(snap.status.version).toBe("24.8");
      const failed = snap.items.find(i => i.name === "broken");
      const deletes = (): string[] => s.calls.map(c => c.body).filter(b => b.includes('"HistoryDelete"'));
      // broken (2) was deleted for its health: HistoryDelete deletes its folder; small (1) succeeded: it keeps its files
      await expect(d.command({ kind: "remove", key: "2" })).rejects.toThrow(
        new RefusedError("NZBGet deletes the files of a deleted or failed download"),
      );
      await expect(d.command({ kind: "remove", key: "1", deleteFiles: true })).rejects.toThrow(
        new RefusedError("NZBGet does not delete the files of a finished download"),
      );
      await expect(d.command({ kind: "remove", key: "9" })).rejects.toThrow(
        new RefusedError("NZBGet's last answer does not list this download"),
      );
      expect(deletes()).toEqual([]);
      // missing (3) is a URL entry that loaded nothing: both ways reach the same
      for (const cmd of [
        { key: "2", deleteFiles: true },
        { key: "1", deleteFiles: false },
        { key: "3", deleteFiles: false },
        { key: "3", deleteFiles: true },
      ]) {
        await d.command({ kind: "remove", ...cmd });
      }
      expect(deletes().map(b => /"HistoryDelete","",\[(\d+)\]/.exec(b)?.[1])).toEqual(["2", "1", "3", "3"]);
      await d.command({ kind: "extra", name: "retry", key: String(failed?.key) });
      expect(s.calls.at(-1)?.body).toContain('"HistoryRedownload","",[2]');
      await expect(d.command({ kind: "pause", key: String(failed?.key) })).rejects.toThrow(/queue/);
      await d.command({ kind: "setSpeedLimit", bps: 0 });
      expect(s.calls.at(-1)?.body).toContain('"method":"rate","params":[0]');
    } finally {
      await s.close();
    }
  });
});

/**
 * NZBGet with a queue and a history of the test's own; an edit answers false when it finds nothing.
 *
 * @param groups what `listgroups` lists
 * @param history what `history` lists
 * @returns the running server and the edits it got, as `<action> <id>`
 */
async function nzbQueue(
  groups: Record<string, unknown>[],
  history: Record<string, unknown>[] = [],
): Promise<{ s: Awaited<ReturnType<typeof startFixtureServer>>; edits: string[] }> {
  const edits: string[] = [];
  const s = await startFixtureServer(call => {
    const { method, params } = JSON.parse(call.body) as { method: string; params: unknown[] };
    if (method === "editqueue") {
      edits.push(`${String(params[0])} ${String(params[2])}`);
      return { body: { version: "1.1", id: 1, result: params[0] !== "HistoryDelete" || history.length > 0 } };
    }
    const result = { version: "26.3", status: {}, listgroups: groups, history }[method];
    return { body: { version: "1.1", id: 1, result } };
  });
  return { s, edits };
}

describe("NZBGet removal out of the queue (core decisions D-04, D-13)", () => {
  it("removes a job past the history with its files, and refuses to keep them", async () => {
    const { s, edits } = await nzbQueue(
      ["QUEUED", "PAUSED", "DOWNLOADING"].map((Status, i) => ({ NZBID: i + 1, Kind: "NZB", Status })),
    );
    try {
      const d = new NzbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      for (const key of ["1", "2", "3"]) {
        expect([d.removable(key, false), d.removable(key, true)]).toEqual([
          { never: "NZBGet keeps the files of an unfinished download only in its history" },
          "now",
        ]);
        await expect(d.command({ kind: "remove", key })).rejects.toThrow(
          new RefusedError("NZBGet keeps the files of an unfinished download only in its history"),
        );
        await d.command({ kind: "remove", key, deleteFiles: true });
      }
      expect(edits).toEqual(["GroupFinalDelete 1", "GroupFinalDelete 2", "GroupFinalDelete 3"]);
    } finally {
      await s.close();
    }
  });

  it("sends nothing for a job while NZBGet post-processes it — NZBGet would list it on", async () => {
    const stages = statusTable.filter(([raw, status]) => raw.startsWith("q:") && status === "postprocessing");
    const { s, edits } = await nzbQueue(
      stages.map(([raw], i) => ({ NZBID: i + 1, Kind: "NZB", Status: raw.slice("q:".length) })),
    );
    try {
      const d = new NzbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      expect(stages.length).toBeGreaterThan(0);
      const keeps = "NZBGet does not delete the files of a finished download";
      for (const [i, [raw]] of stages.entries()) {
        const key = String(i + 1);
        expect([d.removable(key, false), d.removable(key, true)], raw).toEqual(["waits", { never: keeps }]);
        await expect(d.command({ kind: "remove", key }), raw).rejects.toThrow(
          new RefusedError("the program has not finished processing the download"),
        );
        await expect(d.command({ kind: "remove", key, deleteFiles: true }), raw).rejects.toThrow(
          new RefusedError(keeps),
        );
      }
      expect(edits).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("removes a post-processed job out of the history once it succeeded, and not when it failed", async () => {
    const groups: Record<string, unknown>[] = [
      { NZBID: 1, Kind: "NZB", Status: "UNPACKING" },
      { NZBID: 2, Kind: "NZB", Status: "REPAIRING" },
    ];
    const history: Record<string, unknown>[] = [];
    const { s, edits } = await nzbQueue(groups, history);
    try {
      const d = new NzbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      expect([d.removable("1", false), d.removable("2", false)]).toEqual(["waits", "waits"]);
      // NZBGet moves a job into the history under its NZBID (HistoryCoordinator.cpp AddToHistory)
      groups.length = 0;
      const done = { Kind: "NZB", DeleteStatus: "NONE", ParStatus: "SUCCESS", UnpackStatus: "SUCCESS" };
      history.push(
        { ...done, NZBID: 1, Status: "SUCCESS/ALL" },
        { ...done, NZBID: 2, Status: "FAILURE/PAR", ParStatus: "FAILURE", UnpackStatus: "NONE" },
      );
      await d.poll();
      const deletes = "NZBGet deletes the files of a deleted or failed download";
      expect([d.removable("1", false), d.removable("2", false)]).toEqual(["now", { never: deletes }]);
      await d.command({ kind: "remove", key: "1" });
      await expect(d.command({ kind: "remove", key: "2" })).rejects.toThrow(new RefusedError(deletes));
      expect(edits).toEqual(["HistoryDelete 1"]);
    } finally {
      await s.close();
    }
  });

  it("removes a link NZBGet still fetches with the switch on out of the history too", async () => {
    const { s, edits } = await nzbQueue([
      { NZBID: 1, Kind: "URL", Status: "QUEUED" },
      { NZBID: 2, Kind: "URL", Status: "FETCHING" },
    ]);
    try {
      const d = new NzbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      await d.command({ kind: "remove", key: "1", deleteFiles: true });
      await d.command({ kind: "remove", key: "2", deleteFiles: true });
      // a waiting link goes into the history whatever the action (UrlCoordinator.cpp DeleteQueueEntry)
      expect(edits).toEqual(["GroupFinalDelete 1", "HistoryDelete 1", "GroupFinalDelete 2", "HistoryDelete 2"]);
    } finally {
      await s.close();
    }
  });
});

/** What NZBGet lists in {@link linkWorld}, and what happens there beside an answer. */
interface LinkWorld {
  groups: unknown;
  history: Record<string, unknown>[];
  /** Runs after NZBGet took an edit action. */
  onEdit?: (action: string) => void;
  /** Runs after the answer to a list, counted from the last edit action on. */
  onList?: (count: number) => void;
}

const LINK = { NZBID: 1, Kind: "URL", Status: "QUEUED" };
// the job a fetched link becomes, under the same id (QueueCoordinator.cpp AddNzbFileToQueue)
const JOB = { NZBID: 1, Kind: "NZB", Status: "DOWNLOADING" };
const DELETED_LINK = { NZBID: 1, Kind: "URL", Status: "DELETED/MANUAL", DeleteStatus: "MANUAL" };

/**
 * A driver that has seen one waiting link, on an NZBGet whose lists the test moves.
 *
 * @param test what happens then: gets the driver, NZBGet's lists, the edits it got and the waits the driver took
 */
async function linkWorld(
  test: (d: NzbDriver, world: LinkWorld, edits: string[], waits: { count: number; stopped: boolean }) => Promise<void>,
): Promise<void> {
  const world: LinkWorld = { groups: [LINK], history: [] };
  const edits: string[] = [];
  const waits = { count: 0, stopped: false };
  let lists = 0;
  const s = await startFixtureServer(call => {
    const { method, params } = JSON.parse(call.body) as { method: string; params: unknown[] };
    const answer = (result: unknown): { body: unknown } => ({ body: { version: "1.1", id: 1, result } });
    if (method === "editqueue") {
      edits.push(String(params[0]));
      lists = 0;
      world.onEdit?.(String(params[0]));
      return answer(true);
    }
    const shown = answer({ version: "26.3", status: {}, listgroups: world.groups, history: world.history }[method]);
    if (method === "listgroups" || method === "history") {
      world.onList?.(++lists);
    }
    return shown;
  });
  // the driver's own wait of a second runs at once; every other timer is a request's deadline
  const setTimeout = (cb: () => void, ms: number): ioBroker.Timeout | undefined => {
    if (ms !== 1_000) {
      return timers.setTimeout(cb, ms);
    }
    waits.count++;
    return waits.stopped ? undefined : timers.setTimeout(cb, 0);
  };
  try {
    const d = new NzbDriver(cfg(s.baseUrl), { ...timers, setTimeout, log });
    await d.poll();
    expect([d.removable("1", false), d.removable("1", true)]).toEqual(["now", "now"]);
    await test(d, world, edits, waits);
  } finally {
    await s.close();
  }
}

describe("NZBGet removal of a link with the switch off (core decision D-04)", () => {
  const remove = (d: NzbDriver): Promise<void> => d.command({ kind: "remove", key: "1" });

  it.each(["QUEUED", "PAUSED", "FETCHING"])("parks a link that is %s and deletes its history entry", async Status => {
    await linkWorld(async (d, world, edits, waits) => {
      world.groups = [{ ...LINK, Status }];
      await d.poll();
      expect(d.removable("1", false)).toBe("now");
      world.onEdit = action => {
        world.groups = [];
        world.history = action === "GroupParkDelete" ? [DELETED_LINK] : [];
      };
      await remove(d);
      expect(edits).toEqual(["GroupParkDelete", "HistoryDelete"]);
      // the first look comes without a wait
      expect(waits.count).toBe(0);
    });
  });

  it("sends nothing once the link has become a job, as for every loading one", async () => {
    await linkWorld(async (d, world, edits) => {
      world.groups = [JOB];
      await expect(remove(d)).rejects.toThrow(
        new RefusedError("NZBGet keeps the files of an unfinished download only in its history"),
      );
      expect(edits).toEqual([]);
    });
  });

  it.each([
    ["loads on in the queue", { groups: [JOB], history: [] }],
    ["was parked with its files", { groups: [], history: [{ ...JOB, Status: "DELETED/MANUAL" }] }],
  ])("fails and deletes nothing when the link became a job just before it was parked: it %s", async (_what, after) => {
    await linkWorld(async (d, world, edits) => {
      world.onEdit = () => Object.assign(world, after);
      await expect(remove(d)).rejects.toThrow("nzbget: the link became a download before it was removed");
      expect(edits).toEqual(["GroupParkDelete"]);
    });
  });

  it("waits for a link that comes into the history only after the second look", async () => {
    await linkWorld(async (d, world, edits, waits) => {
      world.onList = count => {
        if (edits.length === 1 && count === 4) {
          Object.assign(world, { groups: [], history: [DELETED_LINK] });
        }
      };
      await remove(d);
      expect(edits).toEqual(["GroupParkDelete", "HistoryDelete"]);
      expect(waits.count).toBe(2);
    });
  });

  it("misses no link that moves into the history between the two lists", async () => {
    await linkWorld(async (d, world, edits) => {
      world.onList = count => {
        if (edits.length === 1 && count === 1) {
          Object.assign(world, { groups: [], history: [DELETED_LINK] });
        }
      };
      await remove(d);
      expect(edits).toEqual(["GroupParkDelete", "HistoryDelete"]);
    });
  });

  it("is done when neither list has the link any more — NZBGet keeps no history (KeepHistory 0)", async () => {
    await linkWorld(async (d, world, edits) => {
      world.onEdit = () => (world.groups = []);
      await remove(d);
      expect(edits).toEqual(["GroupParkDelete"]);
    });
  });

  it("takes an answer that is no list for no proof that the link is gone", async () => {
    await linkWorld(async (d, world, edits) => {
      world.onEdit = () => (world.groups = null);
      await expect(remove(d)).rejects.toThrow("NZBGet's listgroups");
      expect(edits).toEqual(["GroupParkDelete"]);
    });
  });

  it.each([false, true])("fails when the link stays in the queue — adapter stopping: %s", async stopped => {
    await linkWorld(async (d, _world, edits, waits) => {
      waits.stopped = stopped;
      await expect(remove(d)).rejects.toThrow("nzbget: the link is still in the queue");
      expect(edits).toEqual(["GroupParkDelete"]);
      expect(waits.count).toBe(4);
    });
  });
});

describe("NZBGet connection", () => {
  it("asks the default port with a slash in front of a bare path", async () => {
    const d = new NzbDriver({ ...cfg("http://nas:1"), port: 0, path: "nzb" }, { ...timers, log });
    expect(await firstUrl(() => d.poll())).toBe("http://nas:6789/nzb/jsonrpc");
  });

  it("sends once more when NZBGet closed the kept-alive socket", async () => {
    const closed = new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(closed)
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: "26.3" }), { status: 200 }));
    try {
      expect(await new NzbClient(cfg("http://nas:1"), timers).call("version")).toBe("26.3");
    } finally {
      spy.mockRestore();
    }
  });

  it("sends basic auth only with a user, and names 4xx answers and RPC errors", async () => {
    const s = await startFixtureServer(() => ({ body: { result: "26.3" } }));
    try {
      await new NzbClient({ ...cfg(s.baseUrl), username: "", password: "" }, timers).call("version");
      expect(s.calls[0].headers.authorization).toBeUndefined();
    } finally {
      await s.close();
    }
    for (const [answer, err] of [
      [{ status: 404, body: {} }, /HTTP 404/],
      [{ body: { error: { message: "Invalid procedure" } } }, /failed: Invalid procedure/],
    ] as const) {
      const t = await startFixtureServer(() => answer);
      try {
        await expect(new NzbClient(cfg(t.baseUrl), timers).call("version")).rejects.toThrow(err);
      } finally {
        await t.close();
      }
    }
  });
});
