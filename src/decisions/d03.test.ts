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

type Items = Record<
  string,
  { type?: string; hidden?: string; disabled?: string | boolean; options?: { value: string }[] }
>;
const itemsOf = (schema: unknown): Items => (schema as { items: Items }).items;
/**
 * @param expr a dialog expression
 * @param data the dialog data
 * @returns what the admin computes for it
 */
const run = (expr: string | boolean | undefined, data: Record<string, unknown>): unknown =>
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

/** The parts of a dialog that ask nothing. */
const NO_QUESTION = ["infoBox", "staticText", "header", "divider"];

/**
 * @param program the program reached both ways
 * @param items its dialog
 * @param answer the dialog's answer
 * @param field a field of the dialog
 * @returns whether the field does something there: another value stores another program, or shows other fields
 */
function acts(program: BothWays, items: Items, answer: Record<string, unknown>, field: string): boolean {
  const opened = emptyForm(program.dialog);
  const now = answer[field] ?? (opened as unknown as Record<string, unknown>)[field];
  const does = (data: Record<string, unknown>): unknown => [
    formToRow(program.dialog, formFromData(data, opened), "guard"),
    Object.values(items).map(item => Boolean(run(item.hidden, data))),
  ];
  // a choice takes another one of its own, a switch the other position, anything else another text
  const other = items[field].options?.find(o => o.value !== now)?.value ?? (typeof now === "boolean" ? !now : "7");
  return !isDeepStrictEqual(does(answer), does({ ...answer, [field]: other }));
}

describe("D-03 a program reached locally or through an account", () => {
  it("has one dialog that switches between the two ways", () => {
    need(BOTH.length > 0, "no program of the catalog has an account way and a local one");
    for (const program of BOTH) {
      const sw = waySwitch(program);
      expect(sw, `${program.local.type}: a switch whose choices store the two ways`).toBeDefined();
      expect(sw?.choices, program.local.type).toHaveLength(2);
      // the user can switch there and back: whichever way is chosen, the switch is shown and can be used
      const item = itemsOf(programForm(program.dialog, { takenKeys: [] }))[sw!.key];
      for (const way of [sw!.local, sw!.account]) {
        const chosen = { ...emptyForm(program.dialog), [sw!.key]: way };
        expect(Boolean(run(item.hidden, chosen)), `${program.local.type}: the switch hidden at ${way}`).toBe(false);
        expect(Boolean(run(item.disabled, chosen)), `${program.local.type}: the switch locked at ${way}`).toBe(false);
      }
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
      for (const [field, item] of Object.entries(items)) {
        if (field === sw!.key || NO_QUESTION.includes(item.type ?? "")) {
          continue;
        }
        // a field belongs to a way exactly when it does something there — which fields those are, the rule leaves open
        for (const [way, answer] of [
          ["locally", local],
          ["through the account", account],
        ] as const) {
          expect(!run(item.hidden, answer), `${field}, reached ${way}, is asked`).toBe(
            acts(program, items, answer, field),
          );
        }
      }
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
      let forms = 0;
      // answers any dialog that comes: what it asks, and the installation wherever the account's list stands
      const answer = (schema: { items: Items }): unknown => {
        const known: Record<string, unknown> = {
          type: program.local.type,
          name: "friend",
          enabled: true,
          [sw!.key]: sw!.account,
          username: "me@example.com",
          password: "pw",
        };
        const given: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(schema.items)) {
          const list = item.options?.map(o => o.value) ?? [];
          if (list.some(v => ["aaaa1111", "bbbb2222"].includes(v))) {
            offered.push([...list].sort());
            given[key] = list.find(v => v === "bbbb2222");
          } else if (key in known) {
            given[key] = known[key];
          }
        }
        return ++forms > 9 ? undefined : given;
      };
      const ctx = {
        showForm: (schema: { items: Items }) => Promise.resolve(answer(schema)),
        showMessage: () => Promise.resolve(),
        openProgress: () => Promise.resolve({ update: () => Promise.resolve(), close: () => Promise.resolve() }),
      };
      await dm.getInstanceInfo().actions[0].handler(ctx);
      expect(offered.length, `${program.account.type}: the account's list is offered`).toBeGreaterThan(0);
      for (const list of offered) {
        expect(list, `${program.account.type}: the account's installations`).toEqual(["aaaa1111", "bbbb2222"]);
      }
      expect(stored, program.account.type).toHaveLength(1);
      expect(stored[0].type, program.account.type).toBe(program.account.type);
      expect(Object.values(stored[0]), `${program.account.type}: the chosen installation`).toContain("bbbb2222");
      expect(Object.values(stored[0]), `${program.account.type}: not another one`).not.toContain("aaaa1111");
    }
  });
});
