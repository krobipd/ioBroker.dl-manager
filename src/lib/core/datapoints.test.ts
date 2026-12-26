import { describe, expect, it, vi } from "vitest";
import { CATALOG } from "../programs/catalog";
import { findProgram } from "../programs/registry";
import { ITEM_DATAPOINTS, PROGRAM_DATAPOINTS } from "./datapoints";
import type { DriverDeps, ProgramConfig } from "./model";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

const CFG: ProgramConfig = {
  type: "",
  name: "test",
  host: "nas",
  port: 0,
  https: false,
  path: "",
  username: "u",
  password: "pw",
  apiKey: "key",
  device: "Cellar",
  deviceId: "aaaa1111",
};
const quiet = (): void => undefined;
const DEPS = {
  setTimeout: quiet,
  clearTimeout: quiet,
  log: { debug: quiet, info: quiet, warn: quiet },
} as unknown as DriverDeps;

describe("datapoints", () => {
  it("has `paused` as a switch of every program with a pause: true pauses all, false resumes all", () => {
    const paused = PROGRAM_DATAPOINTS.find(d => d.id === "paused");
    expect(paused).toMatchObject({ type: "boolean", role: "switch", write: true, capability: "globalPause" });
    expect(paused?.command?.(true, "")).toEqual({ kind: "pauseAll" });
    expect(paused?.command?.(false, "")).toEqual({ kind: "resumeAll" });
  });

  it("keeps the last values in the channel last, none of them flat", () => {
    const ids = PROGRAM_DATAPOINTS.map(d => d.id);
    expect(ids.filter(id => /^last/.test(id))).toEqual([
      "last.finished",
      "last.finishedTime",
      "last.failed",
      "last.failedTime",
    ]);
  });

  it("holds one value in each datapoint, no list and no JSON — the drivers' own ones too", () => {
    const own = CATALOG.flatMap(({ type }) => findProgram(type)!.create({ ...CFG, type }, DEPS).extras);
    expect(own.length).toBeGreaterThan(0);
    for (const d of [...PROGRAM_DATAPOINTS, ...ITEM_DATAPOINTS, ...own]) {
      expect(["string", "number", "boolean"], d.id).toContain(d.type);
      expect(d.role, d.id).not.toMatch(/^(json|list)/);
    }
  });
});
