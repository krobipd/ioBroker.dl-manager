import { runDriverContract, type ContractServer } from "../../../../test/helpers/contract";
import { startFixtureServer, type RecordedCall } from "../../../../test/helpers/fixture-server";
import { loadFixture } from "../../../../test/helpers/fixtures";
import { firstUrl } from "../../../../test/helpers/first-url";
import { memoryPauseStore } from "../../core/emulated-pause";
import { AuthError, ProtocolError, UnreachableError } from "../../core/errors";
import type { ProgramConfig } from "../../core/model";
import { QbDriver } from "./driver";
import { mapQbState, statusTable } from "./map";

const timers = {
  setTimeout: (cb: () => void, ms: number): ioBroker.Timeout =>
    globalThis.setTimeout(cb, ms) as unknown as ioBroker.Timeout,
  clearTimeout: (t: ioBroker.Timeout | undefined): void =>
    globalThis.clearTimeout(t as unknown as ReturnType<typeof setTimeout>),
};
const log = { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined };
const cfg = (base: string, over: Partial<ProgramConfig> = {}): ProgramConfig => {
  const u = new URL(base);
  return {
    type: "qbittorrent",
    deviceId: "",
    name: "",
    host: u.hostname,
    port: Number(u.port),
    https: false,
    path: "",
    username: "admin",
    password: "good",
    apiKey: "",
    device: "",
    ...over,
  };
};

/**
 * qBittorrent from the recordings: login with cookie, 403 without, the recorded maindata, commands answer empty.
 *
 * @param version recorded version
 * @param opts server behaviour
 * @param opts.banned the login answers 403 (address banned)
 */
async function qbServer(
  version = "5.2.3",
  opts: { banned?: boolean } = {},
): Promise<ContractServer & { failNextLogin(): void }> {
  let expire = false;
  let failLogin = false;
  const f = (state: string, name: string): { status: number; body: unknown } => {
    const r = loadFixture("qbittorrent", version, state, name);
    return { status: r.status, body: r.body };
  };
  const s = await startFixtureServer((call: RecordedCall) => {
    if (call.path === "/api/v2/auth/login") {
      if (opts.banned) {
        return { status: 403, body: "Your IP address has been banned after too many failed authentication attempts." };
      }
      if (call.body === "username=admin&password=good" && !failLogin) {
        return {
          status: version.startsWith("5.2") ? 204 : 200,
          body: version.startsWith("5.2") ? "" : "Ok.",
          headers: { "set-cookie": "SID=abc; HttpOnly" },
        };
      }
      failLogin = false;
      return f("auth", "login-wrong");
    }
    const bearer = call.headers.authorization === "Bearer qbt_key";
    if ((call.headers.cookie !== "SID=abc" && !bearer) || expire) {
      expire = false;
      return f("auth", "session-missing");
    }
    if (call.path === "/api/v2/app/version") {
      return f("auth", "app-version");
    }
    if (call.path === "/api/v2/sync/maindata") {
      return f("running", "maindata");
    }
    return { body: "" };
  });
  return {
    ...s,
    expireSession: () => {
      expire = true;
    },
    failNextLogin: () => {
      failLogin = true;
    },
  };
}

/**
 * A qBittorrent 5.3 with a real session pause (WebAPI 2.16.2; its recorded answers: map.test.ts).
 *
 * @param paused `server_state.session_state`
 */
async function qb53(paused: boolean): Promise<Awaited<ReturnType<typeof startFixtureServer>>> {
  return startFixtureServer(call => {
    if (call.path === "/api/v2/auth/login") {
      return { body: "Ok.", headers: { "set-cookie": "SID=abc; HttpOnly" } };
    }
    if (call.path === "/api/v2/app/version") {
      return { body: "v5.3.0" };
    }
    if (call.path === "/api/v2/sync/maindata") {
      return {
        body: {
          rid: 1,
          full_update: true,
          torrents: { h: { name: "x", state: "downloading" } },
          server_state: { session_state: paused },
        },
      };
    }
    return { body: "" };
  });
}

/** What a synthetic qBittorrent lists, by hash; the test changes it between calls. */
type QbTorrents = Record<string, { name: string; state: string; force_start?: boolean }>;

/**
 * @param version the program version (before 5.3: the adapter makes the pause)
 * @param torrents the torrents, read at every request
 * @returns the running server
 */
async function qbSynth(version: string, torrents: QbTorrents): Promise<Awaited<ReturnType<typeof startFixtureServer>>> {
  return startFixtureServer(call => {
    if (call.path === "/api/v2/auth/login") {
      return { status: 204, body: "", headers: { "set-cookie": "SID=abc; HttpOnly" } };
    }
    if (call.path === "/api/v2/app/version") {
      return { body: `v${version}` };
    }
    if (call.path === "/api/v2/sync/maindata") {
      return { body: { rid: 1, full_update: true, torrents, server_state: {} } };
    }
    return { body: "" };
  });
}

/**
 * @param s the server
 * @param s.calls the requests it saw
 * @param verb the last part of the command's path
 * @returns the hashes of every such command
 */
const hashesOf = (s: { calls: RecordedCall[] }, verb: string): (string | null)[] =>
  s.calls.filter(c => c.path === `/api/v2/torrents/${verb}`).map(c => new URLSearchParams(c.body).get("hashes"));

runDriverContract({
  type: "qbittorrent",
  server: () => qbServer(),
  makeDriver: (base, creds) => new QbDriver(cfg(base, { password: creds.good ? "good" : "bad" }), { ...timers, log }),
  mapStatus: mapQbState,
  statusTable,
  unknownStatus: "somethingNew",
  commandCalls: {
    pauseAll: { method: "POST", path: "/api/v2/torrents/stop", bodyContains: "hashes=" },
    resumeAll: { method: "POST", path: "/api/v2/torrents/start", bodyContains: "hashes=" },
    pause: { method: "POST", path: "/api/v2/torrents/stop", bodyContains: "hashes=" },
    resume: { method: "POST", path: "/api/v2/torrents/start", bodyContains: "hashes=" },
    remove: { method: "POST", path: "/api/v2/torrents/delete", bodyContains: "deleteFiles=false" },
    add: { method: "POST", path: "/api/v2/torrents/add", bodyContains: "magnet:" },
    setSpeedLimit: { method: "POST", path: "/api/v2/transfer/setDownloadLimit", bodyContains: "limit=2000000" },
    setUploadLimit: { method: "POST", path: "/api/v2/transfer/setUploadLimit", bodyContains: "limit=2000000" },
    setAltSpeed: { method: "POST", path: "/api/v2/transfer/setSpeedLimitsMode", bodyContains: "mode=1" },
  },
  removeWithFiles: { method: "POST", path: "/api/v2/torrents/delete", bodyContains: "deleteFiles=true" },
  isLoginCall: call => call.path === "/api/v2/auth/login",
});

describe("qBittorrent driver", () => {
  it("reads the version again after a failed query with an API key — an update of the program shows", async () => {
    let version = "v5.0.0";
    let down = false;
    const s = await startFixtureServer(call => {
      if (call.path === "/api/v2/app/version") {
        return { body: version };
      }
      if (call.path === "/api/v2/sync/maindata") {
        return down
          ? { status: 500, body: "" }
          : { body: { rid: 1, full_update: true, torrents: {}, server_state: {} } };
      }
      return { body: "" };
    });
    try {
      const d = new QbDriver(cfg(s.baseUrl, { apiKey: "k", username: "", password: "" }), { ...timers, log });
      expect((await d.poll()).status.version).toContain("5.0.0");
      version = "v5.2.3";
      down = true;
      await expect(d.poll()).rejects.toThrow();
      down = false;
      expect((await d.poll()).status.version).toContain("5.2.3");
    } finally {
      await s.close();
    }
  });

  it("calls a 403 at login a banned address, once", async () => {
    const s = await qbServer("5.2.3", { banned: true });
    try {
      const err: unknown = await new QbDriver(cfg(s.baseUrl), { ...timers, log }).poll().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AuthError);
      expect(String(err)).toMatch(/banned/);
      expect(s.calls.filter(c => c.path === "/api/v2/auth/login")).toHaveLength(1);
    } finally {
      await s.close();
    }
  });

  it("accepts the 4.x login (200 Ok.) and uses pause/resume there", async () => {
    const s = await qbServer("4.6.7");
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      const snap = await d.poll();
      expect(snap.status.version).toBe("4.6.7");
      await d.command({ kind: "pause", key: snap.items[0].key });
      await d.command({ kind: "resume", key: snap.items[0].key });
      expect(s.calls.map(c => c.path)).toContain("/api/v2/torrents/pause");
      expect(s.calls.map(c => c.path)).toContain("/api/v2/torrents/resume");
    } finally {
      await s.close();
    }
  });

  it("rejects 4.x login data with Fails. as a login error", async () => {
    const s = await qbServer("4.6.7");
    try {
      await expect(new QbDriver(cfg(s.baseUrl, { password: "bad" }), { ...timers, log }).poll()).rejects.toThrow(
        AuthError,
      );
    } finally {
      await s.close();
    }
  });

  it("uses the API key as bearer token instead of logging in", async () => {
    const s = await qbServer();
    try {
      await new QbDriver(cfg(s.baseUrl, { apiKey: "qbt_key", username: "", password: "" }), { ...timers, log }).poll();
      expect(s.calls.some(c => c.path === "/api/v2/auth/login")).toBe(false);
    } finally {
      await s.close();
    }
  });

  it("adds a download stopped while the adapter holds the program paused", async () => {
    const s = await qbServer();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      await d.command({ kind: "pauseAll" });
      await d.command({ kind: "add", url: "magnet:?xt=urn:btih:abc" });
      const add = s.calls.find(c => c.path === "/api/v2/torrents/add");
      expect(add?.body).toContain('name="stopped"');
    } finally {
      await s.close();
    }
  });

  it("resumes a torrent added during the pause with the others once a poll lists it (review B6)", async () => {
    const torrents: QbTorrents = { a: { name: "a", state: "downloading" } };
    const s = await qbSynth("5.2.3", torrents);
    const store = memoryPauseStore();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store });
      await d.poll();
      await d.command({ kind: "pauseAll" });
      torrents.a.state = "stoppedDL";
      await d.command({ kind: "add", url: "https://x/y.torrent" });
      await d.poll();
      torrents.n = { name: "n", state: "stoppedDL" };
      await d.poll();
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "n"] });
    } finally {
      await s.close();
    }
  });

  for (const [version, stop, start] of [
    ["4.6.7", "pause", "resume"],
    ["5.2.3", "stop", "start"],
  ]) {
    it(`stops and holds a torrent forced to start during the pause on ${version}, in qBittorrent or by its switch (K4)`, async () => {
      const off = version.startsWith("4") ? "pausedDL" : "stoppedDL";
      const torrents: QbTorrents = {
        a: { name: "a", state: "downloading" },
        f: { name: "f", state: off },
        g: { name: "g", state: off },
      };
      const s = await qbSynth(version, torrents);
      const store = memoryPauseStore();
      try {
        const d = new QbDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store });
        await d.poll();
        await d.command({ kind: "pauseAll" });
        torrents.a.state = off;
        await d.poll();
        // the user forces f in qBittorrent …
        torrents.f = { name: "f", state: "forcedDL", force_start: true };
        let snap = await d.poll();
        expect(hashesOf(s, stop)).toEqual(["a", "f"]);
        expect([snap.status.paused, snap.items.find(i => i.key === "f")?.status]).toEqual([true, "paused"]);
        torrents.f = { name: "f", state: off };
        // … and g with the adapter's switch
        await d.command({ kind: "extra", name: "forceStart", key: "g", value: true });
        torrents.g = { name: "g", state: "forcedDL", force_start: true };
        snap = await d.poll();
        expect(hashesOf(s, stop)).toEqual(["a", "f", "g"]);
        expect(snap.status.paused).toBe(true);
        expect(await store.load()).toEqual({ paused: true, keys: ["a", "f", "g"] });
        await d.command({ kind: "resumeAll" });
        expect(hashesOf(s, start)).toEqual(["a|f|g"]);
      } finally {
        await s.close();
      }
    });
  }

  it("leaves a torrent alone that is only checked or moved — one the user had stopped stands again after it (K4)", async () => {
    // qBittorrent names the check and the move before it names a stop (torrentimpl.cpp `updateState`)
    const torrents: QbTorrents = {
      a: { name: "a", state: "downloading" },
      c: { name: "c", state: "checkingDL" },
      m: { name: "m", state: "moving" },
    };
    const s = await qbSynth("5.2.3", torrents);
    const store = memoryPauseStore();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store });
      await d.poll();
      await d.command({ kind: "pauseAll" });
      expect(hashesOf(s, "stop")).toEqual(["a"]);
      torrents.a.state = "stoppedDL";
      await d.poll();
      torrents.c.state = "checkingResumeData";
      await d.poll();
      torrents.c.state = "stoppedDL";
      await d.poll();
      expect(hashesOf(s, "stop")).toEqual(["a"]);
      // m was started: after the move it loads — now the pause stops and holds it
      torrents.m.state = "stalledDL";
      await d.poll();
      expect(hashesOf(s, "stop")).toEqual(["a", "m"]);
      expect(await store.load()).toEqual({ paused: true, keys: ["a", "m"] });
    } finally {
      await s.close();
    }
  });

  it("sends recheck and force start for a download", async () => {
    const s = await qbServer();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      const key = (await d.poll()).items[0].key;
      await d.command({ kind: "extra", name: "recheck", key });
      await d.command({ kind: "extra", name: "forceStart", key, value: true });
      const recheck = s.calls.find(c => c.path === "/api/v2/torrents/recheck");
      const force = s.calls.find(c => c.path === "/api/v2/torrents/setForceStart");
      expect(recheck?.body).toBe(`hashes=${key}`);
      expect(force?.body).toBe(`hashes=${key}&value=true`);
    } finally {
      await s.close();
    }
  });

  it("asks the default port 8080 and puts a leading slash in front of a bare path", async () => {
    const url = await firstUrl(() =>
      new QbDriver(cfg("http://nas:1", { port: 0, path: "qb/" }), { ...timers, log }).poll(),
    );
    expect(url).toBe("http://nas:8080/qb/api/v2/auth/login");
  });

  it("does not log in when the API key is refused, and fails when a fresh login is refused too", async () => {
    const s = await startFixtureServer(() => ({ status: 403, body: "Forbidden" }));
    try {
      const keyed = new QbDriver(cfg(s.baseUrl, { apiKey: "k", username: "", password: "" }), { ...timers, log });
      await expect(keyed.poll()).rejects.toThrow(/API key was refused/);
      expect(s.calls.some(c => c.path === "/api/v2/auth/login")).toBe(false);
    } finally {
      await s.close();
    }
    const t = await startFixtureServer(call =>
      call.path === "/api/v2/auth/login"
        ? { body: "Ok.", headers: { "set-cookie": "SID=abc" } }
        : { status: 403, body: "Forbidden" },
    );
    try {
      await expect(new QbDriver(cfg(t.baseUrl), { ...timers, log }).poll()).rejects.toThrow(AuthError);
    } finally {
      await t.close();
    }
  });

  it("calls a 4xx answer and a login without cookie or Ok. a protocol error", async () => {
    const s = await startFixtureServer(call =>
      call.path === "/api/v2/auth/login"
        ? { body: "Ok.", headers: { "set-cookie": "SID=abc" } }
        : { status: 404, body: "Not Found" },
    );
    try {
      await expect(new QbDriver(cfg(s.baseUrl), { ...timers, log }).poll()).rejects.toThrow(ProtocolError);
      await expect(
        new QbDriver(cfg(s.baseUrl), { ...timers, log }).command({ kind: "remove", key: "h" }),
      ).rejects.toThrow(/HTTP 404/);
    } finally {
      await s.close();
    }
    const t = await startFixtureServer(() => ({ body: "" }));
    try {
      await expect(new QbDriver(cfg(t.baseUrl), { ...timers, log }).poll()).rejects.toThrow(/unexpected login answer/);
    } finally {
      await t.close();
    }
  });

  it("starts the sync over after a login that failed in between", async () => {
    const s = await qbServer();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      s.expireSession?.();
      s.failNextLogin();
      await expect(d.poll()).rejects.toThrow(AuthError);
      await d.poll();
      const syncs = s.calls.filter(c => c.path === "/api/v2/sync/maindata");
      expect(syncs.at(-1)?.query).toBe("rid=0");
    } finally {
      await s.close();
    }
  });

  it("starts the sync over after a command whose new login failed", async () => {
    const s = await qbServer();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      s.expireSession?.();
      s.failNextLogin();
      await expect(d.command({ kind: "pauseAll" })).rejects.toThrow(AuthError);
      await d.poll();
      const syncs = s.calls.filter(c => c.path === "/api/v2/sync/maindata");
      expect(syncs.at(-1)?.query).toBe("rid=0");
    } finally {
      await s.close();
    }
  });

  it("hands its own pause to the session pause of a qBittorrent updated to 5.3 meanwhile, so its end starts everything (K4)", async () => {
    let version = "5.2.3";
    let down = false;
    let session = false;
    const torrents: QbTorrents = {
      a: { name: "a", state: "downloading" },
      u: { name: "u", state: "stoppedDL" },
    };
    const s = await startFixtureServer(call => {
      if (down) {
        return { status: 503 };
      }
      if (call.path === "/api/v2/auth/login") {
        return { status: 204, body: "", headers: { "set-cookie": "SID=abc; HttpOnly" } };
      }
      if (call.path === "/api/v2/app/version") {
        return { body: `v${version}` };
      }
      if (call.path === "/api/v2/sync/maindata") {
        const server_state = version === "5.2.3" ? {} : { session_state: session };
        return { body: { rid: 1, full_update: true, torrents, server_state } };
      }
      if (call.path.endsWith("Session")) {
        session = call.path.endsWith("/pauseSession");
      }
      if (call.path === "/api/v2/torrents/start") {
        // a torrent started in a paused session does not load before the session goes on
        expect(session).toBe(true);
        torrents.a.state = "stalledDL";
      }
      return { body: "" };
    });
    const store = memoryPauseStore();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log, pauseStore: store });
      await d.poll();
      await d.command({ kind: "pauseAll" });
      torrents.a.state = "stoppedDL";
      await d.poll();
      down = true;
      await expect(d.poll()).rejects.toThrow(UnreachableError);
      down = false;
      version = "5.3.0";
      const paused = await d.poll();
      expect([paused.status.paused, ...paused.items.map(i => i.status)]).toEqual([true, "paused", "paused"]);
      // what the user had stopped is not started
      expect(hashesOf(s, "start")).toEqual(["a"]);
      expect(await store.load()).toEqual({ paused: false, keys: [] });
      await d.command({ kind: "resumeAll" });
      const after = await d.poll();
      expect([after.status.paused, ...after.items.map(i => i.status)]).toEqual([false, "waiting", "paused"]);
      expect(s.calls.filter(call => call.path === "/api/v2/transfer/pauseSession")).toHaveLength(1);
    } finally {
      await s.close();
    }
  });

  it("uses the real session pause of 5.3 for reading, pausing and resuming", async () => {
    const s = await qb53(true);
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      const snap = await d.poll();
      expect(snap.status.paused).toBe(true);
      expect(snap.items[0].status).toBe("paused");
      await d.command({ kind: "resumeAll" });
      await d.command({ kind: "pauseAll" });
      const paths = s.calls.map(c => c.path);
      expect(paths).toContain("/api/v2/transfer/resumeSession");
      expect(paths).toContain("/api/v2/transfer/pauseSession");
    } finally {
      await s.close();
    }
  });

  it("adds a download paused on 4.x while the adapter holds the program paused", async () => {
    const s = await qbServer("4.6.7");
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      await d.poll();
      await d.command({ kind: "pauseAll" });
      await d.command({ kind: "add", url: "magnet:?xt=urn:btih:abc" });
      expect(s.calls.find(c => c.path === "/api/v2/torrents/add")?.body).toContain('name="paused"');
    } finally {
      await s.close();
    }
  });

  it("switches alternative speed and force start off as well", async () => {
    const s = await qbServer();
    try {
      const d = new QbDriver(cfg(s.baseUrl), { ...timers, log });
      const key = (await d.poll()).items[0].key;
      await d.command({ kind: "setAltSpeed", on: false });
      await d.command({ kind: "extra", name: "forceStart", key, value: false });
      expect(s.calls.find(c => c.path === "/api/v2/transfer/setSpeedLimitsMode")?.body).toBe("mode=0");
      expect(s.calls.find(c => c.path === "/api/v2/torrents/setForceStart")?.body).toBe(`hashes=${key}&value=false`);
    } finally {
      await s.close();
    }
  });
});
