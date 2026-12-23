// qBittorrent in the container recorder: config with a fixed PBKDF2 password, torrents in every reachable state,
// then every read the driver makes, recorded per snapshot. api-torrent.md § 1.
import { pbkdf2Sync } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEAD_MAGNET,
  DEAD_MAGNET_HASH,
  Http,
  peer,
  prepareTorrents,
  Recorder,
  TRANSFER_LIMIT_DOWN,
  TRANSFER_LIMIT_UP,
  TRANSFER_MIN,
  torrentOf,
  waitFor,
} from "../lib.mjs";

const USER = "admin";
const PASS = "testpass1";
const PORT = 8080;

/**
 * Runner side: config, payloads and the container definition.
 *
 * @param {string} work work directory on the runner
 * @param {string} tag image tag
 * @returns {object} container
 */
export function prepare(work, tag) {
  // a fixed 16-byte salt for the recorded WebUI password; the text is only a source of 16 bytes
  const salt = Buffer.from("download-manager").subarray(0, 16);
  const hash = pbkdf2Sync(PASS, salt, 100_000, 64, "sha512");
  const conf = [
    "[LegalNotice]",
    "Accepted=true",
    "",
    "[BitTorrent]",
    "Session\\DHTEnabled=false",
    "Session\\LSDEnabled=false",
    "Session\\PeXEnabled=false",
    "Session\\DefaultSavePath=/downloads",
    "Session\\QueueingSystemEnabled=true",
    "Session\\MaxActiveDownloads=1",
    "Session\\MaxActiveTorrents=20",
    "Session\\MaxActiveUploads=20",
    "Session\\IgnoreSlowTorrentsForQueueing=false",
    "",
    "[Network]",
    "PortForwardingEnabled=false",
    "",
    "[Preferences]",
    `WebUI\\Username=${USER}`,
    `WebUI\\Password_PBKDF2="@ByteArray(${salt.toString("base64")}:${hash.toString("base64")})"`,
    "WebUI\\MaxAuthenticationFailCount=0",
    `WebUI\\Port=${PORT}`,
    "WebUI\\HostHeaderValidation=false",
    "",
  ].join("\n");
  const confDir = join(work, "qbt", "qBittorrent", "config");
  mkdirSync(confDir, { recursive: true });
  writeFileSync(join(confDir, "qBittorrent.conf"), conf);
  prepareTorrents(work);
  return {
    image: `qbittorrentofficial/qbittorrent-nox:${tag}`,
    name: "qbt",
    env: { QBT_LEGAL_NOTICE: "confirm", QBT_WEBUI_PORT: String(PORT) },
    volumes: [`${join(work, "qbt")}:/config`, `${join(work, "downloads")}:/downloads`],
    sidecars: [peer(work)],
  };
}

const READS = [
  ["torrents-info", "/api/v2/torrents/info"],
  ["transfer-info", "/api/v2/transfer/info"],
  ["maindata", "/api/v2/sync/maindata?rid=0"],
  ["download-limit", "/api/v2/transfer/downloadLimit"],
  ["upload-limit", "/api/v2/transfer/uploadLimit"],
  ["speed-limits-mode", "/api/v2/transfer/speedLimitsMode"],
  ["categories", "/api/v2/torrents/categories"],
];

/**
 * Recorder side (inside the recorder container on the internal network).
 *
 * @param {{ work: string }} ctx paths
 * @returns {Promise<Recorder>} the recorder with its files
 */
export async function record(ctx) {
  const base = `http://qbt:${PORT}`;
  const anon = new Http(base);
  await waitFor("qBittorrent web UI", async () => (await anon.req("GET", "/api/v2/app/version")).status > 0, 180_000);

  const wrong = new Http(base);
  const wrongRes = await wrong.req("POST", "/api/v2/auth/login", { form: { username: USER, password: "wrong" } });
  const qb = new Http(base);
  const login = await qb.req("POST", "/api/v2/auth/login", { form: { username: USER, password: PASS } });
  if (!(login.status < 300 && (login.text === "Ok." || qb.cookies.size))) {
    throw new Error(`login failed: ${login.status} ${login.text}`);
  }
  const versionRes = await qb.req("GET", "/api/v2/app/version");
  const version = versionRes.text.replace(/^v/, "").trim();
  const rec = new Recorder("qbittorrent", version);
  const v5 = Number(version.split(".")[0]) >= 5;
  rec.write("auth", "login-wrong", "POST /api/v2/auth/login", wrongRes);
  rec.write("auth", "login-ok", "POST /api/v2/auth/login", login);
  rec.write("auth", "session-missing", "GET /api/v2/torrents/info", await anon.req("GET", "/api/v2/torrents/info"));
  rec.write("auth", "app-version", "GET /api/v2/app/version", versionRes);
  rec.write(
    "auth",
    "webapi-version",
    "GET /api/v2/app/webapiVersion",
    await qb.req("GET", "/api/v2/app/webapiVersion"),
  );

  const snapshot = async state => {
    for (const [name, path] of READS) {
      rec.write(state, name, `GET ${path}`, await qb.req("GET", path));
    }
  };
  const torrents = async () =>
    /** @type {Array<{ hash: string, state?: string }>} */ ((await qb.req("GET", "/api/v2/torrents/info")).json());
  const hash = name => torrentOf(ctx.work, name).hash;
  const stateOf = async name => (await torrents()).find(t => t.hash === hash(name))?.state;

  // qBittorrent refreshes torrent states every 1.5 s by default — a recheck of 1 GiB ends between two refreshes
  const refresh = ms =>
    qb.req("POST", "/api/v2/app/setPreferences", { form: { json: JSON.stringify({ refresh_interval: ms }) } });
  await refresh(50);
  await snapshot("empty");

  const add = async (name, extra = {}) => {
    const form = new FormData();
    form.append("torrents", new Blob([torrentOf(ctx.work, name).torrent]), `${name}.torrent`);
    for (const [k, v] of Object.entries(extra)) {
      form.append(k, v);
    }
    return qb.req("POST", "/api/v2/torrents/add", { body: form });
  };
  // the limits of `transfer`, set before `big` starts (TRANSFER_LIMIT_DOWN)
  await qb.req("POST", "/api/v2/transfer/setDownloadLimit", { form: { limit: String(TRANSFER_LIMIT_DOWN) } });
  await qb.req("POST", "/api/v2/transfer/setUploadLimit", { form: { limit: String(TRANSFER_LIMIT_UP) } });
  rec.write("commands", "add-file", "POST /api/v2/torrents/add (multipart torrents)", await add("big"));
  await waitFor("big downloading", async () => (await stateOf("big")) === "downloading", 120_000);
  await add("queued");
  await add("stopped", v5 ? { stopped: "true" } : { paused: "true" });
  await add("done");
  await add("gone");
  await add("check");
  const magnetForm = new FormData();
  magnetForm.append("urls", DEAD_MAGNET);
  rec.write(
    "commands",
    "add-url",
    "POST /api/v2/torrents/add (multipart urls)",
    await qb.req("POST", "/api/v2/torrents/add", { body: magnetForm }),
  );

  await waitFor("mixed states", async () => {
    const s = await Promise.all(["queued", "stopped", "done", "check"].map(stateOf));
    return (
      s[0] === "queuedDL" && /^(stopped|paused)DL$/.test(s[1] ?? "") && /UP$/.test(s[2] ?? "") && /UP$/.test(s[3] ?? "")
    );
  });
  await snapshot("running");

  // transfer: the running state while the peer leeches `check` and `big` still loads — the fixture hook plays this
  // maindata alone, so the recorded answer itself carries every speed at a value that tells its unit (≥ TRANSFER_MIN),
  // a time left and both limits; the snapshot repeats until it does (a web seed loads in bursts). The session's rates
  // are the byte counters' difference between two refreshes (sessionimpl.cpp handleSessionStatsAlert): at 50 ms most
  // refreshes see no counter change and read 0 — the default 1.5 s for this state.
  await refresh(1500);
  /** @typedef {{ state?: string, dlspeed?: number, upspeed?: number, eta?: number }} QbTorrent a torrent of maindata */
  /** @typedef {{ dl_info_speed?: number, up_info_speed?: number, up_info_data?: number, dl_rate_limit?: number, up_rate_limit?: number }} QbServer the server state */
  /** @type {(m: { torrents?: Record<string, QbTorrent>, server_state?: QbServer }) => string} */
  const transferOf = m => {
    const big = m.torrents?.[hash("big")];
    const check = m.torrents?.[hash("check")];
    const ss = m.server_state ?? {};
    return `big ${big?.state}/${big?.dlspeed}/${big?.eta} check ${check?.state}/${check?.upspeed} session ${ss.dl_info_speed}/${ss.up_info_speed} (${ss.up_info_data} up) limits ${ss.dl_rate_limit}/${ss.up_rate_limit}`;
  };
  /** @type {(m: { torrents?: Record<string, QbTorrent>, server_state?: QbServer }) => boolean} */
  const transferring = m => {
    const big = m.torrents?.[hash("big")];
    const check = m.torrents?.[hash("check")];
    const ss = m.server_state ?? {};
    return (
      big?.state === "downloading" &&
      (big.dlspeed ?? 0) >= TRANSFER_MIN &&
      (big.eta ?? 0) > 0 &&
      check?.state === "uploading" &&
      (check.upspeed ?? 0) >= TRANSFER_MIN &&
      (ss.dl_info_speed ?? 0) >= TRANSFER_MIN &&
      (ss.up_info_speed ?? 0) >= TRANSFER_MIN &&
      (ss.dl_rate_limit ?? 0) > 0 &&
      (ss.up_rate_limit ?? 0) > 0
    );
  };
  let samples = 0;
  await waitFor(
    "transfer recorded",
    async () => {
      /** @type {{ torrents?: Record<string, QbTorrent>, server_state?: QbServer }} */
      let main = {};
      for (const [name, path] of READS) {
        const res = await qb.req("GET", path);
        rec.write("transfer", name, `GET ${path}`, res);
        if (name === "maindata") {
          main = /** @type {typeof main} */ (res.json());
        }
      }
      console.log(`qbittorrent transfer sample ${++samples}: ${transferOf(main)}`);
      return transferring(main);
    },
    180_000,
    1000,
  );
  await refresh(50);
  await qb.req("POST", "/api/v2/transfer/setDownloadLimit", { form: { limit: "0" } });
  await qb.req("POST", "/api/v2/transfer/setUploadLimit", { form: { limit: "0" } });

  // loading metadata: the queue (1 active download) holds the magnet back — force-start it
  rec.write(
    "commands",
    "set-force-start",
    "POST /api/v2/torrents/setForceStart",
    await qb.req("POST", "/api/v2/torrents/setForceStart", { form: { hashes: DEAD_MAGNET_HASH, value: "true" } }),
  );
  await waitFor("magnet loading metadata", async () => {
    const t = (await torrents()).find(x => x.hash === DEAD_MAGNET_HASH);
    return /MetaDL$/.test(t?.state ?? "");
  });
  await snapshot("metadata");
  await qb.req("POST", "/api/v2/torrents/setForceStart", { form: { hashes: DEAD_MAGNET_HASH, value: "false" } });

  // checking: recheck the big present payload and catch the check while it runs
  rec.write(
    "commands",
    "recheck",
    "POST /api/v2/torrents/recheck",
    await qb.req("POST", "/api/v2/torrents/recheck", { form: { hashes: hash("check") } }),
  );
  const seen = new Set();
  await waitFor(
    "check checking",
    async () => {
      const st = (await stateOf("check")) ?? "";
      seen.add(st);
      return /^checking/.test(st);
    },
    30_000,
    20,
  ).catch(err => {
    throw new Error(`${err.message} — states seen: ${[...seen].join(", ")}`);
  });
  await snapshot("checking");

  // failed: a deleted payload only drops to 0 % on a recheck — an unreadable one is a file error
  chmodSync(join(ctx.work, "downloads", "gone.bin"), 0o000);
  await qb.req("POST", "/api/v2/torrents/recheck", { form: { hashes: hash("gone") } });
  const goneSeen = new Set();
  await waitFor(
    "gone failing",
    async () => {
      const st = (await stateOf("gone")) ?? "";
      goneSeen.add(st);
      return /^(missingFiles|error)$/.test(st);
    },
    60_000,
    100,
  ).catch(err => {
    throw new Error(`${err.message} — states seen: ${[...goneSeen].join(", ")}`);
  });
  await snapshot("missing");

  // the real session pause (5.3, WebAPI 2.16.2) while `big` loads: every torrent keeps its own state. The snapshot waits
  // until no torrent has a rate — the pause closes the connections, the rates fall to 0 after it.
  const [major, minor] = version.split(".").map(Number);
  if (major > 5 || (major === 5 && minor >= 3)) {
    const main = async () =>
      /** @type {{ torrents?: Record<string, QbTorrent>, server_state?: { session_state?: boolean } }} */ (
        (await qb.req("GET", "/api/v2/sync/maindata?rid=0")).json()
      );
    rec.write(
      "commands",
      "pause-session",
      "POST /api/v2/transfer/pauseSession",
      await qb.req("POST", "/api/v2/transfer/pauseSession"),
    );
    await waitFor("session paused", async () => {
      const m = await main();
      const idle = Object.values(m.torrents ?? {}).every(t => !t.dlspeed && !t.upspeed);
      return m.server_state?.session_state === true && idle;
    });
    await snapshot("session-paused");
    // what one download does that the user starts in the paused program itself — started, then forced where it can (K4)
    const one = { hashes: hash("stopped") };
    await qb.req("POST", "/api/v2/torrents/start", { form: one });
    await new Promise(resolve => setTimeout(resolve, 5000));
    await snapshot("paused-single-started");
    await qb.req("POST", "/api/v2/torrents/setForceStart", { form: { ...one, value: "true" } });
    await new Promise(resolve => setTimeout(resolve, 5000));
    await snapshot("paused-single-forced");
    await qb.req("POST", "/api/v2/torrents/setForceStart", { form: { ...one, value: "false" } });
    await qb.req("POST", "/api/v2/torrents/stop", { form: one });
    rec.write(
      "commands",
      "resume-session",
      "POST /api/v2/transfer/resumeSession",
      await qb.req("POST", "/api/v2/transfer/resumeSession"),
    );
    await waitFor("session resumed", async () => (await main()).server_state?.session_state === false);
  }

  // completed: stop the finished one
  const stop = v5 ? "stop" : "pause";
  const start = v5 ? "start" : "resume";
  rec.write(
    "commands",
    stop,
    `POST /api/v2/torrents/${stop}`,
    await qb.req("POST", `/api/v2/torrents/${stop}`, { form: { hashes: hash("done") } }),
  );
  await waitFor("done stopped", async () => /^(stopped|paused)UP$/.test((await stateOf("done")) ?? ""));
  await snapshot("completed");
  rec.write(
    "commands",
    start,
    `POST /api/v2/torrents/${start}`,
    await qb.req("POST", `/api/v2/torrents/${start}`, { form: { hashes: hash("done") } }),
  );

  // limits and alternative speed
  rec.write(
    "commands",
    "set-download-limit",
    "POST /api/v2/transfer/setDownloadLimit",
    await qb.req("POST", "/api/v2/transfer/setDownloadLimit", { form: { limit: "2000000" } }),
  );
  rec.write(
    "commands",
    "set-upload-limit",
    "POST /api/v2/transfer/setUploadLimit",
    await qb.req("POST", "/api/v2/transfer/setUploadLimit", { form: { limit: "500000" } }),
  );
  rec.write(
    "commands",
    "set-speed-limits-mode",
    "POST /api/v2/transfer/setSpeedLimitsMode",
    await qb.req("POST", "/api/v2/transfer/setSpeedLimitsMode", { form: { mode: "1" } }),
  );
  await snapshot("limited");
  await qb.req("POST", "/api/v2/transfer/setSpeedLimitsMode", { form: { mode: "0" } });
  await qb.req("POST", "/api/v2/transfer/setDownloadLimit", { form: { limit: "0" } });

  // seeding: the web-seeded download finishes
  await waitFor("big seeding", async () => /UP$/.test((await stateOf("big")) ?? ""), 240_000, 1000);
  await snapshot("finished");

  // global stop (≤ 5.2: all hashes) and remove without files
  rec.write(
    "commands",
    `${stop}-all`,
    `POST /api/v2/torrents/${stop} hashes=all`,
    await qb.req("POST", `/api/v2/torrents/${stop}`, { form: { hashes: "all" } }),
  );
  await snapshot("all-stopped");
  rec.write(
    "commands",
    "delete",
    "POST /api/v2/torrents/delete",
    await qb.req("POST", "/api/v2/torrents/delete", { form: { hashes: hash("queued"), deleteFiles: "false" } }),
  );
  return rec;
}
