import type { HttpTimers } from "./http";

/**
 * @param timers the adapter's timers
 * @param ms how long
 * @returns true after the wait, false at once when the adapter refuses a timer — it stops, there is nothing left to wait
 *   for
 */
export function waitFor(timers: HttpTimers, ms: number): Promise<boolean> {
  return new Promise(resolve => {
    if (timers.setTimeout(() => resolve(true), ms) === undefined) {
      resolve(false);
    }
  });
}
