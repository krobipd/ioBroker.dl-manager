import { waitFor } from "./wait";

describe("waitFor", () => {
  it("waits through the adapter's timer", async () => {
    let fire: (() => void) | undefined;
    let asked = 0;
    const timers = {
      setTimeout: (cb: () => void, ms: number): ioBroker.Timeout => {
        fire = cb;
        asked = ms;
        return 1 as unknown as ioBroker.Timeout;
      },
      clearTimeout: (): void => undefined,
    };
    let answer: boolean | undefined;
    const wait = waitFor(timers, 1_500).then(v => (answer = v));
    await Promise.resolve();
    expect([asked, answer]).toEqual([1_500, undefined]);
    fire?.();
    await wait;
    expect(answer).toBe(true);
  });

  it("ends at once when the adapter refuses a timer because it stops", async () => {
    expect(await waitFor({ setTimeout: () => undefined, clearTimeout: () => undefined }, 1_500)).toBe(false);
  });
});
