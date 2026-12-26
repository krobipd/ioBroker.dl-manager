// Core decision D-05 (accepted 2026-10-22, amended 2026-11-19 19:41): what is the same for all downloads is set once for
// the whole instance — never per download or per program, except the switch "Also delete the files when removing" of
// D-04. krobi 2026-09-28 22:03: "removing the finished ones from iobroker I would rather make an adapter option, one
// general option for all and done. otherwise you have the same option 1000 times" · 2026-11-19 19:41, on the answer
// that D-05 forbids a setting per program and so does not fit his switch per program: "Yes, but that is my new decision
// now".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { routeState } from "../lib/core/commands";
import { parsePrograms } from "../lib/core/config";
import { forCapabilities, ITEM_DATAPOINTS, PROGRAM_DATAPOINTS } from "../lib/core/datapoints";
import type { DriverDeps, ProgramConfig, ProgramDriver } from "../lib/core/model";
import { emptyForm, formToRow, OFFERED, programForm, type DialogType, type ProgramForm } from "../lib/dm-forms";
import { CATALOG } from "../lib/programs/catalog";
import { findProgram } from "../lib/programs/registry";

// adapter-core's I18n needs a running adapter; the dialog's labels stay their text keys.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

const json = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(process.cwd(), file), "utf8")) as Record<string, unknown>;
const de = json("admin/i18n/de.json");

/** The switch of D-04, as the rule names it. */
const SWITCH = "Beim Entfernen auch die Dateien löschen";

/**
 * @param label a field's label: a text key of the settings page, or a translated text of a dialog
 * @returns its German text
 */
const german = (label: unknown): unknown =>
  de[typeof label === "string" ? label : String((label as { en?: unknown } | undefined)?.en)];

/**
 * @param items the fields of a page
 * @returns every field, also those inside a panel, with its key
 */
function fieldsOf(items: Record<string, Record<string, unknown>>): [string, Record<string, unknown>][] {
  return Object.entries(items).flatMap(([k, f]) => [
    [k, f] as [string, Record<string, unknown>],
    ...(f.items ? fieldsOf(f.items as Record<string, Record<string, unknown>>) : []),
  ]);
}

/** The instance settings page. */
const PAGE = fieldsOf((json("admin/jsonConfig.json").items ?? {}) as Record<string, Record<string, unknown>>);
/** What the instance holds for itself: one value of each setting. */
const SETTINGS = Object.keys(json("io-package.json").native ?? {});
/** The German label of each setting on the settings page. */
const LABELS = new Map(SETTINGS.map(key => [key, german(PAGE.find(([k]) => k === key)?.[1].label)]));
/** The switch of D-04 among the settings. */
const GENERAL = SETTINGS.find(key => LABELS.get(key) === SWITCH);

/**
 * @param type a program of the admin's choice
 * @returns the settings its dialog asks — by key or by the label of the settings page
 */
function askedAt(type: DialogType): string[] {
  const items = (programForm(type, { takenKeys: [] }) as unknown as { items: Record<string, Record<string, unknown>> })
    .items;
  return Object.entries(items).flatMap(([k, f]) => {
    const label = german(f.label);
    const key = SETTINGS.find(s => s === k || (label !== undefined && LABELS.get(s) === label));
    return key ? [key] : [];
  });
}

/**
 * @param type a program of the admin's choice
 * @returns the settings its stored row carries
 */
function storedAt(type: DialogType): string[] {
  const row = formToRow(type, { ...emptyForm(type), name: "x", host: "h" }, "id");
  return Object.keys(row).filter(k => SETTINGS.includes(k));
}

/**
 * @param type a program of the admin's choice
 * @param change the answer that differs from an untouched dialog
 * @returns what the adapter reads from the stored row, without how the program is reached and called
 */
function readBack(type: DialogType, change: Partial<ProgramForm> = {}): Record<string, unknown> {
  const row = formToRow(type, { ...emptyForm(type), name: "x", host: "h", ...change }, "id");
  const [program] = parsePrograms([row], t => {
    const entry = findProgram(t);
    return entry && { ...entry, needs: [] };
  });
  return { ...program, cfg: undefined, entry: undefined };
}

/**
 * @param type a program of the admin's choice
 * @returns the fields of its dialog that choose something else than how this program is reached and called
 */
function chosenAt(type: DialogType): string[] {
  const form = emptyForm(type);
  const { items } = programForm(type, { takenKeys: [] }) as unknown as { items: Record<string, unknown> };
  return (Object.keys(items) as (keyof ProgramForm)[]).filter(key => {
    const now = form[key];
    const other = key === "mode" ? "cloud" : key === "login" ? (now === "key" ? "user" : "key") : `1${String(now)}`;
    const change = { [key]: typeof now === "boolean" ? !now : other };
    return JSON.stringify(readBack(type, change)) !== JSON.stringify(readBack(type));
  });
}

const DEPS: DriverDeps = {
  setTimeout: () => undefined,
  clearTimeout: () => undefined,
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
};
/** The driver of every program, asked nothing. */
const DRIVERS: ReadonlyMap<string, ProgramDriver> = new Map(
  CATALOG.map(({ type }): [string, ProgramDriver] => {
    const texts = { path: "", username: "u", password: "p", apiKey: "k", device: "d", deviceId: "i" };
    const cfg: ProgramConfig = { type, name: type, host: "192.0.2.1", port: 0, https: false, ...texts };
    return [type, findProgram(type)!.create(cfg, DEPS)];
  }),
);

/**
 * @param d a driver
 * @param level the program itself, or each of its downloads
 * @returns the datapoints the user can write there, by id, with a value of each one's type
 */
function writable(d: ProgramDriver, level: "program" | "item"): [string, ioBroker.StateValue][] {
  const table =
    level === "item"
      ? forCapabilities(ITEM_DATAPOINTS, d.capabilities)
      : forCapabilities(PROGRAM_DATAPOINTS, d.capabilities);
  const all: readonly { id: string; type: string; write?: boolean }[] = [
    ...table,
    ...d.extras.filter(e => e.level === level),
  ];
  return all.filter(x => x.write).map(x => [x.id, x.type === "boolean" ? true : x.type === "number" ? 1 : "text"]);
}

describe("D-05 what is the same for all downloads is set once for the whole instance", () => {
  it("asks every setting of the settings page there once", () => {
    for (const key of SETTINGS.filter(s => PAGE.some(([k]) => k === s))) {
      expect(PAGE.filter(([k]) => k === key).length, key).toBe(1);
    }
  });

  it("sets none of the instance's settings per download", () => {
    const labels = [...LABELS.values()];
    for (const d of ITEM_DATAPOINTS) {
      expect(SETTINGS, d.id).not.toContain(d.id);
      expect(labels, d.id).not.toContain(de[d.nameKey]);
    }
  });

  it("sets none of the instance's settings per program — but the switch of D-04", () => {
    for (const p of OFFERED) {
      expect(
        askedAt(p.type).filter(k => k !== GENERAL),
        `${p.type} dialog`,
      ).toEqual([]);
      expect(
        storedAt(p.type).filter(k => k !== GENERAL),
        `${p.type} row`,
      ).toEqual([]);
    }
  });

  it("asks at a program nothing for its downloads — only how this program is reached, whether it is asked, and the switch of D-04", () => {
    for (const p of OFFERED) {
      expect(
        chosenAt(p.type).filter(k => k !== "enabled" && k !== GENERAL),
        p.type,
      ).toEqual([]);
    }
  });

  it("lets the user set at a download or a program only what acts on this download or this program", () => {
    for (const [type, driver] of DRIVERS) {
      const target = { capabilities: driver.capabilities, extras: driver.extras, itemKey: () => "this one" };
      for (const [dp, value] of writable(driver, "program")) {
        // a command to this program; what the adapter kept for itself would send none
        expect(
          routeState(`dev.${dp}`, value, () => target),
          `${type} ${dp}`,
        ).toMatchObject({ kind: "command", program: "dev" });
      }
      for (const [dp, value] of writable(driver, "item")) {
        expect(
          routeState(`dev.downloads.1.${dp}`, value, () => target),
          `${type} downloads.*.${dp}`,
        ).toMatchObject({ kind: "command", program: "dev", cmd: { key: "this one" } });
      }
    }
  });
});
