import { STATUSES, type DownloadItem, type Status } from "./model";
import { shownItem, totalRates } from "./shown";

/**
 * @param status its status
 * @param more what differs
 * @returns a download whose program keeps every old value beside its status
 */
const item = (status: Status, more: Partial<DownloadItem> = {}): DownloadItem => ({
  key: "k",
  name: "a",
  status,
  sizeBytes: 1000,
  doneBytes: 250,
  speedBps: 20,
  uploadBps: 5,
  ratio: 0.5,
  etaSeconds: 60,
  finishedMs: 1_700_000_000_000,
  error: "tracker does not answer",
  ...more,
});
const those = (pick: (i: DownloadItem) => boolean): Status[] => STATUSES.filter(s => pick(shownItem(item(s))));

describe("what a download shows, whatever its program (D-13)", () => {
  it("has a rate only where bytes move", () => {
    expect(those(i => i.speedBps !== 0)).toEqual(["downloading", "waiting", "checking", "postprocessing"]);
    expect(those(i => i.uploadBps !== 0)).toEqual(["downloading", "waiting", "checking", "postprocessing", "seeding"]);
    expect(shownItem(item("downloading", { speedBps: null, uploadBps: undefined }))).toMatchObject({
      speedBps: 0,
      uploadBps: 0,
    });
  });

  it("adds up for the whole program only what its downloads show, not the last rate of a stopped one", () => {
    expect(totalRates([item("downloading"), item("paused"), item("seeding"), item("completed")])).toEqual({
      downloadBps: 20,
      uploadBps: 10,
    });
    expect(totalRates([])).toEqual({ downloadBps: 0, uploadBps: 0 });
  });

  it("has a time left only while it loads, a finish only once it is done", () => {
    expect(those(i => i.etaSeconds !== null)).toEqual(["downloading"]);
    expect(those(i => i.finishedMs !== null)).toEqual(["seeding", "completed"]);
    expect(shownItem(item("completed", { finishedMs: undefined })).finishedMs).toBeNull();
  });

  it("has a ratio only once something is loaded, infinite only then too", () => {
    for (const ratio of [0, -1, 0.5]) {
      expect(shownItem(item("downloading", { doneBytes: 0, ratio })).ratio).toBeNull();
      expect(shownItem(item("downloading", { ratio })).ratio).toBe(ratio);
    }
  });

  it("has an error only when it failed, Unknown where the program names no reason", () => {
    expect(those(i => i.error !== "")).toEqual(["failed"]);
    expect(shownItem(item("failed")).error).toBe("tracker does not answer");
    expect(shownItem(item("failed", { error: "" })).error).toBe("Unknown");
  });

  it("has loaded no more than its size, nothing where the program does not say, and no size of 0", () => {
    expect(shownItem(item("completed", { doneBytes: 1070 })).doneBytes).toBe(1000);
    expect(shownItem(item("checking", { doneBytes: null })).doneBytes).toBe(0);
    expect(shownItem(item("checking", { sizeBytes: 0, doneBytes: 7 }))).toMatchObject({
      sizeBytes: null,
      doneBytes: 7,
    });
  });
});
