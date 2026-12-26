import { ProtocolError } from "../../core/errors";
import { loadFixture } from "../../../../test/helpers/fixtures";
import { MaindataState, mapQbState, parseQbVersion, qbRunning, statusTable, toSnapshot } from "./map";

const maindata = (version: string, state: string): Record<string, unknown> =>
  loadFixture("qbittorrent", version, state, "maindata").body as Record<string, unknown>;

describe("qBittorrent status", () => {
  it("maps every state of the status table", () => {
    for (const [raw, expected] of statusTable) {
      expect([raw, mapQbState(raw, () => undefined)]).toEqual([raw, expected]);
    }
  });

  it("maps every documented state to the status the adapter promises (written out, not taken from map.ts)", () => {
    const expected: Record<string, string> = {
      downloading: "downloading",
      forcedDL: "downloading",
      metaDL: "checking",
      forcedMetaDL: "checking",
      checkingDL: "checking",
      checkingUP: "checking",
      checkingResumeData: "checking",
      allocating: "checking",
      stalledDL: "waiting",
      queuedDL: "queued",
      stoppedDL: "paused",
      pausedDL: "paused",
      uploading: "seeding",
      stalledUP: "seeding",
      forcedUP: "seeding",
      queuedUP: "seeding",
      stoppedUP: "completed",
      pausedUP: "completed",
      moving: "postprocessing",
      error: "failed",
      missingFiles: "failed",
      unknown: "queued",
    };
    for (const [raw, status] of Object.entries(expected)) {
      expect([raw, mapQbState(raw, () => undefined)]).toEqual([raw, status]);
    }
  });

  it("names an unknown state in a debug line", () => {
    const lines: string[] = [];
    expect(mapQbState("somethingNew", m => lines.push(m))).toBe("queued");
    expect(lines.join()).toContain("somethingNew");
  });

  it("reads the version with and without its leading v", () => {
    expect(parseQbVersion("v5.2.3")).toEqual([5, 2, 3]);
    expect(parseQbVersion("4.6.7")).toEqual([4, 6, 7]);
    expect(parseQbVersion("garbage")).toEqual([0, 0, 0]);
  });
});

describe("qBittorrent sync/maindata", () => {
  it("replaces on a full update, merges changed fields and drops removed torrents", () => {
    const m = new MaindataState();
    m.apply({
      rid: 1,
      full_update: true,
      torrents: { a: { name: "A", state: "downloading" }, b: { name: "B" } },
      server_state: { dl_info_speed: 5 },
    });
    m.apply({
      rid: 2,
      torrents: { a: { state: "stalledUP" } },
      torrents_removed: ["b"],
      server_state: { up_info_speed: 3 },
    });
    expect(m.rid).toBe(2);
    expect(m.torrents).toEqual({ a: { name: "A", state: "stalledUP" } });
    expect(m.serverState).toEqual({ dl_info_speed: 5, up_info_speed: 3 });
    m.apply({ rid: 7, full_update: true, torrents: { c: { name: "C" } } });
    expect(Object.keys(m.torrents)).toEqual(["c"]);
  });

  it("refuses garbage whole and keeps what it had (fleet C26b)", () => {
    const m = new MaindataState();
    m.apply({ rid: 1, full_update: true, torrents: { abc: { name: "a" } } });
    for (const garbage of [null, { torrents: "x" }, { rid: null }, { rid: 2, torrents: { abc: null } }]) {
      expect(() => m.apply(garbage)).toThrow(ProtocolError);
    }
    expect(m.rid).toBe(1);
    expect(Object.keys(m.torrents)).toEqual(["abc"]);
  });
});

describe("qBittorrent snapshot from the recorded answers", () => {
  // the recorder holds `big` back since 5.3.1 — qBittorrent keeps a limit in whole KiB/s
  for (const [version, limit] of [
    ["4.6.7", 0],
    ["5.1.4", 0],
    ["5.2.3", 0],
    ["5.3.1", 199_680],
  ] as const) {
    it(`maps the running torrents of ${version}`, () => {
      const m = new MaindataState();
      m.apply(maindata(version, "running"));
      const s = toSnapshot(`v${version}`, m, false, () => undefined);
      const byName = Object.fromEntries(s.items.map(i => [i.name, i]));
      expect(byName["big.bin"]).toMatchObject({ status: "downloading", sizeBytes: 33554432 });
      expect(byName["big.bin"].speedBps).toBeGreaterThan(0);
      expect(byName["big.bin"].etaSeconds).toBeGreaterThan(0);
      expect(byName["queued.bin"]).toMatchObject({ status: "queued", etaSeconds: null, finishedMs: null });
      expect(byName["stopped.bin"].status).toBe("paused");
      expect(byName["done.bin"]).toMatchObject({ status: "seeding", doneBytes: 2097152 });
      expect(byName["done.bin"].finishedMs).toBeGreaterThan(1e12);
      expect(byName["nobody-seeds-this"].status).toBe("queued");
      expect(byName["big.bin"].extra).toEqual({ forceStart: false });
      expect(s.status).toMatchObject({ version, paused: false, speedLimitBps: limit, altSpeed: false });
      expect(s.status.freeSpaceBytes).toBeGreaterThan(0);
    });

    it(`calls a forced torrent without a rate waiting, as qBittorrent calls every other one, in ${version}`, () => {
      const m = new MaindataState();
      m.apply(maindata(version, "running"));
      const of = (dlspeed: number): string => {
        m.torrents.f = { name: "forced", state: "forcedDL", dlspeed };
        return toSnapshot(`v${version}`, m, false, () => undefined).items.find(i => i.name === "forced")?.status ?? "";
      };
      expect([of(0), of(5)]).toEqual(["waiting", "downloading"]);
    });

    it(`maps checking, metadata, failed and completed of ${version}`, () => {
      const states = (state: string): string[] => {
        const m = new MaindataState();
        m.apply(maindata(version, state));
        return toSnapshot(version, m, false, () => undefined).items.map(i => i.status);
      };
      expect(states("checking")).toContain("checking");
      expect(states("metadata")).toContain("checking");
      expect(states("missing")).toContain("failed");
      expect(states("completed")).toContain("completed");
    });

    it(`shows a torrent with missing files as failed and reads the alternative limits of ${version}`, () => {
      const m = new MaindataState();
      m.apply(maindata(version, "missing"));
      expect(toSnapshot(version, m, false, () => undefined).items.some(i => i.status === "failed")).toBe(true);
      const l = new MaindataState();
      l.apply(maindata(version, "limited"));
      expect(toSnapshot(version, l, false, () => undefined).status).toMatchObject({
        altSpeed: true,
        speedLimitBps: 10240,
      });
    });
  }

  it("reads the torrent fields defensively; a failure carries no text of its own", () => {
    const m = new MaindataState();
    m.apply({
      full_update: true,
      torrents: {
        a: { name: "a", state: "missingFiles", size: -1, ratio: -1 },
        b: { name: "b", state: "error" },
      },
      server_state: {},
    });
    const s = toSnapshot("v5.0.0", m, false, () => undefined);
    const by = Object.fromEntries(s.items.map(i => [i.key, i]));
    expect(by.a).toMatchObject({
      status: "failed",
      error: "",
      sizeBytes: null,
      ratio: -1,
      extra: { forceStart: false },
    });
    expect(by.b).toMatchObject({ status: "failed", error: "" });
    expect(s.status.altSpeed).toBe(false);
  });

  it("shows every torrent held by the session pause of 5.3 as stopped, though its own state goes on", () => {
    const states = {
      downloading: "paused",
      forcedDL: "paused",
      stalledDL: "paused",
      queuedDL: "paused",
      metaDL: "paused",
      checkingDL: "paused",
      stoppedDL: "paused",
      uploading: "completed",
      stalledUP: "completed",
      checkingUP: "completed",
      checkingResumeData: "checking",
      moving: "postprocessing",
      error: "failed",
      missingFiles: "failed",
    };
    const statuses = (version: string, server_state: unknown): Record<string, string> => {
      const m = new MaindataState();
      const torrents = Object.fromEntries(Object.keys(states).map(state => [state, { state, dlspeed: 1 }]));
      m.apply({ full_update: true, torrents, server_state });
      return Object.fromEntries(toSnapshot(version, m, true, () => undefined).items.map(i => [i.key, i.status]));
    };
    expect(statuses("v5.3.0", { session_state: true })).toEqual(states);
    const running = { downloading: "downloading", uploading: "seeding", checkingUP: "checking" };
    expect(statuses("v5.3.0", { session_state: false })).toMatchObject(running);
    // before 5.3 the adapter stops the torrents themselves — their own state tells it
    expect(statuses("v5.2.3", { session_state: true })).toMatchObject(running);
  });

  it("leaves a state it does not know queued in a paused session and names it, also a missing one", () => {
    const lines: string[] = [];
    const m = new MaindataState();
    const torrents = { a: { state: "brandNew" }, b: {}, c: { state: "queuedDL" } };
    m.apply({ full_update: true, torrents, server_state: { session_state: true } });
    const items = toSnapshot("v5.3.0", m, true, line => lines.push(line)).items;
    expect(items.map(i => [i.key, i.status])).toEqual([
      ["a", "queued"],
      ["b", "queued"],
      ["c", "paused"],
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("brandNew");
  });

  it("reads the recorded session pause of 5.3.1 — a torrent started or forced meanwhile waits too", () => {
    for (const state of ["session-paused", "paused-single-started", "paused-single-forced"]) {
      const m = new MaindataState();
      m.apply(maindata("5.3.1", state));
      const s = toSnapshot("v5.3.1", m, true, () => undefined);
      expect(s.status, state).toMatchObject({ paused: true, downloadBps: 0 });
      expect(Object.fromEntries(s.items.map(i => [i.name, i.status])), state).toMatchObject({
        "big.bin": "paused",
        "queued.bin": "paused",
        "stopped.bin": "paused",
        "done.bin": "completed",
        "gone.bin": "failed",
      });
    }
  });

  it("does not count failed, paused (4.x), checked or moved torrents as running", () => {
    const m = new MaindataState();
    m.apply({
      full_update: true,
      torrents: {
        e: { state: "error" },
        f: { state: "missingFiles" },
        p: { state: "pausedDL" },
        u: { state: "pausedUP" },
        c: { state: "checkingUP" },
        d: { state: "checkingResumeData" },
        m: { state: "moving" },
        r: { state: "downloading" },
      },
    });
    expect([...qbRunning(m)]).toEqual(["r"]);
  });

  it("counts running torrents for the adapter-made global pause", () => {
    const m = new MaindataState();
    m.apply(maindata("5.2.3", "running"));
    const running = qbRunning(m);
    expect(running.size).toBeGreaterThan(0);
    const stopped = Object.entries(m.torrents).find(([, t]) => t.state === "stoppedDL")?.[0];
    expect(running.has(String(stopped))).toBe(false);
  });
});
