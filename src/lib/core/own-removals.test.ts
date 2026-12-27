import { ProtocolError, UnreachableError } from "./errors";
import type { PauseObjectAdapter } from "./emulated-pause";
import { memoryRemovalStore, objectRemovalStore, OwnRemovals, type RemovalState } from "./own-removals";

const NONE: RemovalState = { session: "", taken: [], asked: [] };
const ok = (): Promise<void> => Promise.resolve();
const ended = (): { running: boolean; removed: boolean } => ({ running: false, removed: true });

describe("own removals", () => {
  it("is written before the removal is sent, so a crash in between leaves no entry behind", async () => {
    const store = memoryRemovalStore();
    const r = new OwnRemovals(store, () => Promise.resolve("s"));
    let during: RemovalState | undefined;
    await r.remove("a", async () => {
      during = await store.load();
    });
    expect(during).toEqual({ session: "s", taken: [], asked: ["a"] });
    expect(await store.load()).toEqual({ session: "s", taken: ["a"], asked: [] });
  });

  it("keeps a removal sent while a poll clears another one", async () => {
    const store = memoryRemovalStore();
    const r = new OwnRemovals(store, () => Promise.resolve("s"));
    await r.remove("a", ok);
    const gone = await r.settle(
      k => (k === "a" ? ended() : undefined),
      () => r.remove("b", ok),
    );
    expect([...gone]).toEqual(["a"]);
    expect(await store.load()).toEqual({ session: "s", taken: ["b"], asked: [] });
  });

  it("does not remember a removal again that a poll settled before its answer came", async () => {
    const store = memoryRemovalStore();
    const r = new OwnRemovals(store, () => Promise.resolve("s"));
    await r.remove("a", async () => {
      await r.settle(ended, ok);
    });
    expect(await store.load()).toEqual(NONE);
  });

  it("keeps a removal whose clearing the program did not answer, and drops one it lists no more", async () => {
    const store = memoryRemovalStore();
    const r = new OwnRemovals(store, () => Promise.resolve("s"));
    await r.remove("a", ok);
    await expect(r.settle(ended, () => Promise.reject(new UnreachableError("gone")))).rejects.toThrow("gone");
    expect((await store.load()).taken).toEqual(["a"]);
    await r.settle(
      () => undefined,
      () => Promise.reject(new ProtocolError("no result")),
    );
    expect(await store.load()).toEqual(NONE);
  });

  it("clears nothing in a program that does not say which run it is", async () => {
    const store = memoryRemovalStore();
    const r = new OwnRemovals(store, () => Promise.resolve(""));
    await r.remove("a", ok);
    const cleared: string[] = [];
    await r.settle(ended, k => Promise.resolve(cleared.push(k)));
    expect(cleared).toEqual([]);
    expect(await store.load()).toEqual(NONE);
  });

  it("forgets the removals of an earlier run of the program with the next one", async () => {
    const store = memoryRemovalStore();
    let session = "s1";
    const r = new OwnRemovals(store, () => Promise.resolve(session));
    await r.remove("a", ok);
    session = "s2";
    await r.remove("b", ok);
    expect(await store.load()).toEqual({ session: "s2", taken: ["b"], asked: [] });
  });
});

describe("own removals in the object tree", () => {
  it("lives in the native of its object beside what stands there, and reads a damaged one as none", async () => {
    const id = "dl-manager.0.aria2-nas.downloads";
    const objects = new Map<string, ioBroker.Object>([
      [id, { _id: id, type: "folder", common: { name: "d" }, native: { other: 1 } }],
    ]);
    const adapter: PauseObjectAdapter = {
      getForeignObjectAsync: k => Promise.resolve(structuredClone(objects.get(k) ?? null)),
      setForeignObject: (k, obj) => Promise.resolve(objects.set(k, structuredClone(obj) as ioBroker.Object)),
    };
    const store = objectRemovalStore(adapter, id);
    expect(await store.load()).toEqual(NONE);
    const state = { session: "s", taken: ["a"], asked: ["b"] };
    await store.save(state);
    expect(await objectRemovalStore(adapter, id).load()).toEqual(state);
    expect(objects.get(id)?.native).toEqual({ other: 1, ownRemovals: state });
    objects.get(id)!.native.ownRemovals = { session: 7, taken: "a", asked: ["b", 3] };
    expect(await store.load()).toEqual({ session: "", taken: [], asked: ["b"] });
    const missing = objectRemovalStore(adapter, "dl-manager.0.gone.downloads");
    await missing.save(state);
    expect(objects.size).toBe(1);
    expect(await missing.load()).toEqual(NONE);
  });
});
