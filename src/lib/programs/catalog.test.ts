import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  baseUrl,
  CATALOG,
  catalogEntry,
  effectiveEndpoint,
  needsOf,
  programInfo,
  RETIRED,
  retiredProgram,
} from "./catalog";
import { PROGRAMS } from "./registry";

type Endpoint = { host: string; port: number; https: boolean; path: string };
const row = (over: Partial<Endpoint> = {}): Endpoint => ({
  host: "nas",
  port: 0,
  https: false,
  path: "",
  ...over,
});

describe("catalog", () => {
  it("has one registry entry per catalog type, in the same order", () => {
    expect(PROGRAMS.map(p => p.type)).toEqual(CATALOG.map(p => p.type));
  });

  it("knows every type once", () => {
    expect(new Set(CATALOG.map(p => p.type)).size).toBe(CATALOG.length);
  });

  it("maps every program name of the device sources (device-sources.json) to a catalog type", () => {
    const names = JSON.parse(readFileSync(join(__dirname, "source-names.json"), "utf8")) as Record<string, string>;
    const types = new Set<string>(CATALOG.map(p => p.type));
    expect(Object.values(names).filter(t => !types.has(t))).toEqual([]);
    expect(new Set(Object.values(names)).size).toBe(Object.keys(names).length);
  });

  it("lists nothing that only hands downloads on to other software (core decision D-14)", () => {
    const { excluded } = JSON.parse(readFileSync(join(process.cwd(), "device-sources.json"), "utf8")) as {
      excluded: Record<string, string>;
    };
    const servarr = ["Sonarr", "Radarr", "Lidarr", "Readarr", "Whisparr", "Prowlarr"];
    const names = [...Object.keys(excluded), ...servarr, "Jackett", "Overseerr", "Jellyseerr"];
    const listed = CATALOG.map(p => `${p.type} ${p.label}`.toLowerCase());
    expect(names.filter(name => listed.some(p => p.includes(name.toLowerCase())))).toEqual([]);
  });

  it("offers no retired program and names one in the catalog for its place", () => {
    const labels = CATALOG.map(p => p.label);
    for (const [type, { label, behind }] of Object.entries(RETIRED)) {
      expect(programInfo(type), type).toBeUndefined();
      expect(labels).not.toContain(label);
      expect(
        behind.split(", ").filter(name => !labels.includes(name)),
        type,
      ).toEqual([]);
    }
    expect(retiredProgram("flood")?.label).toBe("Flood");
    expect(retiredProgram("qbittorrent")).toBeUndefined();
    expect(retiredProgram("constructor")).toBeUndefined();
  });

  it("offers the single pause at every program but pyLoad, whose API pauses no single download", () => {
    const cfg = { name: "x", host: "192.0.2.1", port: 0, https: false, path: "", username: "u", password: "p" };
    const deps = { setTimeout: () => undefined, clearTimeout: () => undefined, log: console };
    const without = PROGRAMS.filter(
      p =>
        !p
          .create({ ...cfg, type: p.type, apiKey: "k", device: "d", deviceId: "i" }, deps)
          .capabilities.has("itemPause"),
    );
    expect(without.map(p => p.type)).toEqual(["pyload"]);
  });

  it("finds a known type and nothing for an unknown or inherited name", () => {
    expect(programInfo("deluge")?.port).toBe(8112);
    expect(programInfo("emule")).toBeUndefined();
    expect(programInfo("constructor")).toBeUndefined();
  });

  it("throws for a type the code names but the catalog lacks", () => {
    expect(() => catalogEntry("nope" as never)).toThrow(/no entry for nope/);
  });

  it("derives the required fields from the login", () => {
    expect(needsOf(catalogEntry("jdownloader"))).toEqual(["host"]);
    expect(needsOf(catalogEntry("jdownloader-cloud"))).toEqual(["username", "password", "device"]);
    expect(needsOf(catalogEntry("deluge"))).toEqual(["host", "password"]);
    expect(needsOf(catalogEntry("sabnzbd"))).toEqual(["host", "apiKey"]);
    // the Freebox's app token comes from the pairing — a card without one cannot run
    expect(needsOf(catalogEntry("freebox"))).toEqual(["host", "apiKey"]);
    // a DSM account: user and password, the user required
    expect(needsOf(catalogEntry("downloadstation"))).toEqual(["host", "username"]);
    for (const t of ["qbittorrent", "transmission", "nzbget", "aria2", "pyload"] as const) {
      expect(needsOf(catalogEntry(t))).toEqual(["host"]);
    }
  });
});

describe("effectiveEndpoint", () => {
  it("takes the program's port and path when the row leaves them empty", () => {
    expect(effectiveEndpoint(row(), catalogEntry("transmission"))).toEqual({ port: 9091, path: "/transmission/rpc" });
  });

  it("takes the row's own port and path, with a leading and no trailing slash", () => {
    expect(effectiveEndpoint(row({ port: 443, path: "qb/" }), catalogEntry("qbittorrent"))).toEqual({
      port: 443,
      path: "/qb",
    });
  });

  it("reads a path of only slashes or blanks as empty", () => {
    expect(effectiveEndpoint(row({ path: " / " }), catalogEntry("aria2")).path).toBe("/jsonrpc");
    expect(effectiveEndpoint(row({ path: "//" }), catalogEntry("deluge")).path).toBe("");
  });
});

describe("baseUrl", () => {
  it("builds http and https", () => {
    expect(baseUrl(row(), catalogEntry("deluge"))).toBe("http://nas:8112");
    expect(baseUrl(row({ https: true, port: 8443, path: "/dl" }), catalogEntry("deluge"))).toBe("https://nas:8443/dl");
  });

  it("builds ws and wss", () => {
    expect(baseUrl(row(), catalogEntry("aria2"), "ws")).toBe("ws://nas:6800/jsonrpc");
    expect(baseUrl(row({ https: true }), catalogEntry("aria2"), "ws")).toBe("wss://nas:6800/jsonrpc");
  });

  it("puts an IPv6 address in brackets, once (review B12)", () => {
    expect(baseUrl(row({ host: "fd00::1" }), catalogEntry("deluge"))).toBe("http://[fd00::1]:8112");
    expect(baseUrl(row({ host: "[fd00::1]" }), catalogEntry("deluge"))).toBe("http://[fd00::1]:8112");
    expect(baseUrl(row({ host: "10.0.0.2" }), catalogEntry("deluge"))).toBe("http://10.0.0.2:8112");
  });
});
