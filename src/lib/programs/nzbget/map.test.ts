import { loadFixture } from "../../../../test/helpers/fixtures";
import { ProtocolError } from "../../core/errors";
import { mapNzbStatus, statusTable, toSnapshot } from "./map";

const result = (version: string, state: string, name: string): unknown =>
  (loadFixture("nzbget", version, state, name).body as { result: unknown }).result;

describe("NZBGet status", () => {
  it("maps every row of the status table", () => {
    for (const [raw, expected] of statusTable) {
      expect([raw, mapNzbStatus(raw, () => undefined)]).toEqual([raw, expected]);
    }
  });

  it("names an unknown status in a debug line", () => {
    const lines: string[] = [];
    expect(mapNzbStatus("q:SOMETHING_NEW", m => lines.push(m))).toBe("queued");
    expect(lines.join()).toContain("SOMETHING_NEW");
  });
});

describe("NZBGet snapshot from the recorded answers", () => {
  for (const version of ["24.8", "26.3"]) {
    const snap = (state: string): ReturnType<typeof toSnapshot> =>
      toSnapshot(
        version,
        result(version, state, "status"),
        result(version, state, "listgroups"),
        result(version, state, "history"),
        () => undefined,
      );

    it(`maps queue and history of ${version}`, () => {
      const s = snap("running");
      const byName = Object.fromEntries(s.items.map(i => [i.name, i]));
      expect(byName.big).toMatchObject({ key: "4", status: "downloading", sizeBytes: 32 * 1024 * 1024 });
      expect(byName.queued.status).toBe("queued");
      expect(byName.stopped.status).toBe("paused");
      expect(byName.small).toMatchObject({ status: "completed", sizeBytes: 2097152 });
      expect(byName.small.finishedMs).toBeGreaterThan(1e12);
      expect(byName.broken).toMatchObject({ status: "failed", error: "FAILURE/HEALTH" });
      expect(byName.missing).toMatchObject({ status: "failed", error: "FAILURE/FETCH" });
      expect(s.status).toMatchObject({ version, paused: false, speedLimitBps: 1048576 });
      expect(s.status.freeSpaceBytes).toBeGreaterThan(21 * 2 ** 32);
    });

    it(`shows queue entries paused during the global pause and post-processing stages, ${version}`, () => {
      const p = snap("paused-global");
      expect(p.status.paused).toBe(true);
      expect(p.items.filter(i => ["big", "queued"].includes(i.name)).every(i => i.status === "paused")).toBe(true);
      expect(snap("postprocessing").items.find(i => i.name === "small")?.status).toBe("postprocessing");
    });

    it(`shows a job started in the paused program waiting and one forced past the pause loading, ${version}`, () => {
      const statuses = (state: string): Record<string, string> =>
        Object.fromEntries(snap(state).items.map(i => [i.name, i.status]));
      expect(snap("paused-single-forced").status.paused).toBe(true);
      expect(statuses("paused-single-started")).toMatchObject({ big: "paused", queued: "paused", stopped: "paused" });
      expect(statuses("paused-single-forced")).toMatchObject({
        big: "paused",
        queued: "downloading",
        stopped: "paused",
      });
    });

    it(`shows a forced job that still waits in the paused program as paused, ${version}`, () => {
      const groups = result(version, "paused-single-forced", "listgroups") as Record<string, unknown>[];
      // the forced one, recorded while it loads, as NZBGet lists it before its turn
      const waits = groups.map(g => (g.Status === "DOWNLOADING" ? { ...g, Status: "QUEUED" } : g));
      expect(waits).not.toEqual(groups);
      const { items } = toSnapshot(version, { DownloadPaused: true }, waits, [], () => undefined);
      expect(items.find(i => i.name === "queued")?.status).toBe("paused");
    });

    it(`hides a deleted job, ${version}`, () => {
      expect(snap("removed").items.some(i => i.name === "stopped")).toBe(false);
    });
  }
});

describe("NZBGet sizes", () => {
  const lo = (name: string, v: number): Record<string, number> => ({ [`${name}Hi`]: 0, [`${name}Lo`]: v });
  const items = (groups: unknown[], history: unknown[] = []): ReturnType<typeof toSnapshot>["items"] =>
    toSnapshot("26.3", {}, groups, history, () => undefined).items;

  it("leaves out the repair files NZBGet holds back, but not a job the user paused", () => {
    const sizes = { ...lo("FileSize", 1000), ...lo("RemainingSize", 400), ...lo("PausedSize", 100) };
    const [loads, stands] = items([
      { NZBID: 1, Status: "DOWNLOADING", ...sizes },
      { NZBID: 2, Status: "PAUSED", ...sizes, ...lo("PausedSize", 400) },
    ]);
    expect(loads).toMatchObject({ sizeBytes: 900, doneBytes: 600 });
    expect(stands).toMatchObject({ sizeBytes: 1000, doneBytes: 600 });
  });

  it("knows no size and nothing loaded where NZBGet names none", () => {
    const [none, noLeft] = items([
      { NZBID: 1, Status: "DOWNLOADING", ...lo("PausedSize", 100) },
      { NZBID: 2, Status: "DOWNLOADING", ...lo("FileSize", 1000), ...lo("PausedSize", 100) },
    ]);
    expect(none).toMatchObject({ sizeBytes: null, doneBytes: null });
    expect(noLeft).toMatchObject({ sizeBytes: 900, doneBytes: null });
  });

  it("gives a finished job what it loaded as its size, a failed one its own", () => {
    const sizes = { ...lo("FileSize", 1000), ...lo("DownloadedSize", 900) };
    const [done, over, failed] = items(
      [],
      [
        { NZBID: 1, Status: "SUCCESS/ALL", ...sizes },
        { NZBID: 2, Status: "SUCCESS/ALL", ...sizes, ...lo("DownloadedSize", 1070) },
        { NZBID: 3, Status: "FAILURE/PAR", ...sizes },
      ],
    );
    expect([done.sizeBytes, over.sizeBytes, failed.sizeBytes]).toEqual([900, 1000, 1000]);
  });
});

describe("NZBGet status (written out, not taken from map.ts)", () => {
  const map = (raw: string): string => mapNzbStatus(raw, () => undefined);

  it("maps every post-processing stage of the queue", () => {
    for (const stage of [
      "PP_QUEUED",
      "LOADING_PARS",
      "VERIFYING_SOURCES",
      "REPAIRING",
      "VERIFYING_REPAIRED",
      "RENAMING",
      "UNPACKING",
      "MOVING",
      "POST_UNPACK_RENAMING",
      "POST_DOWNLOAD_RENAMING",
      "EXECUTING_SCRIPT",
      "PP_FINISHED",
      "QS_QUEUED",
      "QS_EXECUTING",
    ]) {
      expect([stage, map(`q:${stage}`)]).toEqual([stage, "postprocessing"]);
    }
  });

  it("counts a script warning as success", () => {
    expect(map("h:WARNING/SCRIPT")).toBe("completed");
  });

  it("counts every other warning as failed", () => {
    for (const warning of ["SPACE", "PASSWORD", "DAMAGED", "REPAIRABLE", "HEALTH", "SKIPPED"]) {
      expect([warning, map(`h:WARNING/${warning}`)]).toEqual([warning, "failed"]);
    }
  });

  it("guesses no unknown history text from its prefix: queued, and a debug line names it (core decision K3)", () => {
    for (const raw of ["SUCCESS/NEWKIND", "WARNING/NEWKIND", "FAILURE/NEWKIND", "SOMETHING", "SUCCESS/ALL:more"]) {
      const lines: string[] = [];
      expect([raw, mapNzbStatus(`h:${raw}`, m => lines.push(m))]).toEqual([raw, "queued"]);
      expect(lines.join("\n")).toContain(raw);
    }
  });

  it("leaves out what the user or NZBGet deleted, and shows a deletion it does not know as queued", () => {
    const lines: string[] = [];
    const texts = ["DELETED/MANUAL", "DELETED/DUPE", "DELETED/GOOD", "DELETED/COPY", "DELETED/NEWKIND"];
    const history = texts.map((Status, i) => ({ NZBID: i + 1, Name: Status, Status }));
    const items = toSnapshot("26.3", {}, [], history, m => lines.push(m)).items;
    expect(items.map(i => [i.name, i.status])).toEqual([["DELETED/NEWKIND", "queued"]]);
    expect(lines.join("\n")).toContain("DELETED/NEWKIND");
  });

  it("does not hide post-processing behind the global pause", () => {
    expect(map("q:UNPACKING:globalPause")).toBe("postprocessing");
    expect(map("q:QUEUED:globalPause")).toBe("paused");
  });
});

describe("NZBGet edge values", () => {
  it("refuses a list with a group or history entry without its NZBID (fleet C26b)", () => {
    for (const [groups, history] of [
      [[{ Status: "QUEUED" }], []],
      [[{ NZBID: "1", Status: "QUEUED" }], []],
      [[], [null]],
      [[], [{ Status: "SUCCESS/ALL" }]],
      [null, []],
    ]) {
      expect(() => toSnapshot("26.3", {}, groups, history, () => undefined)).toThrow(ProtocolError);
    }
  });

  it("reads 64-bit rates and keeps special values unknown", () => {
    const snap = toSnapshot(
      "26.3",
      { DownloadRateHi: 1, DownloadRateLo: 0, DownloadRate: 5 },
      [{ NZBID: 1, Status: "QUEUED", FileSizeHi: 0, FileSizeLo: 100, RemainingSizeHi: 0, RemainingSizeLo: 150 }],
      [{ NZBID: 2, Status: "SUCCESS/ALL", HistoryTime: 0 }],
      () => undefined,
    );
    expect(snap.items.map(i => i.key)).toEqual(["1", "2"]);
    expect(snap.items[0].doneBytes).toBe(0);
    expect(snap.items[1]).toMatchObject({ finishedMs: null, error: "" });
    expect(snap.status.downloadBps).toBe(4294967296);
  });
});

describe("mapNzbStatus — API boundary", () => {
  it("reads an inherited name like constructor as an unknown status, not as a table entry", () => {
    const lines: string[] = [];
    for (const raw of ["q:constructor", "h:toString", "q:__proto__"]) {
      expect([raw, mapNzbStatus(raw, m => lines.push(m))]).toEqual([raw, "queued"]);
    }
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("nzbget");
  });
});

describe("mapNzbStatus — every NZBGet queue status", () => {
  it("maps the queue statuses as documented (api-usenet-aria2-pyload.md)", () => {
    const expected: [string, string][] = [
      ["q:QUEUED", "queued"],
      ["q:PAUSED", "paused"],
      ["q:DOWNLOADING", "downloading"],
      ["q:FETCHING", "checking"],
      ["q:DOWNLOADING:globalPause", "paused"],
      ["q:FETCHING:globalPause", "paused"],
      ["q:UNPACKING:globalPause", "postprocessing"],
    ];
    expect(expected.map(([raw]) => [raw, mapNzbStatus(raw, () => undefined)])).toEqual(expected);
  });
});
