import { HeldIds } from "./held-ids";

describe("HeldIds", () => {
  it("holds nothing at first, then every id a move touches", () => {
    const held = new HeldIds();
    expect(held.has("qbittorrent-nas")).toBe(false);
    held.add("qbittorrent-nas", "qbittorrent-h1");
    expect(["qbittorrent-nas", "qbittorrent-h1", "aria2-x"].map(id => held.has(id))).toEqual([true, true, false]);
  });

  it("holds the device above an open datapoint", () => {
    const held = new HeldIds();
    held.add("qbittorrent-nas.lastFinished", "qbittorrent-nas.last.finished");
    expect(held.has("qbittorrent-nas")).toBe(true);
    // a name that only begins alike is another device
    expect(held.has("qbittorrent-na")).toBe(false);
  });
});
