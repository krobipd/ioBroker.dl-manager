// Core decision D-07 (accepted 2026-10-22): programs are set up as device-manager cards like in the yamaha adapter, not
// in a table; each dialog shows only the fields of its program; the same program may be added any number of times, only
// never twice with the same configuration — the same address, or the same My.JDownloader account with the same instance.
// krobi 2026-09-29 18:14: "I don't like the admin at all … creating with a table is horrible" · 18:19: "the design should
// allow adding any number of services any number of times, as long as the config is not the same — you could have 2
// jdownloaders (e.g. one my.jdownloader somewhere at a friend's and a local one)" · 18:23: "for the card design I would
// rather take the yamaha adapter" · 18:35 on the clickable preview: "of course, really cool, please definitely build it".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { sameProgram } from "../lib/core/config";
import type { ProgramConfig } from "../lib/core/model";
import { DlDeviceManagement, type DmHost } from "../lib/device-management";
import { emptyForm, formFromData, formToRow, OFFERED, programForm, type DialogType } from "../lib/dm-forms";
import { CATALOG } from "../lib/programs/catalog";

/**
 * A precondition of this guard — it throws when the guard cannot run, it asserts nothing of the rule.
 *
 * @param ok what has to hold for the guard to run
 * @param what what is missing otherwise
 */
function need(ok: unknown, what: string): asserts ok {
  if (!ok) {
    throw new Error(`the guard cannot run: ${what}`);
  }
}

// adapter-core's I18n needs a running adapter; a text is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

type Row = Record<string, unknown>;
type Items = Record<string, { type?: string; options?: { value: string }[] }>;

/** The JDownloader instances every My.JDownloader account of this guard has. */
const INSTANCES = [
  { id: "aaaa1111", name: "Cellar" },
  { id: "bbbb2222", name: "Office" },
];

/** The device manager on stored program rows. */
interface Cards {
  /** @returns the cards it shows */
  shown(): Promise<{ id: string; name: string }[]>;
  /** Adds a program as the user does: the program, its dialog, and the JDownloader instance where it is asked. */
  add(type: string, answer: Row, installation?: string): Promise<void>;
  /** @returns the stored rows */
  stored(): Row[];
}

/**
 * @param rows the stored program rows
 * @returns the device manager on them
 */
function cards(rows: Row[] = []): Cards {
  let stored = structuredClone(rows);
  const host: DmHost = {
    readRows: () => Promise.resolve(structuredClone(stored)),
    updateRows: change => {
      stored = structuredClone(change(structuredClone(stored)) ?? stored);
      return Promise.resolve();
    },
    hasObject: () => Promise.resolve(false),
    readState: () => Promise.resolve(undefined),
    test: () => Promise.resolve({ ok: true, version: "1" }),
    listJdDevices: () => Promise.resolve(structuredClone(INSTANCES)),
    pairFreebox: () => Promise.resolve({ token: "app-token" }),
    icon: () => undefined,
    iobHost: () => "iobhost",
  };
  const adapter = {
    namespace: "dl-manager.0",
    on: () => undefined,
    log: { error: () => undefined, warn: () => undefined, info: () => undefined, debug: () => undefined },
    setTimeout: () => undefined,
  };
  const dm = new DlDeviceManagement(adapter as never, host) as unknown as {
    loadDevices(ctx: { addDevice: (card: unknown) => void }): Promise<void>;
    getInstanceInfo(): { actions: { handler: (ctx: unknown) => Promise<unknown> }[] };
  };
  return {
    stored: () => stored,
    shown: async () => {
      const list: { id: string; name: string }[] = [];
      await dm.loadDevices({ addDevice: card => list.push(card as { id: string; name: string }) });
      return list;
    },
    add: async (type, answer, installation) => {
      const answers: ((items: Items) => unknown)[] = [
        () => ({ type }),
        () => answer,
        // a list without the instance leaves nothing to choose
        items => {
          const [key, pick] = Object.entries(items).find(([, i]) => i.options) ?? [];
          return key && pick?.options?.some(o => o.value === installation) ? { [key]: installation } : undefined;
        },
      ];
      await dm.getInstanceInfo().actions[0].handler({
        showForm: (schema: { items: Items }) => Promise.resolve(answers.shift()?.(schema.items)),
        showMessage: () => Promise.resolve(),
        openProgress: () => Promise.resolve({ update: () => Promise.resolve(), close: () => Promise.resolve() }),
      });
    },
  };
}

/** What a user fills in at any program — a program's dialog takes what it asks for. */
const FILLED: Row = { username: "me@example.com", password: "pw", apiKey: "key", enabled: true };

const target = (cfg: Partial<ProgramConfig>): ProgramConfig => ({
  type: "qbittorrent",
  name: "guard",
  host: "",
  port: 0,
  https: false,
  path: "",
  username: "",
  password: "",
  apiKey: "",
  device: "",
  deviceId: "",
  ...cfg,
});

describe("D-07 programs as device-manager cards, any number of them, twice only with another configuration", () => {
  it("shows every program as a card of the device manager", async () => {
    const rows = CATALOG.map(({ type, login }) => ({
      id: `${type}-nas`,
      enabled: true,
      type,
      name: `my ${type}`,
      ...(login === "account"
        ? { username: "me@example.com", password: "pw", device: "Cellar", deviceId: "aaaa1111" }
        : { host: "nas", username: "u", password: "pw", apiKey: "key" }),
    }));
    expect((await cards(rows).shown()).map(c => c.name).sort()).toEqual(rows.map(r => r.name).sort());
  });

  it("sets programs up in the device manager of the settings page, not in a table", () => {
    const types = (node: unknown): string[] =>
      node && typeof node === "object"
        ? [
            ...(typeof (node as { type?: unknown }).type === "string" ? [(node as { type: string }).type] : []),
            ...Object.values(node).flatMap(types),
          ]
        : [];
    const used = types(JSON.parse(readFileSync(join(process.cwd(), "admin/jsonConfig.json"), "utf8")));
    expect(used).toContain("deviceManager");
    expect(used.filter(t => /^(table|accordion)$/.test(t))).toEqual([]);
  });

  /** Every field of a stored program that says how it is reached. */
  const REACHED = ["host", "port", "https", "path", "username", "password", "apiKey"] as const;

  /**
   * @param type a program's dialog
   * @returns the fields that say how the program is reached and that some answer of its dialog stores
   */
  function storedFields(type: DialogType): string[] {
    const row = (data: Row): Row => formToRow(type, formFromData(data, emptyForm(type)), "guard");
    const ways: Row[] = (["local", "cloud"] as const).flatMap(mode =>
      (["user", "key"] as const).flatMap(login => [true, false].map(needLogin => ({ mode, login, needLogin }))),
    );
    const now = emptyForm(type) as unknown as Row;
    return REACHED.filter(field =>
      ways.some(way => {
        const other = typeof now[field] === "boolean" ? !now[field] : "7";
        return !isDeepStrictEqual(row(way), row({ ...way, [field]: other }));
      }),
    );
  }

  for (const { type, login } of OFFERED) {
    it(`asks in the dialog of ${type} only the fields of this program`, () => {
      const items = (programForm(type, { takenKeys: [] }) as unknown as { items: Row }).items;
      const asked = REACHED.filter(field => field in items);
      // an app token the program hands out itself is no field of the user's
      const own = storedFields(type).filter(field => !(login === "pairing" && field === "apiKey"));
      need(own.length > 0, `${type} stores nothing its dialog asks`);
      expect([...asked].sort()).toEqual([...own].sort());
    });
  }

  it("takes the same program any number of times, each with another configuration", async () => {
    for (const { type, login } of OFFERED) {
      need(login !== "account", `${type} has no address`);
      const own = cards();
      for (const host of ["nas", "pc", "cellar"]) {
        await own.add(type, { ...FILLED, name: `${type} ${host}`, host });
      }
      expect(own.stored(), type).toHaveLength(3);
      expect(await own.shown(), type).toHaveLength(3);
    }
  });

  it("takes no program twice at the same address", async () => {
    for (const { type } of OFFERED) {
      const own = cards();
      await own.add(type, { ...FILLED, name: "first", host: "nas" });
      need(own.stored().length === 1, `${type} was not added`);
      await own.add(type, { ...FILLED, name: "second", host: "nas" });
      expect(
        own.stored().map(r => r.name),
        type,
      ).toEqual(["first"]);
    }
  });

  it("takes no JDownloader instance of one My.JDownloader account twice, another instance and another account yes", async () => {
    const own = cards();
    const answer = (name: string, username = "me@example.com"): Row => ({ ...FILLED, name, username, mode: "cloud" });
    await own.add("jdownloader", answer("cellar"), "aaaa1111");
    need(own.stored().length === 1, "the account's first instance was not added");
    await own.add("jdownloader", answer("cellar again"), "aaaa1111");
    expect(own.stored().map(r => r.name)).toEqual(["cellar"]);
    await own.add("jdownloader", answer("office"), "bbbb2222");
    await own.add("jdownloader", answer("a friend's", "friend@example.com"), "aaaa1111");
    expect(own.stored().map(r => r.name)).toEqual(["cellar", "office", "a friend's"]);
  });

  it("means by the same configuration the same address, or the same account with the same instance", () => {
    const nas = target({ host: "nas", port: 8080 });
    expect(sameProgram(nas, target({ host: "nas", port: 8080 }))).toBe(true);
    expect(sameProgram(nas, target({ host: "pc", port: 8080 }))).toBe(false);
    expect(sameProgram(nas, target({ host: "nas", port: 9090 }))).toBe(false);
    const cloud = (username: string, device: string): ProgramConfig =>
      target({ type: "jdownloader-cloud", username, device });
    const mine = cloud("me@example.com", "Cellar");
    expect(sameProgram(mine, cloud("me@example.com", "Cellar"))).toBe(true);
    expect(sameProgram(mine, cloud("me@example.com", "Office"))).toBe(false);
    expect(sameProgram(mine, cloud("friend@example.com", "Cellar"))).toBe(false);
  });
});
