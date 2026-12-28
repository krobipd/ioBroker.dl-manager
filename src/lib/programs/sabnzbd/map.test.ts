import { loadFixture } from "../../../../test/helpers/fixtures";
import { mapSabStatus, statusTable, toSnapshot, userPause } from "./map";

const queue = (version: string, state: string): Record<string, unknown> =>
  (loadFixture("sabnzbd", version, state, "queue").body as { queue: Record<string, unknown> }).queue;
const history = (version: string, state: string): Record<string, unknown> =>
  (loadFixture("sabnzbd", version, state, "history").body as { history: Record<string, unknown> }).history;

describe("SABnzbd status", () => {
  it("maps every row of the status table", () => {
    for (const [raw, expected] of statusTable) {
      expect([raw, mapSabStatus(raw, () => undefined)]).toEqual([raw, expected]);
    }
  });

  it("names an unknown slot status in a debug line", () => {
    const lines: string[] = [];
    expect(mapSabStatus("q:SomethingNew", m => lines.push(m))).toBe("queued");
    expect(lines.join()).toContain("SomethingNew");
  });
});

describe("SABnzbd snapshot from the recorded answers", () => {
  for (const version of ["4.5.5", "5.1.3", "5.2.0"]) {
    const snap = (state: string): ReturnType<typeof toSnapshot> =>
      toSnapshot(queue(version, state), (history(version, state).slots as unknown[]) ?? [], () => undefined);

    it(`maps queue and history of ${version}`, () => {
      const s = snap("running");
      const byName = Object.fromEntries(s.items.map(i => [i.name, i]));
      expect(byName.big).toMatchObject({ status: "downloading", sizeBytes: 32 * 1024 * 1024, category: "" });
      expect(byName.queued.status).toBe("queued");
      expect(byName.stopped.status).toBe("paused");
      expect(byName.small).toMatchObject({ status: "completed", sizeBytes: 2097152, doneBytes: 2097152 });
      expect(byName.small.finishedMs).toBeGreaterThan(1e12);
      // the history keeps when the job was added — `added` does not go blank when it finishes (review B14)
      expect(byName.small.addedMs).toBeGreaterThan(1e12);
      expect(byName.small.addedMs).toBeLessThanOrEqual(byName.small.finishedMs ?? 0);
      expect(byName.broken.status).toBe("failed");
      expect(byName.broken.error).toMatch(/Not on your server/);
      expect(byName["http://seed:8080/missing.nzb"].error).toMatch(/File not on server/);
      expect(s.status).toMatchObject({ version, paused: false, speedLimitBps: 1048576 });
      expect(s.status.freeSpaceBytes).toBeGreaterThan(1e9);
      expect(s.items.every(i => i.speedBps === null && i.etaSeconds === null)).toBe(true);
    });

    it(`shows a job started in the paused program waiting and one forced past the pause loading, ${version}`, () => {
      const read = (state: string): ReturnType<typeof toSnapshot> => {
        const slots = (history(version, state).slots as unknown[]) ?? [];
        const q = queue(version, state);
        return toSnapshot(q, slots, () => undefined, userPause(q, slots, false));
      };
      const statuses = (state: string): Record<string, string> =>
        Object.fromEntries(read(state).items.map(i => [i.name, i.status]));
      expect(read("paused-single-forced").status.paused).toBe(true);
      expect(statuses("paused-single-started")).toMatchObject({ big: "paused", queued: "paused", stopped: "paused" });
      expect(statuses("paused-single-forced")).toMatchObject({
        big: "paused",
        queued: "downloading",
        stopped: "paused",
      });
    });

    it(`shows every slot paused while the queue is paused, ${version}`, () => {
      const s = snap("paused-global");
      expect(s.status.paused).toBe(true);
      expect(s.items.filter(i => ["big", "queued", "stopped"].includes(i.name)).every(i => i.status === "paused")).toBe(
        true,
      );
    });
  }

  it("maps a history job in post-processing", () => {
    const s = snap455("postprocessing");
    expect(s.items.find(i => i.name === "small")?.status).toBe("postprocessing");
  });

  it("lets a history entry win over a queue slot with the same id", () => {
    const s = toSnapshot(
      { paused: false, slots: [{ nzo_id: "x", filename: "a", status: "Downloading", mb: "1", mbleft: "0" }] },
      [{ nzo_id: "x", name: "a", status: "Extracting", bytes: 1 }],
      () => undefined,
    );
    expect(s.items).toHaveLength(1);
    expect(s.items[0].status).toBe("postprocessing");
  });
});

/**
 * @param state state folder of the 4.5.5 recordings
 * @returns the snapshot
 */
function snap455(state: string): ReturnType<typeof toSnapshot> {
  return toSnapshot(queue("4.5.5", state), (history("4.5.5", state).slots as unknown[]) ?? [], () => undefined);
}

describe("SABnzbd edge values", () => {
  it("skips slots without id, reads units in KiB, MiB and GiB, and keeps special values unknown", () => {
    const snap = toSnapshot(
      {
        kbpersec: "1",
        diskspace1: "1",
        slots: [
          { status: "Queued" },
          { nzo_id: "q1", status: "Queued", mb: "1", mbleft: "2", time_added: 0 },
          { nzo_id: "q2", mb: "-1" },
        ],
      },
      [
        { status: "Completed" },
        { nzo_id: "h1", status: "Extracting", completed: 1790000000, bytes: 5 },
        { nzo_id: "h2", status: "Completed", fail_message: "old", bytes: 7 },
      ],
      () => undefined,
    );
    expect(snap.items.map(i => i.key)).toEqual(["q1", "q2", "h1", "h2"]);
    const by = Object.fromEntries(snap.items.map(i => [i.key, i]));
    expect(by.q1).toMatchObject({ sizeBytes: 1048576, doneBytes: 0, addedMs: null });
    expect(by.q2.sizeBytes).toBeNull();
    expect(by.h1).toMatchObject({ finishedMs: null, doneBytes: 5 });
    expect(by.h2).toMatchObject({ error: "", doneBytes: 7 });
    expect(snap.status).toMatchObject({ downloadBps: 1024, freeSpaceBytes: 1073741824 });
  });
});

describe("SABnzbd pause of the user and its own for post-processing (api.py build_queue, 4.5.5 and 5.2.0)", () => {
  const slots = (...list: [status: string, priority?: string][]): Record<string, unknown> => ({
    paused: true,
    slots: list.map(([status, priority = "Normal"], i) => ({ nzo_id: `q${i}`, status, priority })),
  });
  const working = [{ nzo_id: "h", status: "Extracting", loaded: true }];

  it("tells the two apart by the status SABnzbd gives a slot", () => {
    expect(userPause(slots(["Queued"]), working, false)).toBe(true);
    expect(userPause(slots(["Paused"], ["Downloading"]), working, true)).toBe(false);
    expect(userPause(slots(["Propagating"]), working, true)).toBe(false);
    expect(userPause({ ...slots(["Queued"]), paused: false }, [], true)).toBe(false);
  });

  it("does not take a job with priority Force for a sign — it loads during the user's pause too", () => {
    expect(userPause(slots(["Downloading", "Force"], ["Queued"]), [], false)).toBe(true);
    expect(userPause(slots(["Downloading", "Force"]), [], false)).toBe(true);
  });

  it("keeps the last answer while no slot tells and a job is post-processed, else it is the user's pause", () => {
    expect(userPause(slots(), working, false)).toBe(false);
    expect(userPause(slots(["Paused"]), working, true)).toBe(true);
    expect(userPause(slots(), working, undefined)).toBe(true);
    expect(userPause(slots(), [{ nzo_id: "h", status: "Completed", loaded: false }], false)).toBe(true);
  });

  it("shows the jobs waiting while SABnzbd holds itself, and a job the user stopped stays paused", () => {
    const snap = toSnapshot(slots(["Downloading"], ["Propagating"], ["Paused"]), working, () => undefined, false);
    expect(snap.status.paused).toBe(false);
    expect(snap.items.map(i => i.status)).toEqual(["queued", "waiting", "paused", "postprocessing"]);
  });

  it("shows every job paused under the user's pause but the forced one that loads on", () => {
    const snap = toSnapshot(slots(["Queued"], ["Downloading", "Force"], ["Checking"]), [], () => undefined, true);
    expect(snap.status.paused).toBe(true);
    expect(snap.items.map(i => i.status)).toEqual(["paused", "downloading", "paused"]);
    // a link SABnzbd still fetches: held as every job, fetched through the pause when it is forced
    const links = toSnapshot(slots(["Grabbing"], ["Grabbing", "Force"]), [], () => undefined, true);
    expect(links.items.map(i => i.status)).toEqual(["paused", "checking"]);
  });
});

describe("SABnzbd statuses it does not know (core decision K3)", () => {
  it("shows them queued under the user's pause too — the pause may not hold them", () => {
    const lines: string[] = [];
    const slots = ["Brandnew", "Queued"].map(status => ({ nzo_id: status, status, priority: "Normal" }));
    const snap = toSnapshot({ paused: true, slots }, [], m => lines.push(m), true);
    expect(snap.items.map(i => [i.key, i.status])).toEqual([
      ["Brandnew", "queued"],
      ["Queued", "paused"],
    ]);
    expect(lines.join("\n")).toContain("Brandnew");
  });

  it("reads a status that only begins like a known one as unknown", () => {
    const lines: string[] = [];
    expect(mapSabStatus("h:Completed:more", m => lines.push(m))).toBe("queued");
    expect(lines.join("\n")).toContain("Completed:more");
  });
});

describe("mapSabStatus — API boundary", () => {
  it("reads an inherited name like constructor as an unknown status, not as a table entry", () => {
    const lines: string[] = [];
    for (const raw of ["q:constructor", "h:toString", "q:__proto__"]) {
      expect([raw, mapSabStatus(raw, m => lines.push(m))]).toEqual([raw, "queued"]);
    }
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("sabnzbd");
  });
});

describe("mapSabStatus — every SABnzbd status", () => {
  it("maps each queue and history status as documented (api-usenet-aria2-pyload.md)", () => {
    const expected: [string, string][] = [
      ["q:Downloading", "downloading"],
      ["q:Fetching", "downloading"],
      ["q:Grabbing", "checking"],
      ["q:Propagating", "waiting"],
      ["q:Checking", "checking"],
      ["q:Queued", "queued"],
      ["q:Paused", "paused"],
      ["q:Idle", "queued"],
      ["h:Queued", "postprocessing"],
      ["h:QuickCheck", "postprocessing"],
      ["h:Verifying", "postprocessing"],
      ["h:Repairing", "postprocessing"],
      ["h:Fetching", "postprocessing"],
      ["h:Extracting", "postprocessing"],
      ["h:Moving", "postprocessing"],
      ["h:Running", "postprocessing"],
      ["h:Completed", "completed"],
      ["h:Failed", "failed"],
    ];
    expect(expected.map(([raw]) => [raw, mapSabStatus(raw, () => undefined)])).toEqual(expected);
  });
});
