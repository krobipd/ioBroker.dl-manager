import { runDriverContract, type ContractServer } from "../../../../test/helpers/contract";
import { startFixtureServer } from "../../../../test/helpers/fixture-server";
import { firstUrl } from "../../../../test/helpers/first-url";
import { loadFixture } from "../../../../test/helpers/fixtures";
import { AuthError, ProtocolError, RefusedError } from "../../core/errors";
import type { ProgramConfig } from "../../core/model";
import { SabDriver } from "./driver";
import { mapSabStatus, statusTable } from "./map";

const timers = {
  setTimeout: (cb: () => void, ms: number): ioBroker.Timeout =>
    globalThis.setTimeout(cb, ms) as unknown as ioBroker.Timeout,
  clearTimeout: (t: ioBroker.Timeout | undefined): void =>
    globalThis.clearTimeout(t as unknown as ReturnType<typeof setTimeout>),
};
const log = { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined };
const cfg = (base: string, apiKey = "good"): ProgramConfig => {
  const u = new URL(base);
  return {
    type: "sabnzbd",
    deviceId: "",
    name: "",
    host: u.hostname,
    port: Number(u.port),
    https: false,
    path: "",
    username: "",
    password: "",
    apiKey,
    device: "",
  };
};

/**
 * SABnzbd from the recordings: 403 with the wrong key; `history: false` when last_history_update is current.
 *
 * @param version recorded version
 */
async function sabServer(version = "5.1.3"): Promise<ContractServer> {
  const f = (state: string, name: string): { status: number; body: unknown } => {
    const r = loadFixture("sabnzbd", version, state, name);
    return { status: r.status, body: r.body };
  };
  const s = await startFixtureServer(call => {
    const q = new URLSearchParams(call.query);
    if (q.get("apikey") !== "good") {
      return f("auth", "key-wrong");
    }
    if (q.get("mode") === "queue" && !q.get("name")) {
      return f("running", "queue");
    }
    if (q.get("mode") === "history" && !q.get("name")) {
      const h = f("running", "history");
      const current = String((h.body as { history: { last_history_update: unknown } }).history.last_history_update);
      return q.get("last_history_update") === current ? { body: { history: false } } : h;
    }
    return { body: { status: true } };
  });
  return s;
}

runDriverContract({
  type: "sabnzbd",
  server: () => sabServer(),
  makeDriver: (base, creds) => new SabDriver(cfg(base, creds.good ? "good" : "bad"), { ...timers, log }),
  mapStatus: mapSabStatus,
  statusTable,
  unknownStatus: "q:SomethingNew",
  commandCalls: {
    pauseAll: { method: "GET", path: "/api", bodyContains: "mode=pause" },
    resumeAll: { method: "GET", path: "/api", bodyContains: "mode=resume" },
    pause: { method: "GET", path: "/api", bodyContains: "mode=queue&name=pause" },
    resume: { method: "GET", path: "/api", bodyContains: "mode=queue&name=resume" },
    remove: { method: "GET", path: "/api", bodyContains: "name=delete" },
    add: { method: "GET", path: "/api", bodyContains: "mode=addurl" },
    setSpeedLimit: { method: "GET", path: "/api", bodyContains: "value=1953K" },
  },
  removeWithFiles: { method: "GET", path: "/api", bodyContains: ["mode=queue", "name=delete", "del_files=1"] },
  isLoginCall: call => call.query.includes("apikey=bad"),
});

describe("SABnzbd driver", () => {
  it("tests the key quietly with mode=auth — a wrong key leaves no warning in SABnzbd", async () => {
    const s = await startFixtureServer(call => {
      const q = new URLSearchParams(call.query);
      if (q.get("mode") === "auth") {
        return { body: { auth: q.get("key") === "good" ? "apikey" : "badkey" } };
      }
      return { body: { version: "5.1.3" } };
    });
    try {
      expect(await new SabDriver(cfg(s.baseUrl), { ...timers, log }).test()).toBe("5.1.3");
      await expect(new SabDriver(cfg(s.baseUrl, "bad"), { ...timers, log }).test()).rejects.toThrow(/API key/);
      expect(s.calls.every(c => !c.query.includes("apikey=bad"))).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("keeps the last history when SABnzbd reports no change", async () => {
    const s = await sabServer();
    try {
      const d = new SabDriver(cfg(s.baseUrl), { ...timers, log });
      const first = await d.poll();
      const second = await d.poll();
      expect(second.items.map(i => i.key)).toEqual(first.items.map(i => i.key));
      const histories = s.calls.filter(c => c.query.includes("mode=history"));
      expect(histories[1].query).toMatch(/last_history_update=[1-9]/);
      expect(histories[0].query).toContain("limit=1000");
    } finally {
      await s.close();
    }
  });

  it("removes a history entry through the history, a queue job through the queue, and refuses to pause history", async () => {
    const s = await sabServer();
    try {
      const d = new SabDriver(cfg(s.baseUrl), { ...timers, log });
      const snap = await d.poll();
      const done = snap.items.find(i => i.status === "completed");
      const queued = snap.items.find(i => i.status === "paused");
      await d.command({ kind: "remove", key: String(done?.key) });
      expect(s.calls.at(-1)?.query).toContain("mode=history&name=delete");
      await d.command({ kind: "remove", key: String(queued?.key) });
      expect(s.calls.at(-1)?.query).toContain("mode=queue&name=delete");
      await expect(d.command({ kind: "pause", key: String(done?.key) })).rejects.toThrow(/queue/);
      await d.command({ kind: "extra", name: "retry", key: String(done?.key) });
      expect(s.calls.at(-1)?.query).toContain("mode=retry");
      await d.command({ kind: "setSpeedLimit", bps: 0 });
      expect(s.calls.at(-1)?.query).toContain("name=speedlimit&value=0");
    } finally {
      await s.close();
    }
  });
});

describe("SABnzbd details", () => {
  it("asks the default port with a slash in front of a bare path", async () => {
    const d = new SabDriver({ ...cfg("http://nas:1"), port: 0, path: "sab" }, { ...timers, log });
    expect((await firstUrl(() => d.poll())).startsWith("http://nas:8080/sab/api?")).toBe(true);
  });

  it("refuses a queue or a history out of shape instead of losing a download (fleet C26b)", async () => {
    const good = { nzo_id: "a", status: "Downloading", filename: "x" };
    for (const [queue, history] of [
      [{ slots: [null, good] }, { slots: [] }],
      [{ slots: [{ status: "Downloading" }] }, { slots: [] }],
      [null, { slots: [] }],
      [{ slots: [good] }, null],
      [{ slots: [good] }, { slots: [{ status: "Completed" }] }],
    ]) {
      const s = await startFixtureServer(call => {
        const mode = new URLSearchParams(call.query).get("mode");
        if (mode === "queue") {
          return { body: { queue } };
        }
        return { body: mode === "history" ? { history } : { status: {} } };
      });
      try {
        await expect(new SabDriver(cfg(s.baseUrl), { ...timers, log }).poll()).rejects.toThrow(ProtocolError);
      } finally {
        await s.close();
      }
    }
  });

  it("names the history itself when it is no object — the reason the user reads points at the right part", async () => {
    const s = await startFixtureServer(call => {
      const mode = new URLSearchParams(call.query).get("mode");
      if (mode === "queue") {
        return { body: { queue: { slots: [] } } };
      }
      return { body: mode === "history" ? { history: "maintenance" } : { status: {} } };
    });
    try {
      await expect(new SabDriver(cfg(s.baseUrl), { ...timers, log }).poll()).rejects.toThrow(
        "SABnzbd's history is no object",
      );
    } finally {
      await s.close();
    }
  });

  it("calls a 4xx and status false protocol errors with SABnzbd's reason", async () => {
    for (const [answer, err] of [
      [{ status: 404, body: {} }, /HTTP 404/],
      [{ body: { status: false, error: "not allowed" } }, /not allowed/],
    ] as const) {
      const s = await startFixtureServer(() => answer);
      try {
        await expect(new SabDriver(cfg(s.baseUrl), { ...timers, log }).poll()).rejects.toThrow(err);
      } finally {
        await s.close();
      }
    }
  });

  it("keeps a proxy's error page out of the error — at most 80 characters of it (review B19)", async () => {
    const page = `<html><head><title>403 Forbidden</title></head><body>${"x".repeat(500)}</body></html>`;
    const s = await startFixtureServer(() => ({ status: 403, body: page }));
    try {
      const got = await new SabDriver(cfg(s.baseUrl), { ...timers, log }).poll().then(
        () => "",
        (e: unknown) => String((e as Error).message),
      );
      expect(got).toMatch(/^sabnzbd: <html><head><title>403 Forbidden/);
      expect(got).toMatch(/check the API key/);
      expect(got.length).toBeLessThan(200);
    } finally {
      await s.close();
    }
  });

  it("names the NZB key when it was entered instead of the API key", async () => {
    const s = await startFixtureServer(() => ({ body: { auth: "nzbkey" } }));
    try {
      await expect(new SabDriver(cfg(s.baseUrl), { ...timers, log }).test()).rejects.toThrow(/NZB key/);
    } finally {
      await s.close();
    }
  });

  it("refuses a mode=auth answer without the key kind instead of calling the key wrong (fleet C26b)", async () => {
    const s = await startFixtureServer(() => ({ body: { auth: null } }));
    try {
      const err = await new SabDriver(cfg(s.baseUrl), { ...timers, log }).test().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProtocolError);
      expect(err).not.toBeInstanceOf(AuthError);
    } finally {
      await s.close();
    }
  });

  it("reads the whole history again after a retry or a remove", async () => {
    const s = await sabServer();
    try {
      const d = new SabDriver(cfg(s.baseUrl), { ...timers, log });
      const lastUpdate = (): string | null =>
        new URLSearchParams(
          s.calls.filter(c => new URLSearchParams(c.query).get("mode") === "history").at(-1)?.query,
        ).get("last_history_update");
      const snap = await d.poll();
      await d.poll();
      expect(lastUpdate()).not.toBe("0");
      await d.command({ kind: "extra", name: "retry", key: snap.items[0].key });
      await d.poll();
      expect(lastUpdate()).toBe("0");
      await d.poll();
      await d.command({ kind: "remove", key: snap.items[0].key });
      await d.poll();
      expect(lastUpdate()).toBe("0");
    } finally {
      await s.close();
    }
  });
});

describe("SABnzbd removal with or without the files (core decisions D-04 and D-13)", () => {
  it("deletes the files of a queued and a failed job, keeps a completed one's, and sends nothing for one it post-processes", async () => {
    const slot = (nzo_id: string, status: string): Record<string, unknown> => ({
      nzo_id,
      status,
      name: nzo_id,
      bytes: 0,
    });
    const s = await startFixtureServer(call => {
      const q = new URLSearchParams(call.query);
      if (q.get("mode") === "queue" && !q.get("name")) {
        return { body: { queue: { paused: false, slots: [{ nzo_id: "q", status: "Downloading", filename: "q" }] } } };
      }
      if (q.get("mode") === "history" && !q.get("name")) {
        const slots = [
          slot("done", "Completed"),
          slot("bad", "Failed"),
          slot("wait", "Queued"),
          slot("pp", "Extracting"),
        ];
        return { body: { history: { last_history_update: 1, slots } } };
      }
      return { body: { status: true } };
    });
    try {
      const d = new SabDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      const deletes = (): string[] =>
        s.calls
          .map(c => new URLSearchParams(c.query))
          .filter(q => q.get("name") === "delete")
          .map(q => `${q.get("mode")} ${q.get("value")} ${q.get("del_files") ?? "-"}`);
      // SABnzbd deletes no completed job's files (api.py `_api_history_delete`, database.py `get_incomplete_path`)
      await expect(d.command({ kind: "remove", key: "done", deleteFiles: true })).rejects.toThrow(
        new RefusedError("SABnzbd does not delete the files of a finished download"),
      );
      // a job it post-processes it does not remove at all (postproc.py `delete`)
      const keeps = "SABnzbd does not delete the files of a finished download";
      expect([d.removable("pp", false), d.removable("pp", true)]).toEqual(["waits", { never: keeps }]);
      await expect(d.command({ kind: "remove", key: "pp" })).rejects.toThrow(
        new RefusedError("the program has not finished processing the download"),
      );
      await expect(d.command({ kind: "remove", key: "pp", deleteFiles: true })).rejects.toThrow(
        new RefusedError(keeps),
      );
      await expect(d.command({ kind: "remove", key: "gone" })).rejects.toThrow(
        new RefusedError("SABnzbd's last answer does not list this download"),
      );
      expect(deletes()).toEqual([]);
      for (const key of ["q", "bad", "wait"]) {
        await d.command({ kind: "remove", key, deleteFiles: true });
      }
      for (const key of ["q", "done", "bad", "wait"]) {
        await d.command({ kind: "remove", key });
      }
      expect(deletes()).toEqual([
        "queue q 1",
        "history bad 1",
        "history wait 1",
        "queue q -",
        "history done -",
        "history bad -",
        "history wait -",
      ]);
    } finally {
      await s.close();
    }
  });

  it.each(["Completed", "Failed"])("removes a post-processed job out of the history once it is %s", async end => {
    let status = "Extracting";
    let last = 1;
    const s = await startFixtureServer(call => {
      const q = new URLSearchParams(call.query);
      if (q.get("name")) {
        return { body: { status: true } };
      }
      return q.get("mode") === "queue"
        ? { body: { queue: { paused: false, slots: [] } } }
        : {
            body: {
              history: {
                last_history_update: last,
                slots: [{ nzo_id: "SABnzbd_nzo_1", status, name: "job", bytes: 0 }],
              },
            },
          };
    });
    try {
      const d = new SabDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      expect(d.removable("SABnzbd_nzo_1", false)).toBe("waits");
      // the finished job keeps its nzo_id (database.py add_history_db)
      status = end;
      last = 2;
      await d.poll();
      expect(d.removable("SABnzbd_nzo_1", false)).toBe("now");
      await d.command({ kind: "remove", key: "SABnzbd_nzo_1" });
      const deletes = s.calls.map(c => new URLSearchParams(c.query)).filter(q => q.get("name") === "delete");
      expect(deletes.map(q => `${q.get("mode")} ${q.get("value")} ${q.get("del_files") ?? "-"}`)).toEqual([
        "history SABnzbd_nzo_1 -",
      ]);
    } finally {
      await s.close();
    }
  });
});

describe("SABnzbd pause of the user and its own for post-processing, from the program", () => {
  it("remembers which one holds the queue while the last job is post-processed, and what the adapter sent", async () => {
    let slots: unknown[] = [{ nzo_id: "q", status: "Downloading", priority: "Normal" }];
    const s = await startFixtureServer(call => {
      const mode = new URLSearchParams(call.query).get("mode");
      if (mode === "queue") {
        return { body: { queue: { paused: true, slots } } };
      }
      if (mode === "history") {
        return { body: { history: { slots: [{ nzo_id: "h", status: "Extracting", loaded: true }] } } };
      }
      return { body: { status: true } };
    });
    try {
      const d = new SabDriver(cfg(s.baseUrl), { ...timers, log });
      const paused = async (): Promise<boolean> => (await d.poll()).status.paused;
      expect(await paused()).toBe(false);
      slots = [];
      expect(await paused()).toBe(false);
      await d.command({ kind: "pauseAll" });
      expect(await paused()).toBe(true);
      await d.command({ kind: "resumeAll" });
      expect(await paused()).toBe(false);
      // the schedule's pp_pause_event is no sign and is not asked for
      expect(s.calls.filter(c => c.query.includes("mode=status"))).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
