import { loadFixture } from "../../../../test/helpers/fixtures";
import { mapTrStatus, snakeKeys, statusTable, toSnapshot, trStatus, trTorrentFromRaw } from "./map";

/**
 * The answer's payload in either protocol, keys in snake_case.
 *
 * @param version recorded version
 * @param state state folder
 * @param name file name
 * @returns the payload
 */
const payload = (version: string, state: string, name: string): Record<string, unknown> => {
  const body = loadFixture("transmission", version, state, name).body as Record<string, unknown>;
  return snakeKeys(typeof body.arguments === "object" ? body.arguments : body.result) as Record<string, unknown>;
};

describe("Transmission status", () => {
  it("maps every row of the status table", () => {
    for (const [raw, expected] of statusTable) {
      expect([raw, mapTrStatus(raw, () => undefined)]).toEqual([raw, expected]);
    }
  });

  it("names an unknown status number in a debug line", () => {
    const lines: string[] = [];
    expect(mapTrStatus("9:0:left", m => lines.push(m))).toBe("queued");
    expect(lines.join()).toContain("9");
  });

  it("never reads is_finished as finished — it means the seed ratio was reached", () => {
    const t = { ...trTorrentFromRaw("0:0:left"), is_finished: true };
    expect(trStatus(t, () => undefined).status).toBe("paused");
  });

  it("keeps a tracker error on a running torrent as text only", () => {
    expect(trStatus({ ...trTorrentFromRaw("4:2:left"), error_string: "tracker down" }, () => undefined)).toEqual({
      status: "downloading",
      error: "tracker down",
    });
  });

  it("calls a running torrent without a rate waiting at once — is_stalled comes only after the idle time", () => {
    // torrent.cc 4.1.5: is_stalled needs queue_stalled_enabled and queue_stalled_minutes (30) without traffic
    const t = { ...trTorrentFromRaw("4:0:left"), rate_download: 0, is_stalled: false };
    expect(trStatus(t, () => undefined).status).toBe("waiting");
    expect(trStatus({ ...t, rate_download: 1 }, () => undefined).status).toBe("downloading");
    expect(trStatus({ ...t, rate_download: 1, metadata_percent_complete: 0.5 }, () => undefined).status).toBe(
      "checking",
    );
  });

  it("converts legacy camelCase and kebab-case keys to snake_case, deep", () => {
    expect(
      snakeKeys({
        hashString: "a",
        "speed-limit-down": 1,
        units: { "speed-bytes": 1000 },
        list: [{ leftUntilDone: 0 }],
      }),
    ).toEqual({
      hash_string: "a",
      speed_limit_down: 1,
      units: { speed_bytes: 1000 },
      list: [{ left_until_done: 0 }],
    });
  });
});

describe("Transmission snapshot from the recorded answers", () => {
  // the recorder holds `big` back since 4.1.5
  for (const [version, limit] of [
    ["4.0.6", 0],
    ["4.1.3", 0],
    ["4.1.5", 200_000],
  ] as const) {
    const snap = (state: string, paused = false): ReturnType<typeof toSnapshot> =>
      toSnapshot(
        version,
        (payload(version, state, "torrent-get").torrents as unknown[]) ?? [],
        payload(version, state, "session-get"),
        payload(version, state, "session-stats"),
        payload(version, state, "free-space"),
        paused,
        () => undefined,
      );

    it(`maps the running torrents of ${version}`, () => {
      const s = snap("running");
      const byName = Object.fromEntries(s.items.map(i => [i.name, i]));
      // just started, no byte yet
      expect(byName["big.bin"]).toMatchObject({
        status: "waiting",
        speedBps: 0,
        key: "885bd0670addf14ec2c3014998ab3ef2f810fabf",
      });
      const big = snap("transfer").items.find(i => i.name === "big.bin");
      expect(big?.status).toBe("downloading");
      expect(big?.speedBps).toBeGreaterThan(0);
      expect(byName["queued.bin"].status).toBe("queued");
      expect(byName["stopped.bin"]).toMatchObject({ status: "paused", etaSeconds: null });
      expect(byName["done.bin"]).toMatchObject({ status: "seeding", doneBytes: 2097152, sizeBytes: 2097152 });
      expect(byName["done.bin"].finishedMs).toBeGreaterThan(1e12);
      // a magnet without its metadata prepares, as qBittorrent's metaDL and Tribler's METADATA
      expect(byName["nobody-seeds-this"]).toMatchObject({ status: "checking", ratio: null, sizeBytes: null });
      expect(s.status).toMatchObject({ version, paused: false, speedLimitBps: limit, altSpeed: false });
      expect(s.status.freeSpaceBytes).toBeGreaterThan(0);
    });

    it(`maps checking, missing data and a stopped magnet without metadata of ${version}`, () => {
      expect(snap("checking").items.find(i => i.name === "check.bin")?.status).toBe("checking");
      const gone = snap("missing").items.find(i => i.name === "gone.bin");
      expect(gone?.status).toBe("failed");
      expect(gone?.error).toMatch(/no data/i);
      const c = snap("completed");
      expect(c.items.find(i => i.name === "done.bin")?.status).toBe("completed");
      expect(c.items.find(i => i.name === "nobody-seeds-this")?.status).toBe("paused");
    });

    it(`reads limits in kB/s times the session's speed unit, and the alternative speed of ${version}`, () => {
      expect(snap("limited").status).toMatchObject({
        speedLimitBps: 2_000_000,
        uploadLimitBps: 500_000,
        altSpeed: true,
      });
    });
  }
});

describe("Transmission snapshot edge values", () => {
  it("reads units, labels, old free-space fields and special values the adapter's way", () => {
    const s = toSnapshot(
      "4.1.3",
      [
        { status: 4 },
        {
          hash_string: "a",
          name: "a",
          status: 4,
          size_when_done: 100,
          left_until_done: 150,
          labels: ["tv", 7, "hd"],
          added_date: 0,
          rate_download: -1,
        },
      ],
      {
        units: { speed_bytes: 1024 },
        speed_limit_down: 10,
        speed_limit_down_enabled: true,
        download_dir_free_space: 5,
      },
      {},
      {},
      false,
      () => undefined,
    );
    expect(s.items.map(i => i.key)).toEqual(["a"]);
    expect(s.items[0]).toMatchObject({ doneBytes: 0, category: "tv, hd", addedMs: null, speedBps: null });
    expect(s.status).toMatchObject({ speedLimitBps: 10240, freeSpaceBytes: 5, altSpeed: false });
  });
});
