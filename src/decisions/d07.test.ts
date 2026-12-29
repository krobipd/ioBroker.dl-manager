// Core decision D-07 (accepted 2026-10-22): programs are set up as device-manager cards like in the yamaha adapter, not
// in a table; each dialog shows only the fields of its program; the same program may be added any number of times, only
// never twice with the same configuration — the same address, or the same My.JDownloader account with the same instance.
// krobi 2026-09-29 18:14: "I don't like the admin at all … creating with a table is horrible" · 18:19: "the design should
// allow adding any number of services any number of times, as long as the config is not the same — you could have 2
// jdownloaders (e.g. one my.jdownloader somewhere at a friend's and a local one)" · 18:23: "for the card design I would
// rather take the yamaha adapter" · 18:35 on the clickable preview: "of course, really cool, please definitely build it".
// What "like in the yamaha adapter" means, read in its src/device-management.ts: a button in the device manager adds a
// device through a dialog (`getInstanceInfo`), every device is one card with its icon and its connection status
// (`toDeviceInfo`), and each card has a button to edit and one to delete its device (`actions: [edit, del]`).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { parsePrograms } from "../lib/core/config";
import type { ProgramConfig } from "../lib/core/model";
import { DlDeviceManagement, type DmHost } from "../lib/device-management";
import { dialogType, OFFERED, programForm, type DialogType } from "../lib/dm-forms";
import { CATALOG } from "../lib/programs/catalog";
import { findProgram } from "../lib/programs/registry";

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
// no program stands behind the drivers of this guard: every request is refused, and nothing else is sent
vi.mock("../lib/core/http", async original => ({
  ...(await original<object>()),
  HttpClient: class {
    request(): Promise<never> {
      return Promise.reject(new Error("no network"));
    }
    clearCookies(): void {}
    close(): void {}
  },
}));
vi.mock("../lib/programs/aria2/client", async original => ({
  ...(await original<object>()),
  nodeSocket: () => ({ addEventListener: () => undefined, close: () => undefined }),
}));

type Row = Record<string, unknown>;
type Items = Record<string, { type?: string; hidden?: string | boolean; options?: { value: string }[] }>;

/** The JDownloader instances every My.JDownloader account of this guard has. */
const INSTANCES = [
  { id: "aaaa1111", name: "Cellar" },
  { id: "bbbb2222", name: "Office" },
];

/** A card as the device manager hands it over. */
interface Card {
  id: string;
  icon?: unknown;
  status?: Status | Status[];
  actions: { handler: (id: string, ctx: unknown) => Promise<unknown> }[];
}
/** What a card says about its device. */
type Status = { connection?: unknown } | string;

/** The device manager on stored program rows. */
interface Cards {
  /** @returns the cards it shows */
  shown(): Promise<Card[]>;
  /**
   * Adds a program as the user does: the program, its dialog, and the JDownloader instance where it is asked.
   *
   * @returns how many dialogs the button opened
   */
  add(type: string, answer: Row, installation?: string): Promise<number>;
  /**
   * Presses the n-th button of the first card, or of the one of a program's name, and answers the dialog it opens and
   * the question for the JDownloader instance.
   */
  press(n: number, answer: Row, of?: { name: string; installation: string }): Promise<void>;
  /** @returns the stored rows */
  stored(): Row[];
}

/**
 * @param rows the stored program rows
 * @returns the device manager on them
 */
function cards(rows: Row[] = []): Cards {
  let stored = structuredClone(rows);
  let paired = 0;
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
    pairFreebox: () => Promise.resolve({ token: `app token ${++paired}` }),
    icon: type => `icon of ${type}`,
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
  const shown = async (): Promise<Card[]> => {
    const list: Card[] = [];
    await dm.loadDevices({ addDevice: card => list.push(card as Card) });
    return list;
  };
  /**
   * @param showForm answers a dialog
   * @returns what a button gets to talk to the user
   */
  const ctx = (showForm: (schema: { items: Items }) => unknown): unknown => ({
    showForm: (schema: { items: Items }) => Promise.resolve(showForm(schema)),
    showMessage: () => Promise.resolve(),
    showConfirmation: () => Promise.resolve(true),
    openProgress: () => Promise.resolve({ update: () => Promise.resolve(), close: () => Promise.resolve() }),
  });
  /**
   * @param items a dialog
   * @param installation a JDownloader instance
   * @returns the answer that chooses it, undefined where the dialog does not offer it
   */
  const chosen = (items: Items, installation: string | undefined): Row | undefined => {
    const [key] = Object.entries(items).find(([, i]) => i.options?.some(o => o.value === installation)) ?? [];
    return key === undefined ? undefined : { [key]: installation };
  };
  return {
    stored: () => stored,
    shown,
    press: async (n, answer, of) => {
      const at = of ? stored.findIndex(r => r.name === of.name) : 0;
      const card = (await shown())[at];
      await card.actions[n].handler(
        card.id,
        ctx(({ items }) => chosen(items, of?.installation) ?? answer),
      );
    },
    add: async (type, answer, installation) => {
      const answers: ((items: Items) => unknown)[] = [
        () => ({ type }),
        () => answer,
        // a list without the instance leaves nothing to choose
        items => chosen(items, installation),
      ];
      let dialogs = 0;
      await dm.getInstanceInfo().actions[0]?.handler(
        ctx(schema => {
          dialogs++;
          return answers.shift()?.(schema.items);
        }),
      );
      return dialogs;
    },
  };
}

/** What a user fills in at any program — a program's dialog takes what it asks for. */
const FILLED: Row = { username: "me@example.com", password: "pw", apiKey: "key", enabled: true };

/** The fields of a program that say how it is reached. */
const REACHED = ["host", "port", "https", "path", "username", "password", "apiKey"];
/** The parts of a dialog that ask nothing. */
const NO_QUESTION = ["infoBox", "staticText", "header", "divider"];

/**
 * @param item a field of a dialog
 * @param data what the dialog holds
 * @returns whether the admin shows it then
 */
const isShown = (item: Items[string], data: Row): boolean =>
  !(typeof item.hidden === "string"
    ? (new Function("data", `return ${item.hidden}`) as (d: Row) => unknown)(data)
    : item.hidden);

/**
 * @param items a program's dialog
 * @returns every position of its choices and switches, all of them on or off together with each other one
 */
function waysOf(items: Items): Row[] {
  let ways: Row[] = [{}];
  for (const [key, item] of Object.entries(items)) {
    const values: unknown[] = item.type === "checkbox" ? [false, true] : (item.options?.map(o => o.value) ?? []);
    if (values.length) {
      ways = ways.flatMap(way => values.map(value => ({ ...way, [key]: value })));
    }
  }
  return ways;
}

/** Lets everything under way end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

/**
 * @param row a stored program row
 * @returns the program as the adapter reads it from this row: how it is reached, and everything besides — without the
 *   JDownloader instance, which a list after the dialog asks for
 */
function readOf(row: Row): { cfg: ProgramConfig; besides: unknown } {
  const [{ cfg, ...rest }] = parsePrograms([row], findProgram);
  const apart = [...REACHED, "device", "deviceId"];
  return { cfg, besides: [rest, Object.entries(cfg).filter(([field]) => !apart.includes(field))] };
}

/**
 * @param cfg a program
 * @returns the fields its driver reads of it until its first request is out — some take the login only then
 */
async function usedBy(cfg: ProgramConfig): Promise<Set<string>> {
  const used = new Set<string>();
  const noted = new Proxy(cfg, {
    get: (of, field) => {
      used.add(String(field));
      return Reflect.get(of, field) as unknown;
    },
  });
  const quiet = (): undefined => undefined;
  const deps = { log: { debug: quiet, info: quiet, warn: quiet }, setTimeout: quiet, clearTimeout: quiet };
  const driver = findProgram(cfg.type)?.create(noted, deps);
  need(driver, `no driver for ${cfg.type}`);
  // nothing answers it, and what it makes of that is none of this rule
  void driver.poll().catch(quiet);
  await settle();
  await driver.close();
  return used;
}

/** The programs whose dialog reaches them through an account with their maker too. */
const BY_ACCOUNT = CATALOG.filter(p => p.login === "account").map(p => dialogType({ type: p.type }));
/** A second program beside a first one of the same type: what its card answers other than the first, and what comes of it. */
interface Pair {
  name: string;
  /** Both are reached through an account. */
  account?: true;
  other: Row;
  installation?: string;
  taken: boolean;
}
const PAIRS: readonly Pair[] = [
  { name: "the same address", other: {}, taken: false },
  {
    name: "the same address with another login",
    other: { username: "you@example.com", password: "other", apiKey: "another key" },
    taken: false,
  },
  { name: "the same host with another port", other: { port: "7777" }, taken: true },
  { name: "another host", other: { host: "pc" }, taken: true },
  { name: "the same account, the same installation", account: true, other: {}, taken: false },
  { name: "the same account, another installation", account: true, other: {}, installation: "bbbb2222", taken: true },
  {
    name: "another account, the same installation",
    account: true,
    other: { username: "friend@example.com" },
    taken: true,
  },
];

/**
 * @param type a program
 * @returns the number of the button on its card that changes the program — told apart by what it does
 */
async function editButton(type: DialogType): Promise<number> {
  const own = cards();
  const answer: Row = { ...FILLED, name: "old", host: "nas" };
  await own.add(type, answer);
  const [card] = await own.shown();
  for (const n of card?.actions.keys() ?? []) {
    const one = cards(own.stored());
    await one.press(n, { ...answer, name: "new" });
    if (one.stored()[0]?.name === "new") {
      return n;
    }
  }
  return expect.fail(`no button on the card of ${type} changes it`);
}

describe(
  "D-07 programs as device-manager cards, any number of them, twice only with another configuration",
  { timeout: 60_000 },
  () => {
    it("shows every program as one card with its icon and its connection status, like yamaha", async () => {
      for (const { type, login } of CATALOG) {
        const row = {
          id: `${type}-nas`,
          enabled: true,
          type,
          name: `my ${type}`,
          ...(login === "account"
            ? { username: "me@example.com", password: "pw", device: "Cellar", deviceId: "aaaa1111" }
            : { host: "nas", username: "u", password: "pw", apiKey: "key" }),
        };
        const shown = await cards([row]).shown();
        expect(shown, type).toHaveLength(1);
        expect(shown[0].icon, `${type}: the icon`).toBeTruthy();
        expect(
          [shown[0].status ?? []].flat().filter(s => typeof s === "object" && s.connection),
          `${type}: the connection status`,
        ).not.toEqual([]);
      }
    });

    it("sets programs up in the device manager of the settings page, not in a table", () => {
      // every element of the page, also those inside another one
      const elements = (node: unknown): Row[] =>
        node && typeof node === "object" ? [node as Row, ...Object.values(node).flatMap(elements)] : [];
      const page = elements(JSON.parse(readFileSync(join(process.cwd(), "admin/jsonConfig.json"), "utf8")));
      expect(page.map(e => e.type)).toContain("deviceManager");
      // a table that holds something else is none of this rule
      const ofPrograms = page
        .filter(e => e.type === "table")
        .filter(e => elements(e.items).some(c => (REACHED as unknown[]).includes(c.attr)));
      expect(ofPrograms).toEqual([]);
    });

    it("adds every program with a button and a dialog, edits and deletes it on its card, like yamaha", async () => {
      for (const { type } of OFFERED) {
        const own = cards();
        expect(await own.add(type, { ...FILLED, name: "new", host: "nas" }), `${type}: dialogs`).toBeGreaterThan(0);
        expect(
          own.stored().map(r => r.name),
          `${type} added`,
        ).toEqual(["new"]);
        // each button on the program as it was added, told apart by what it does
        const left: unknown[][] = [];
        for (const card of await own.shown()) {
          for (const n of card.actions.keys()) {
            const one = cards(own.stored());
            await one.press(n, { ...FILLED, name: "renamed", host: "nas" });
            left.push(one.stored().map(r => r.name));
          }
        }
        expect(left, `${type} changed`).toContainEqual(["renamed"]);
        expect(left, `${type} deleted`).toContainEqual([]);
      }
    });

    it.each(OFFERED)("asks in the dialog of $type only the fields of this program", async ({ type }) => {
      const { items } = programForm(type, { takenKeys: [] }) as unknown as { items: Items };
      const edit = await editButton(type);
      // a card that is filled in throughout, so every field has something to change
      const filled: Row = { ...FILLED, name: "mine", host: "nas", port: "7000", path: "/own", advanced: true };
      const after = async (data: Row): Promise<ReturnType<typeof readOf>> => {
        const own = cards();
        await own.add(type, { ...filled, needLogin: true }, INSTANCES[0].id);
        expect(own.stored(), `${type} added`).toHaveLength(1);
        await own.press(edit, { ...filled, ...data }, { name: "mine", installation: INSTANCES[0].id });
        return readOf(own.stored()[0]);
      };
      const does = new Set<string>();
      const asked = new Set<string>();
      for (const way of waysOf(items)) {
        const data = { ...filled, ...way };
        const now = await after(data);
        const used = await usedBy(now.cfg);
        const layout = (d: Row): boolean[] => Object.values(items).map(item => isShown(item, d));
        for (const [field, item] of Object.entries(items)) {
          if (NO_QUESTION.includes(item.type ?? "") || !isShown(item, data)) {
            continue;
          }
          asked.add(field);
          const old = data[field as keyof typeof data];
          const other =
            item.options?.find(o => o.value !== old)?.value ??
            (item.type === "checkbox"
              ? old !== true
              : field === "username"
                ? "you@example.com"
                : field === "port"
                  ? "7"
                  : "x");
          const changed = { ...data, [field]: other };
          const then = await after(changed);
          const reached = (of: ProgramConfig, by: string): unknown => of[by as keyof ProgramConfig];
          if (
            // another answer opens other fields,
            !isDeepStrictEqual(layout(data), layout(changed)) ||
            // or the adapter reads another program besides how it is reached,
            !isDeepStrictEqual(now.besides, then.besides) ||
            // or it reaches the program in another way — with something this program's driver uses, not only stored
            REACHED.some(by => used.has(by) && reached(now.cfg, by) !== reached(then.cfg, by))
          ) {
            does.add(field);
          }
        }
      }
      need(asked.size > 0, `the dialog of ${type} asks nothing`);
      expect([...asked].filter(field => !does.has(field))).toEqual([]);
    });

    it("takes the same program any number of times, each with another configuration", async () => {
      for (const { type } of OFFERED) {
        const own = cards();
        for (const host of ["nas", "pc", "cellar"]) {
          // another address, and another account where a program is reached through one
          const answer = { ...FILLED, name: `${type} ${host}`, host, username: `${host}@example.com` };
          await own.add(type, answer, INSTANCES[0].id);
        }
        expect(own.stored(), type).toHaveLength(3);
        expect(await own.shown(), type).toHaveLength(3);
      }
    });

    it.each(OFFERED)(
      "takes $type a second time only at another address or with another account or installation",
      async ({ type }) => {
        const edit = await editButton(type);
        for (const { name, account, other, installation = INSTANCES[0].id, taken } of PAIRS) {
          if (account && !BY_ACCOUNT.includes(type)) {
            continue;
          }
          const first: Row = {
            ...FILLED,
            name: "first",
            host: "nas",
            needLogin: true,
            ...(account ? { mode: "cloud" } : {}),
          };
          const second: Row = { ...first, name: "second", ...other };
          const names = (of: Cards): unknown[] => of.stored().map(r => r.name);
          // added beside the first one
          const adding = cards();
          await adding.add(type, first, INSTANCES[0].id);
          expect(names(adding), `${type} added`).toEqual(["first"]);
          await adding.add(type, second, installation);
          expect(names(adding), `${type}, added: ${name}`).toEqual(taken ? ["first", "second"] : ["first"]);
          // or a second card changed to it
          const editing = cards();
          await editing.add(type, first, INSTANCES[0].id);
          await editing.add(
            type,
            { ...first, name: "elsewhere", host: "cellar", username: "elsewhere@example.com" },
            INSTANCES[0].id,
          );
          expect(names(editing), `${type}, at another address`).toEqual(["first", "elsewhere"]);
          await editing.press(edit, second, { name: "elsewhere", installation });
          expect(names(editing), `${type}, changed: ${name}`).toEqual(["first", taken ? "second" : "elsewhere"]);
        }
      },
    );
  },
);
