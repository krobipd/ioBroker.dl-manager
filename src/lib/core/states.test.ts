import { FakeAdapter } from "../../../test/helpers/fake-adapter";
import { KnownStates } from "./states";

const NS = "dl-manager.0";

async function setup(): Promise<{ a: FakeAdapter; k: KnownStates }> {
  const a = new FakeAdapter(NS);
  await a.extendObject("dev.online", {
    type: "state",
    common: { name: "o", role: "indicator.reachable", write: false },
  });
  await a.extendObject("dev.paused", { type: "state", common: { name: "p", role: "switch", write: true } });
  const k = new KnownStates(a);
  return { a, k };
}

describe("KnownStates", () => {
  it("compares in memory: no database read, a write only on a difference", async () => {
    const { a, k } = await setup();
    await a.setState("dev.online", { val: true, ack: true });
    await a.setState("dev.paused", { val: false, ack: true });
    await k.load();
    a.stateWrites = 0;
    await k.put("dev.online", { val: true, ack: true });
    await k.put("dev.paused", { val: false, ack: true });
    expect(a.stateWrites).toBe(0);
    await k.put(`${NS}.dev.online`, { val: false, ack: true });
    await k.put("dev.online", { val: false, ack: true });
    expect(a.stateWrites).toBe(1);
    expect(a.changedChecks).toBe(0);
  });

  it("writes again when only ack or quality differ", async () => {
    const { a, k } = await setup();
    await a.setState("dev.online", { val: true, ack: false });
    await k.load();
    a.stateWrites = 0;
    await k.put("dev.online", { val: true, ack: true });
    await k.put("dev.online", { val: true, ack: true, q: 0x02 });
    expect(a.stateWrites).toBe(2);
  });

  it("writes a state it never saw", async () => {
    const { a, k } = await setup();
    await k.load();
    await k.put("dev.paused", { val: false, ack: true });
    await k.put("dev.paused", { val: false, ack: true });
    expect(a.stateWrites).toBe(1);
  });

  it("reads one device anew and leaves what it knows of the others", async () => {
    const { a, k } = await setup();
    await k.set("dev.online", { val: true, ack: true });
    await a.setState("dev.online", { val: false, ack: true });
    await a.setState("moved.version", { val: "4.6", ack: true });
    await k.load("moved");
    expect([k.get("moved.version"), k.get("dev.online")]).toEqual(["4.6", true]);
  });

  it("knows what an unconditional write stored", async () => {
    const { a, k } = await setup();
    await k.load();
    await k.set("dev.online", { val: true, ack: true });
    a.stateWrites = 0;
    await k.put("dev.online", { val: true, ack: true });
    expect(a.stateWrites).toBe(0);
  });

  it("writes the program's value again after someone else wrote the state (a lost command is corrected)", async () => {
    const { a, k } = await setup();
    await k.load();
    await k.put("dev.paused", { val: false, ack: true });
    await a.setState("dev.paused", { val: true, ack: false });
    k.forget(`${NS}.dev.paused`);
    await k.put("dev.paused", { val: false, ack: true });
    expect(a.states.get(`${NS}.dev.paused`)).toMatchObject({ val: false, ack: true });
  });

  it("writes every value again once its object was deleted — js-controller deleted the value too", async () => {
    const { a, k } = await setup();
    await k.load();
    await k.put("dev.online", { val: true, ack: true });
    await k.put("dev.paused", { val: false, ack: true });
    await k.put("devx.online", { val: true, ack: true });
    await a.delObject("dev", { recursive: true });
    k.remove("dev", { recursive: true });
    a.stateWrites = 0;
    await k.put("dev.online", { val: true, ack: true });
    await k.put("dev.paused", { val: false, ack: true });
    await k.put("devx.online", { val: true, ack: true });
    expect(a.stateWrites).toBe(2);
  });

  it("forgets only the object itself without recursive", async () => {
    const { a, k } = await setup();
    await k.load();
    await k.put("dev", { val: 1, ack: true });
    await k.put("dev.online", { val: true, ack: true });
    k.remove(`${NS}.dev`, { recursive: false });
    a.stateWrites = 0;
    await k.put("dev", { val: 1, ack: true });
    await k.put("dev.online", { val: true, ack: true });
    expect(a.stateWrites).toBe(1);
  });

  describe("several writes at once", () => {
    /** A database that needs a moment for the way there and for its answer. */
    const slow = (): {
      k: KnownStates;
      db: Map<string, unknown>;
      writes: unknown[];
      refuse: (times: number) => void;
    } => {
      const db = new Map<string, unknown>();
      const writes: unknown[] = [];
      let refused = 0;
      const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
      const k = new KnownStates({
        namespace: NS,
        getStates: () => Promise.resolve({}),
        setState: async (id, st) => {
          writes.push(st.val);
          await tick();
          if (refused > 0) {
            refused--;
            throw new Error("the database is busy");
          }
          db.set(id, st.val);
          await tick();
        },
      });
      return { k, db, writes, refuse: times => void (refused = times) };
    };
    const step = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const A = { val: "A", ack: true };
    const B = { val: "B", ack: true };

    it("two different values of one moment end with the last one", async () => {
      const { k, db } = slow();
      await k.put("x", A);
      await Promise.all([k.put("x", B), k.put("x", A)]);
      expect([db.get("x"), k.get("x")]).toEqual(["A", "A"]);
    });

    it("writes the value from before a failed write again — the database may hold either", async () => {
      const { k, writes, refuse } = slow();
      await k.put("x", A);
      refuse(1);
      await expect(k.put("x", B)).rejects.toThrow("busy");
      expect(k.get("x")).toBeUndefined();
      await k.put("x", A);
      expect(writes).toEqual(["A", "B", "A"]);
    });

    it("writes a value whose first write fails when the same value comes a second time in that moment", async () => {
      const { k, db, refuse } = slow();
      refuse(1);
      const [first, second] = await Promise.allSettled([k.put("x", A), k.put("x", A)]);
      expect([first.status, second.status]).toEqual(["rejected", "fulfilled"]);
      expect(db.get("x")).toBe("A");
    });

    it("lets a third value wait for the second when the first is through", async () => {
      const { k, db } = slow();
      const first = k.put("x", A);
      const second = k.put("x", B);
      await first;
      await Promise.all([second, k.put("x", A)]);
      expect([db.get("x"), k.get("x")]).toEqual(["A", "A"]);
    });

    it("keeps the order between a compared and an unconditional write", async () => {
      const { k, db } = slow();
      const first = k.put("x", A);
      await step();
      await Promise.all([first, k.set("x", B), k.put("x", A)]);
      expect([db.get("x"), k.get("x")]).toEqual(["A", "A"]);
    });

    it.each<[string, (k: KnownStates) => void]>([
      ["a user's write", k => k.forget(`${NS}.dev.x`)],
      ["the delete of the device", k => k.remove("dev", { recursive: true })],
    ])("remembers nothing of a write %s overtakes before its answer", async (_what, forget) => {
      const { k, writes } = slow();
      const first = k.put("dev.x", A);
      await step();
      forget(k);
      await first;
      await k.put("dev.x", A);
      expect(writes).toEqual(["A", "A"]);
    });

    it("remembers nothing of a write that still waits when its object is deleted", async () => {
      const { k, writes } = slow();
      const both = Promise.all([k.put("dev.x", A), k.put("dev.x", B)]);
      k.remove("dev", { recursive: true });
      await both;
      await k.put("dev.x", B);
      expect(writes).toEqual(["A", "B", "B"]);
    });

    it("forgets at once while nothing is written", async () => {
      const { k } = slow();
      await k.put("dev.x", A);
      k.forget("dev.x");
      expect(k.get("dev.x")).toBeUndefined();
      await k.put("dev.x", A);
      k.remove("dev", { recursive: true });
      expect(k.get("dev.x")).toBeUndefined();
    });

    it("lets writes of different states run side by side and keeps no finished one", async () => {
      const { k, writes, refuse } = slow();
      refuse(1);
      const all = Promise.allSettled([k.put("x", A), k.put("y", B)]);
      expect(writes).toEqual(["A", "B"]);
      await all;
      expect((k as unknown as { turns: Map<string, unknown> }).turns.size).toBe(0);
    });

    it("is idle once every write that waits has gone through", async () => {
      const { k, db } = slow();
      void k.put("x", A);
      void k.put("x", B);
      void k.put("y", A);
      await k.idle();
      expect([db.get("x"), db.get("y")]).toEqual(["B", "A"]);
    });
  });
});
