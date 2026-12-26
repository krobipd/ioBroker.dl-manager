// Core decision D-03 (accepted 2026-10-22, since 2026-11-20 a consequence of D-13 for every program): where a program
// is reached locally or through an account with its maker, its dialog switches between the two ways and asks only the
// fields of the chosen way; through an account the user picks the program's installation from the account's list.
// krobi 2026-09-28 21:52: "if possible build in both ways, local and cloud access" · 2026-09-29 18:14: "a really
// modern, nice setup that offers only the options the service has — e.g. for jdownloader a toggle for my.jdownloader
// or local, and it asks the data depending on that" · 18:21: "when you choose my.jdownloader there is a dropdown which
// server you want to have there" · 2026-11-20 18:38, on whether other downloaders' accounts get the same: "of course
// every downloader, what else". Every program of the catalog with an account way is checked; today that is
// My.JDownloader.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { DlDeviceManagement, type DmHost } from "../lib/device-management";
import {
  dialogType,
  emptyForm,
  formFromData,
  formToRow,
  programForm,
  storedType,
  type DialogType,
} from "../lib/dm-forms";
import { CATALOG, type ProgramInfo } from "../lib/programs/catalog";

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

type Items = Record<string, { hidden?: string; options?: { value: string }[] }>;
const itemsOf = (schema: unknown): Items => (schema as { items: Items }).items;
/**
 * @param expr a dialog expression
 * @param data the dialog data
 * @returns what the admin computes for it
 */
const run = (expr: string | undefined, data: Record<string, unknown>): unknown =>
  expr === undefined ? false : (new Function("data", `return ${expr}`) as (d: unknown) => unknown)(data);

/** A program the catalog reaches both ways: its local entry, its account entry (same product) and its dialog. */
interface BothWays {
  local: ProgramInfo;
  account: ProgramInfo;
  dialog: DialogType;
}
const BOTH: BothWays[] = CATALOG.filter(p => p.login === "account").flatMap(account => {
  const local = CATALOG.find(p => p.label === account.label && p.login !== "account");
  const dialog = local && dialogType({ type: local.type });
  return local && dialog ? [{ local, account, dialog }] : [];
});

/** The dialog field whose choices store the two ways, and the choice of each way. */
interface WaySwitch {
  key: string;
  choices: string[];
  local: string;
  account: string;
}
/**
 * @param program the program reached both ways
 * @returns the switch between the two ways in its dialog, undefined when the dialog has none
 */
function waySwitch(program: BothWays): WaySwitch | undefined {
  for (const [key, item] of Object.entries(itemsOf(programForm(program.dialog, { takenKeys: [] })))) {
    const choices = item.options?.map(o => o.value) ?? [];
    const stores = (choice: string): string => storedType(program.dialog, { [key]: choice } as never);
    const local = choices.find(c => stores(c) === program.local.type);
    const account = choices.find(c => stores(c) === program.account.type);
    if (local !== undefined && account !== undefined) {
      return { key, choices, local, account };
    }
  }
  return undefined;
}

/**
 * @param program the program reached both ways
 * @param answer the dialog's answer
 * @param field a field of the dialog
 * @returns whether another value in the field stores another program
 */
function stores(program: BothWays, answer: Record<string, unknown>, field: string): boolean {
  const row = (data: Record<string, unknown>): unknown =>
    formToRow(program.dialog, formFromData(data, emptyForm(program.dialog)), "guard");
  const now = (emptyForm(program.dialog) as unknown as Record<string, unknown>)[field];
  return !isDeepStrictEqual(row(answer), row({ ...answer, [field]: typeof now === "boolean" ? !now : "7" }));
}

describe("D-03 a program reached locally or through an account", () => {
  it("has one dialog that switches between the two ways", () => {
    need(BOTH.length > 0, "no program of the catalog has an account way and a local one");
    for (const program of BOTH) {
      const sw = waySwitch(program);
      expect(sw, `${program.local.type}: a switch whose choices store the two ways`).toBeDefined();
      expect(sw?.choices, program.local.type).toHaveLength(2);
    }
  });

  it("asks only the fields of the chosen way", () => {
    need(BOTH.length > 0, "no program of the catalog has an account way and a local one");
    for (const program of BOTH) {
      const sw = waySwitch(program);
      expect(sw, `${program.local.type}: a switch whose choices store the two ways`).toBeDefined();
      const items = itemsOf(programForm(program.dialog, { takenKeys: [] }));
      // the rarer fields stand behind a switch of their own — open, so only the way decides
      const local = { [sw!.key]: sw!.local, advanced: true };
      const account = { [sw!.key]: sw!.account, advanced: true };
      let own = 0;
      for (const [field, item] of Object.entries(items).filter(([key]) => key !== sw!.key)) {
        const [ofLocal, ofAccount] = [stores(program, local, field), stores(program, account, field)];
        if (ofLocal === ofAccount) {
          continue;
        }
        own++;
        expect(!run(item.hidden, local), `${field}, reached locally`).toBe(ofLocal);
        expect(!run(item.hidden, account), `${field}, reached through the account`).toBe(ofAccount);
      }
      need(own > 0, `no field of ${program.local.type} belongs to one way alone`);
    }
  });

  it("lets the user pick the program's installation from the account's list and stores the chosen one", async () => {
    need(BOTH.length > 0, "no program of the catalog has an account way and a local one");
    for (const program of BOTH) {
      let stored: Record<string, unknown>[] = [];
      // each account has a list of its own
      const lists: Record<string, { id: string; name: string }[]> = {
        "me@example.com": [
          { id: "aaaa1111", name: "Cellar" },
          { id: "bbbb2222", name: "Office" },
        ],
      };
      const host: DmHost = {
        readRows: () => Promise.resolve(structuredClone(stored)),
        updateRows: change => {
          stored = structuredClone(change(structuredClone(stored)) ?? stored);
          return Promise.resolve();
        },
        hasObject: () => Promise.resolve(false),
        readState: () => Promise.resolve(undefined),
        test: () => Promise.resolve({ ok: true, version: "1" }),
        listJdDevices: account => Promise.resolve(structuredClone(lists[account] ?? [])),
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
        getInstanceInfo(): { actions: { handler: (ctx: unknown) => Promise<unknown> }[] };
      };
      const sw = waySwitch(program);
      expect(sw, `${program.local.type}: a switch whose choices store the two ways`).toBeDefined();
      const offered: string[][] = [];
      const answers: ((schema: { items: Items }) => unknown)[] = [
        () => ({ type: program.local.type }),
        () => ({
          name: "friend",
          enabled: true,
          [sw!.key]: sw!.account,
          username: "me@example.com",
          password: "pw",
        }),
        schema => {
          const pick = Object.entries(schema.items).find(([, item]) => item.options);
          offered.push(pick?.[1].options?.map(o => o.value) ?? []);
          return pick ? { [pick[0]]: "bbbb2222" } : undefined;
        },
      ];
      const ctx = {
        showForm: (schema: { items: Items }) => Promise.resolve(answers.shift()?.(schema)),
        showMessage: () => Promise.resolve(),
        openProgress: () => Promise.resolve({ update: () => Promise.resolve(), close: () => Promise.resolve() }),
      };
      await dm.getInstanceInfo().actions[0].handler(ctx);
      expect(
        offered.map(o => [...o].sort()),
        `${program.account.type}: the account's installations`,
      ).toEqual([["aaaa1111", "bbbb2222"]]);
      expect(stored, program.account.type).toHaveLength(1);
      expect(stored[0].type, program.account.type).toBe(program.account.type);
      expect(Object.values(stored[0]), `${program.account.type}: the chosen installation`).toContain("bbbb2222");
      expect(Object.values(stored[0]), `${program.account.type}: not another one`).not.toContain("aaaa1111");
    }
  });
});
