import { STATUSES } from "./model";
import { heldStatus, loadingStatus } from "./status";

describe("a download its program lists as loading", () => {
  it("loads with a rate, waits without one, and is only prepared while a torrent has no metadata", () => {
    expect(loadingStatus(1)).toBe("downloading");
    expect(loadingStatus(0)).toBe("waiting");
    expect(loadingStatus(0, false)).toBe("checking");
    expect(loadingStatus(5, false)).toBe("checking");
  });

  it("does not call it waiting where the program names no rate", () => {
    expect(loadingStatus(null)).toBe("downloading");
  });
});

describe("a download that does not run while the program is paused", () => {
  it("shows as stopped, whatever the program calls it: paused, or completed when it only seeded", () => {
    expect(Object.fromEntries(STATUSES.map(s => [s, heldStatus(s)]))).toEqual({
      queued: "paused",
      downloading: "paused",
      waiting: "paused",
      paused: "paused",
      checking: "paused",
      postprocessing: "postprocessing",
      seeding: "completed",
      completed: "completed",
      failed: "failed",
    });
  });
});
