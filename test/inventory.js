/* global describe, it, before, after */
"use strict";
// test/inventory.js — the adapter's part of the object inventory (round 203, R203-1). The fixed part — every helper,
// every suite, the root hook — is the fleet master test/inventory-core.js, byte-identical in every adapter; this file
// holds only what the adapter knows: the places below, each with its contract, and suites of its own. It calls the
// fixed part once, at its end. Suites of its own go into `suites(suite)` of that call, with `suiteState`/`restoreState`
// for the bindings they write outside a suite (the D06 contract); a helper of the fixed part is read by name —
// `const { NS, dumpObjects } = require("./inventory-core.js");`.
const inventory = require("./inventory-core.js");
// Round 165: every wait of this file through the master's one helper — each is its own line in the D06 protocol
const { waitWindow } = require("./fleet-suites.js");
// Round 165: the hook waitForAdapterWork through the master's measurement — every call is one "work-wait" line of the
// D06 protocol with its seconds
const { workWaitOf } = require("./fleet-suites.js");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
// R203-3: what the adapter's code reads of the fixed part
const { ADAPTER, NS, RESOURCE_DIR, internals } = require("./inventory-core.js");

// Generates the adapter's complete object inventory from fixtures and proves that
// an update reaches every object of an existing installation.
//
// Suite 1 "object inventory": start the adapter in the throwaway js-controller,
//   drive it with fixtures covering EVERY device type the adapter supports
//   (feedFixtures), then dump every <adapter>.0.* object to
//   test/objects.inventory.json in the ioBroker object-structure bot's format.
// Suite 2 "upgrade from the previous release" (only when INVENTORY_PREVIOUS is
//   set — pre-release.py exports the last tag's inventory): seed the previous
//   objects BEFORE start, start, feed, then assert that every object carries the
//   current common (every field) and object type, and that removed objects are gone.
// Suite "counterpart gone and back" (round 87): cut every counterpart, hold, bring it
//   back — the adapter shows it in OUTAGE_SHOWN, deletes and writes no object, changes
//   no other value (round 96), and logs nothing above debug.
// Suite "a name that is the adapter's own" (round 87): a device named `info` (feedReservedNames)
//   leaves `info` and everything below it as a fresh installation has it.
// Suites "chosen network address" / "missing network address" (round 87, only with a
//   `type: "ip"` field): the chosen address is the only one used and strangers get no
//   answer; a missing one falls back to every address with exactly one warning.
// Suite "diagnostics report" (round 97, only with a report): every device's report asked for the way the admin
//   card asks — no datapoint, no value and no file for a report, and no live read of an unconnected device.
const crypto = require("node:crypto");

// Ciphertext from the installation secret differs per controller (CLAUDE_TEMPLATES.md, Objekt-Inventar) — the dump
// keeps the field and replaces its value with a marker. Here no object holds a secret: they lie in `programs.json` of the
// data folder, in these fields of every row (`SECRET_FIELDS` of src/lib/core/store.ts).
const SECRET_ROW_FIELDS = ["password", "apiKey"];

/**
 * Adapter-specific: make the adapter create every object it can create.
 * A catalog-driven adapter needs nothing here (its objects appear at start).
 * A device/API-driven adapter feeds fixtures for EVERY device type here — a fake
 * device/cloud endpoint on localhost, MQTT messages, or a message via sendTo —
 * never only the maintainer's own devices.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedFixtures(harness) {
  await waitForAdapterWork(harness);
}

/**
 * Adapter-specific: wait until the adapter has really DONE its work on top of the SEEDED tree.
 * Suite 2 only — suite 1 needs nothing beyond feedFixtures. Name it after the adapter's own cycle
 * (parcelapp: `waitForCompletedPoll`); what matters is the criterion, not the name.
 *
 * Suite 2 seeds the previous release's OBJECTS before the start, so a wait that looks for objects
 * — which is exactly what feedFixtures does in suite 1 — is satisfied on its first look, and the
 * assertions run before the adapter has written anything. Suite 1 has the same blind spot wherever
 * ALL objects come from `instanceObjects`: js-controller creates them before `ready` fires, so an
 * object wait proves nothing about the adapter; there suite 1 also waits for a value the adapter
 * itself writes (for example `info.connection`, acknowledged). Measured public-holidays 2026-09-25:
 * with the ready handler never registered, suite 1 stayed green on the object wait alone. Measured parcelapp
 * 2026-09-07 (its first upgrade run): the assertion fired 13 ms after `onReady`, and the adapter's
 * only poll attempt hit the fixture server AFTER `after()` had already closed it. The suite then
 * reported "desc still undefined" for the three datapoints whose description was new — which reads
 * exactly like an adapter that fails to reach existing objects, while in truth nothing had run yet.
 * A catalog adapter, whose feedFixtures is `void harness`, has NO wait here at all.
 *
 * The seed uses `setObjectAsync` — objects only, never a VALUE. State values are therefore the one
 * signal it cannot fake.
 *
 * ⚠️ Cover EVERY object area the suites check, and wait there for the value the cycle writes LAST.
 * The wait ends as soon as every id below has a state; whatever the cycle writes after the last waited
 * id is checked unwaited. Measured on parcelapp 2026-09-25 (CI run 36123917452): the wait watched
 * `.carrier` (written early, per package), `updateSummary` wrote the three `summary.*` values a few
 * milliseconds after the check, and the suite reported "desc still …" only there — green locally,
 * red in CI. A value counts as written once its state exists (`""` included where the adapter really
 * writes it — the seed never writes values).
 *
 * ⚠️ Pick ids the adapter writes UNCONDITIONALLY on every cycle. A value behind a condition hangs
 * the wait until the deadline: parcelapp's `lastUpdated` writes only when the tracking data really
 * changed, and `info.connection` is no substitute either — it flips right after the API call and
 * before the per-device states are written.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
const waitForAdapterWork = workWaitOf(async function (harness) {
  // A tree, not a count: every program is online and every one lists its downloads, and the summary the
  // adapter writes after each poll says all are reachable (written last in the cycle). Under the fleet suite
  // "one device gone while the channel lives" the dropped program answers nothing: every other one, and the count.
  const dropped = process.env.INVENTORY_DROP_DEVICE === "1" ? DROPPED_DEVICE : null;
  let missing = [];
  const written = async () => {
    missing = [];
    for (const dev of DEVICES.filter(d => d !== dropped)) {
      const online = await harness.states.getState(`${NS}${dev}.online`);
      if (online?.val !== true) {
        missing.push(`${NS}${dev}.online`);
        continue;
      }
      const channels = await harness.objects.getObjectList({
        startkey: `${NS}${dev}.downloads.`,
        endkey: `${NS}${dev}.downloads.香`,
      });
      if (!channels.rows.some(r => r.value?.type === "channel")) missing.push(`${NS}${dev}.downloads.*`);
    }
    if (dropped) {
      const online = await harness.states.getState(`${NS}info.programsOnline`);
      if (online?.val !== DEVICES.length - 1) missing.push(`${NS}info.programsOnline`);
    } else {
      const all = await harness.states.getState(`${NS}info.programsAllOnline`);
      if (all?.val !== true) missing.push(`${NS}info.programsAllOnline`);
    }
    return missing.length === 0;
  };
  if (!(await waitWindow("a completed cycle", 90000, written, 250))) {
    throw new Error(
      `no completed cycle — ${missing.length} id(s) without a value, e.g. ${missing.slice(0, 5).join(", ")}`,
    );
  }
});

/**
 * Every program type once — each host name is answered by test/fixture-hook.js from the recordings in
 * test/fixtures/ (JDownloader through My.JDownloader by the hook's own api.jdownloader.org with real AES).
 *
 * @type {Array<[string, string, { host?: string, port?: number, username?: string, password?: string, apiKey?: string, device?: string }]>}
 */
const PROGRAM_ROWS = [
  ["jdownloader", "JDownloader", { host: "jdownloader.local", port: 3128 }],
  [
    "jdownloader-cloud",
    "JDownloader (My.JDownloader)",
    { username: "fixture@example.com", password: "fixture", device: "JD Fixture" },
  ],
  ["qbittorrent", "qBittorrent", { host: "qbittorrent.local", port: 8080, username: "admin", password: "fixture" }],
  ["transmission", "Transmission", { host: "transmission.local", port: 9091, username: "admin", password: "fixture" }],
  ["deluge", "Deluge", { host: "deluge.local", port: 8112, password: "fixture" }],
  ["sabnzbd", "SABnzbd", { host: "sabnzbd.local", port: 8080, apiKey: "fixture" }],
  ["nzbget", "NZBGet", { host: "nzbget.local", port: 6789, username: "admin", password: "fixture" }],
  ["aria2", "aria2", { host: "aria2.local", port: 6800, apiKey: "fixture" }],
  ["pyload", "pyLoad", { host: "pyload.local", port: 8000, apiKey: "fixture" }],
  ["rqbit", "rqbit", { host: "rqbit.local", port: 3030, username: "admin", password: "fixture" }],
  ["rtorrent", "rTorrent", { host: "rtorrent.local", port: 8080, username: "admin", password: "fixture" }],
  ["tribler", "Tribler", { host: "tribler.local", port: 20100, apiKey: "fixture" }],
  ["vuze", "Vuze", { host: "vuze.local", port: 9091, username: "admin", password: "fixture" }],
  ["utorrent", "µTorrent", { host: "utorrent.local", port: 8080, username: "admin", password: "fixture" }],
  ["hadouken", "Hadouken", { host: "hadouken.local", port: 7070, username: "admin", password: "fixture" }],
  [
    "downloadstation",
    "Download Station",
    { host: "downloadstation.local", port: 5000, username: "admin", password: "fixture" },
  ],
  // with SSL switched off in NZBVortex: the fixture hook answers fetch, the HTTPS path goes through node:https
  ["nzbvortex", "NZBVortex", { host: "nzbvortex.local", port: 4321, apiKey: "fixture" }],
  // with HTTPS switched off on the Freebox (port 80): the fixture hook answers fetch
  ["freebox", "Freebox", { host: "mafreebox.freebox.fr", port: 80, apiKey: "fixture" }],
];

/**
 * Device id of each row: the program and the machine it runs on, My.JDownloader the last four characters of the id
 * the fixture account lists (`dev1`) — the rows come from before 0.3.0 and get their ids at the start.
 */
const DEVICES = PROGRAM_ROWS.map(([type, , cfg]) =>
  cfg.host ? `${type}-${cfg.host.split(".")[0]}` : "jdownloader-dev1",
);

/** The program test/fixture-hook.js lets answer nothing under INVENTORY_DROP_DEVICE (its aria2 route). */
const DROPPED_DEVICE = "aria2-aria2";

/** Adapter-specific config the fixtures need (fake endpoint address, credentials, ...). */
const FIXTURE_NATIVE = {
  // the rows as 0.2.0 kept them in the instance settings — the adapter moves them into its store (one restart)
  programs: PROGRAM_ROWS.map(([type, name, cfg]) => ({
    enabled: true,
    type,
    key: "fixture",
    name,
    host: "",
    port: 0,
    https: false,
    path: "",
    username: "",
    password: "",
    apiKey: "",
    device: "",
    ...cfg,
  })),
  pollInterval: 10,
  treeScope: "all",
  maxDownloads: 0,
};

/**
 * Round 113 (krobi 2026-10-14 11:28, every copy improvised its own hook names before): adapter-specific — the `--require`
 * hooks that route the adapter to its fixtures inside its own process (a host, a device address or `fetch` sent to the
 * fixture; a DNS answer), each `path.join(__dirname, "<file>")`. adapterEnv puts them into EVERY start; no suite names
 * a hook of its own. Empty where the adapter reaches its fixtures through its settings alone.
 */
// The adapter process gets the fetch hook — the test process keeps the real fetch. Every program host and My.JDownloader's
// api.jdownloader.org are answered from the recordings in test/fixtures/.
const FIXTURE_HOOKS = [path.join(__dirname, "fixture-hook.js")];

/**
 * Round 123 (homeconnect 2026-10-15: the fetch hook widened the request budget in every start, so the limit suites judged
 * a limiter that was switched off): adapter-specific — the `--require` hooks that change only the adapter's own pace (a
 * budget widened so a thousand fixture calls take seconds, not twenty minutes), each `path.join(__dirname, "<file>")`.
 * adapterEnv drops them from the installations the limit tests judge (countThisInstallation); the limit tests then judge
 * only those. B02 holds a fixture hook that sets an environment variable `src/` reads: it belongs here.
 */
const PACING_HOOKS = [];

/**
 * Round 113: adapter-specific — the instance's native for one start: FIXTURE_NATIVE, or what this run computes (fixture
 * servers on ports chosen now, a device table built from them), plus what a suite asks for in `extra` (the chosen
 * address, an adapter's own knob). Every suite sets its native through this, nothing else.
 *
 * @param {Record<string, unknown>} [extra] what this suite sets on top
 * @returns {Promise<Record<string, unknown>>} the native for resetInstanceNative
 */
async function fixtureNative(extra = {}) {
  return { ...FIXTURE_NATIVE, ...extra };
}

/**
 * Round 189 (R189-33): adapter-specific like fixtureNative — the native the PREVIOUS release stored for the fixture
 * setup, in the form that release wrote it (its keys and value types: a key this release renames under its old name,
 * a key this release adds left out), so the upgrade suite starts on the settings of an existing installation and this
 * release's settings move (`migrateNativeKeys`, master native-key-migration.ts) runs on them. resetInstanceNative nulls
 * every key it does not name. Where the release moves no setting it is the fixture native; where it moves one, B02
 * (`audit_inventory_plays_the_host`) refuses that default.
 * dl-manager: 0.5.0 — the programs live in `programs.json` (seedInstanceData), `deleteFiles` is new in this release.
 *
 * @returns {Promise<Record<string, unknown>>} the native for the upgrade suite's resetInstanceNative
 */
async function previousNative() {
  const { programs: _programs, ...settings } = FIXTURE_NATIVE;
  return { ...settings, addResumes: false, deleteRecordedStates: true, deleteRecordedHistory: false };
}

/**
 * Round 66 (reported by dl-manager): every datapoint of the previous release this release moves under a new id —
 * previous full id → current full id (adapter-specific like FIXTURE_NATIVE, may be computed). The recording is the
 * user's and goes on with the moved datapoint (krobi 2026-09-02); the upgrade suite checks that it arrived there.
 * dl-manager: 0.5.0 has every device and value under its id of today — nothing moves.
 */
const MOVES = {};

/**
 * Round 87: adapter-specific like FIXTURE_NATIVE — the states that show an outage of EVERY counterpart, each with the
 * value it takes then (ids without the namespace, e.g. `{ "info.connection": false }` plus each device's reachability).
 * The return is shown once each has its value from before the cut again. Keep the fixture's cycles short through
 * FIXTURE_NATIVE: the outage holds for several of them. Round 96: these are the ONLY states whose value may change while
 * the counterpart is gone — every state that shows the outage belongs here (each device's reachability, a rollup such as
 * `devicesOnline`, a cloud flag); every other value stays as it was.
 */
// dl-manager: the instance's connection and the two program sums, and every program's own reachability.
const OUTAGE_SHOWN = {
  "info.connection": false,
  "info.programsOnline": 0,
  "info.programsAllOnline": false,
  ...Object.fromEntries(DEVICES.map(dev => [`${dev}.online`, false])),
};

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — for an adapter with a diagnostics report, every value the fixtures
 * give that is the user's own and must never stand in a report in plain text: the names a user gives (DB-05, krobi
 * 2026-10-06 15:20: replace the input names a user sets, 17:21: the newer decision holds), account names, tokens and
 * serial numbers (DB-04, krobi 2026-09-22 19:42: the report keeps the privacy it promises). Each value stands in a fixture
 * file under test/ (B02 checks it), so the list cannot name something the run never sees.
 */
const REPORT_PERSONAL = [];

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — the writable states (ids below the namespace) that are the adapter's
 * own setting and never go to a counterpart, so `ack: true` right away is right for them. Every other writable state
 * stays unconfirmed while no counterpart answers (krobi 2026-10-07 15:54: never `ack: true` unless the device confirmed).
 * B02 checks each id is a writable state of the inventory.
 */
const LOCAL_STATES = [];

/**
 * Round 107 (krobi 2026-10-08 09:31, an exception to the fleet rule for one adapter: "in this particular case a small
 * exception"): adapter-specific like LOCAL_STATES — the writable states (ids below the namespace, `*` for one
 * segment) whose protocol has no answer from the device at all, so a command that went out without waiting for an answer
 * may be confirmed. Only what krobi granted: B02 checks every pattern against `commandConfirmation.sendOnly.states` in the
 * adapter's decision register (gate A14) and that it matches a writable state of the inventory; without that grant the
 * list stays empty.
 */
const SEND_CONFIRMED = [];

/**
 * Round 87 (krobi 2026-10-03 00:04: "KEIN adapter jemals darf info schreiben"): adapter-specific like feedFixtures —
 * make the adapter meet a device, account or entry whose name is `info`, and wherever the adapter builds an id from
 * something a device or service reports (a model, a type, a host), one that reports `info` there; the same way
 * feedFixtures feeds, and wait until the adapter has handled it. The suite "a name that is the adapter's own" then
 * checks that `info` and everything below it are still the adapter's own objects. Required wherever the manifest declares
 * an `info` object.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
// dl-manager: no id of it comes from a name (a device id is the program and the machine, a download channel a hash of the
// program's key) — what a program reports is a download name: the switch file `reserved` makes the qBittorrent fixture
// report a torrent named `info`, and the wait ends once its channel stands in the tree.
async function feedReservedNames(harness) {
  fs.writeFileSync(path.join(RESOURCE_DIR, "reserved"), "");
  try {
    const shown = async () => {
      const list = await harness.objects.getObjectListAsync({ startkey: NS, endkey: `${NS}香` });
      return list.rows.some(r => r.value?.type === "channel" && r.value.common?.name === "info");
    };
    if (!(await waitWindow("a download named info", 90000, shown, 250))) {
      throw new Error("the adapter never showed a download named info");
    }
  } finally {
    fs.rmSync(path.join(RESOURCE_DIR, "reserved"), { force: true });
  }
}

/**
 * Round 173: adapter-specific like FIXTURE_NATIVE — the native fields the adapter stores encrypted with its installation's
 * secret (encrypt(), encryptPassword). Their cipher differs from controller to controller; dumpObjects writes
 * ENCRYPTED_MARKER in their place (maskEncrypted). Empty where the adapter encrypts nothing. What goes into a file in
 * the instance data folder instead says CLAUDE_PATTERNS.md, section native „Wohin“.
 *
 * @type {string[]}
 */
const ENCRYPTED_NATIVE = [];

/**
 * Round 67 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries
 * ENCRYPTED_MARKER wherever the adapter stored a secret encrypted with its installation's secret — no other controller
 * can read that cipher. Put a working secret back into every such seeded object, the fixture's value in the form the
 * adapter stores it (encrypted like the adapter does, e.g. with encryptPassword), so the upgrade starts on objects the
 * adapter can use. Empty where the dump masks nothing.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function restoreMaskedSecrets(harness) {}

/**
 * Round 75 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries objects
 * only; what that release kept in the instance data folder (utils.getAbsoluteInstanceDataDir — a store file, a cache,
 * a credential file) is not in it, and clearInstanceData has just emptied the folder. Write here what the previous
 * release left there for the fixture setup, in its format, into the instance data folder under the harness test
 * directory (the same folder clearInstanceData empties), so the upgrade starts where a real installation stands.
 * Empty only where the adapter declares no common.dataFolder (it writes nothing there); with the declaration B02
 * requires a body.
 * dl-manager: the two files 0.5.0 leaves there (`src/lib/core/store.ts` and `core/call-budget.ts` at that tag, both
 * written by data-file.ts). `programs.json`: ids given, the My.JDownloader instance id learned, password and API key of
 * every row sealed — `{ "$encrypted": <cipher of the text as JSON> }`, an empty one too, the cipher the installation
 * secret makes the way js-controller's encrypt does (aes-192-cbc, `$/aes-192-cbc:<iv>:<cipher>`). `call-budget.json`:
 * the places of the calls that still count, none for an installation that stood still for a minute. Without the
 * programs the start would remove every seeded device, which no real installation does. The Flood card is one 0.5.0
 * offered and this release retires: its row stays until the user deletes the card, its device goes at the start.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {object} previous the previous release's dump
 */
async function seedInstanceData(harness, previous) {
  const secret = (await harness.objects.getObjectAsync("system.config"))?.native?.secret;
  assert.match(String(secret), /^[0-9a-f]{48}$/, "the installation secret is no aes-192 key");
  const seal = plain => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-192-cbc", Buffer.from(secret, "hex"), iv);
    const sealed = Buffer.concat([cipher.update(JSON.stringify(plain)), cipher.final()]).toString("hex");
    return { $encrypted: `$/aes-192-cbc:${iv.toString("hex")}:${sealed}` };
  };
  const [first] = FIXTURE_NATIVE.programs;
  const flood = { ...first, type: "flood", name: "Flood", host: "flood.local", port: 3000, username: "admin" };
  const rows = [...FIXTURE_NATIVE.programs, flood].map(({ key: _key, ...row }, i) => ({
    ...row,
    id: DEVICES[i] ?? "flood-flood",
    ...(row.host ? {} : { deviceId: "dev1" }),
    ...Object.fromEntries(SECRET_ROW_FIELDS.map(field => [field, seal(row[field])])),
  }));
  const dir = path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "programs.json"), `${JSON.stringify({ rows }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "call-budget.json"), `${JSON.stringify({ held: [] }, null, 2)}\n`);
}

/**
 * Round 171 (reported by yamaha): adapter-specific like feedFixtures. Since round 170 a configured installation holds
 * its devices as own objects, not in the instance native (CLAUDE_PATTERNS.md § native „Wohin“) — the fixture native
 * alone starts an adapter without devices, or on the migration path of an older release. Write here the objects the
 * fixture setup holds before its first start (the device objects in the form this release stores them, e.g. with
 * harness.objects.setObjectAsync), so every fresh suite starts where a configured installation stands. Called right
 * after resetInstanceNative before every fresh start — never in the upgrade suite (seedPrevious lays its state) and
 * never on a running installation. Empty where the adapter's configuration is its native.
 * dl-manager: the programs are no objects — they live in `programs.json` of the instance's data folder (D-11), and the
 * fixture rows reach it through the native, where 0.2.0 kept them; the start moves them there.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function seedInstanceObjects(harness) {}

/**
 * Adapter-specific: every object id the fixtures produce (parcelapp derives them from its fixture packages).
 *
 * @returns {string[]} the ids
 */
function expectedObjectIds() {
  return [];
}

inventory({
  ENCRYPTED_NATIVE,
  FIXTURE_HOOKS,
  FIXTURE_NATIVE,
  LOCAL_STATES,
  MOVES,
  OUTAGE_SHOWN,
  PACING_HOOKS,
  REPORT_PERSONAL,
  SEND_CONFIRMED,
  expectedObjectIds,
  feedFixtures,
  feedReservedNames,
  fixtureNative,
  previousNative,
  restoreMaskedSecrets,
  seedInstanceData,
  seedInstanceObjects,
  waitForAdapterWork,
});
