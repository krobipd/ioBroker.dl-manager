/**
 * The ids of the moves that are not complete in this run (`datapoint-move.ts`: an open one, or one that threw). Parts of
 * a device can stand under the old and the new id at once and only the next start puts them together, so until then no
 * device is made, moved or deleted under either. The program goes on under the old id: dl-manager moves one device at a
 * time, never several in a ring, so the block needs no place in between and an open device always lives there.
 */
export class HeldIds {
  private readonly ids = new Set<string>();

  /** @param ids the own ids a move touches */
  public add(...ids: string[]): void {
    ids.forEach(id => this.ids.add(id));
  }

  /**
   * @param deviceId a device or datapoint id
   * @returns whether a move touches it or a datapoint below it — then it stays as it is
   */
  public has(deviceId: string): boolean {
    return [...this.ids].some(id => id === deviceId || id.startsWith(`${deviceId}.`));
  }
}
