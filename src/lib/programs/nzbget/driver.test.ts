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
 * NZBGet with a queue of the test's own and an empty history; an edit answers false when it finds nothing.
 *
 * @param groups what `listgroups` lists
 * @returns the running server and the edits it got, as `<action> <id>`
 */
async function nzbQueue(
  groups: Record<string, unknown>[],
): Promise<{ s: Awaited<ReturnType<typeof startFixtureServer>>; edits: string[] }> {
  const edits: string[] = [];
  const s = await startFixtureServer(call => {
    const { method, params } = JSON.parse(call.body) as { method: string; params: unknown[] };
    if (method === "editqueue") {
      edits.push(`${String(params[0])} ${String(params[2])}`);
      return { body: { version: "1.1", id: 1, result: params[0] !== "HistoryDelete" } };
    }
    const result = { version: "26.3", status: {}, listgroups: groups, history: [] }[method];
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
        expect([d.removable(key, false), d.removable(key, true)]).toEqual([false, true]);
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

  it("removes no job while NZBGet post-processes it — NZBGet would list it on", async () => {
    const stages = statusTable.filter(([raw, status]) => raw.startsWith("q:") && status === "postprocessing");
    const { s, edits } = await nzbQueue(
      stages.map(([raw], i) => ({ NZBID: i + 1, Kind: "NZB", Status: raw.slice("q:".length) })),
    );
    try {
      const d = new NzbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      expect(stages.length).toBeGreaterThan(0);
      for (const [i, [raw]] of stages.entries()) {
        for (const deleteFiles of [false, true]) {
          expect(d.removable(String(i + 1), deleteFiles), raw).toBe(false);
          await expect(d.command({ kind: "remove", key: String(i + 1), deleteFiles }), raw).rejects.toThrow(
            new RefusedError("NZBGet removes no download while it post-processes it"),
          );
        }
      }
      expect(edits).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("removes a link NZBGet still fetches out of the history too, and refuses to keep files it may load by then", async () => {
    const { s, edits } = await nzbQueue([
      { NZBID: 1, Kind: "URL", Status: "QUEUED" },
      { NZBID: 2, Kind: "URL", Status: "FETCHING" },
    ]);
    try {
      const d = new NzbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      // the link becomes a loading job under the same id (QueueCoordinator.cpp AddNzbFileToQueue)
      expect([d.removable("1", false), d.removable("2", false)]).toEqual([false, false]);
      await expect(d.command({ kind: "remove", key: "1" })).rejects.toThrow(RefusedError);
      await d.command({ kind: "remove", key: "1", deleteFiles: true });
      await d.command({ kind: "remove", key: "2", deleteFiles: true });
      // a waiting link goes into the history whatever the action (UrlCoordinator.cpp DeleteQueueEntry)
      expect(edits).toEqual(["GroupFinalDelete 1", "HistoryDelete 1", "GroupFinalDelete 2", "HistoryDelete 2"]);
    } finally {
      await s.close();
    }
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
