import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deviceIcon, ICON_BY_TYPE, ICON_URI_PREFIX, normaliseLineEndings } from "./device-icons";
import { PROGRAMS } from "./programs/registry";

const DIR = join(__dirname, "..", "..", "admin", "icons");
const decode = (uri: string): string => Buffer.from(uri.slice(ICON_URI_PREFIX.length), "base64").toString("utf8");
/**
 * @param file pictogram file name in admin/icons
 * @returns the file as the repository holds it (LF) — a Windows checkout has CRLF, which the URI must not carry
 */
const readLf = (file: string): string => readFileSync(join(DIR, file), "utf8").replace(/\r\n/g, "\n");

describe("device pictograms (CLAUDE_PATTERNS.md § Geräte-Piktogramme)", () => {
  it("embeds the file's bytes as an inline data URI", () => {
    const uri = deviceIcon("qbittorrent");
    expect(uri?.startsWith(ICON_URI_PREFIX)).toBe(true);
    expect(decode(String(uri))).toBe(readLf("torrent.svg"));
  });

  it("gives every program type its file and never a path", () => {
    for (const p of PROGRAMS) {
      const uri = deviceIcon(p.type);
      expect([p.type, uri?.startsWith(ICON_URI_PREFIX)]).toEqual([p.type, true]);
      expect(decode(String(uri))).toBe(readLf(ICON_BY_TYPE[p.type]));
    }
  });

  it("shares one file among the torrent programs and one among the usenet programs", () => {
    expect(ICON_BY_TYPE.transmission).toBe(ICON_BY_TYPE.qbittorrent);
    expect(ICON_BY_TYPE.deluge).toBe(ICON_BY_TYPE.qbittorrent);
    expect(ICON_BY_TYPE.nzbget).toBe(ICON_BY_TYPE.sabnzbd);
    expect(ICON_BY_TYPE["jdownloader-cloud"]).toBe(ICON_BY_TYPE.jdownloader);
  });

  it("gives the same URI for a CRLF checkout (Windows runner)", () => {
    const svg = readLf("aria2.svg");
    expect(normaliseLineEndings(svg.replace(/\n/g, "\r\n"))).toBe(svg);
  });

  it("returns the same value every time", () => {
    expect(deviceIcon("pyload")).toBe(deviceIcon("pyload"));
  });

  it("leaves an unknown or inherited type without a pictogram", () => {
    expect(deviceIcon("emule")).toBeUndefined();
    expect(deviceIcon(undefined)).toBeUndefined();
    expect(deviceIcon("constructor")).toBeUndefined();
    expect(deviceIcon("toString")).toBeUndefined();
  });

  it("has a file for every map entry and no orphan file", () => {
    const files = readdirSync(DIR)
      .filter(f => f.endsWith(".svg"))
      .sort();
    expect([...new Set(Object.values(ICON_BY_TYPE))].sort()).toEqual(files);
  });

  // the tree the running adapter wrote (npm run test:inventory), not what deviceIcon() returns here
  it("gives every device of the object inventory a pictogram that decodes to one of the files", () => {
    const objects = JSON.parse(readFileSync(join(DIR, "..", "..", "test", "objects.inventory.json"), "utf8")) as Record<
      string,
      { type: string; common?: { icon?: string } }
    >;
    const files = readdirSync(DIR).map(readLf);
    const devices = Object.entries(objects).filter(([, o]) => o.type === "device");
    expect(devices.length).toBeGreaterThan(0);
    for (const [id, o] of devices) {
      const icon = String(o.common?.icon ?? "");
      expect([id, icon.startsWith(ICON_URI_PREFIX) && files.includes(decode(icon))]).toEqual([id, true]);
    }
  });

  it("draws only with currentColor or none — a fixed colour vanishes in one theme family", () => {
    for (const f of readdirSync(DIR).filter(n => n.endsWith(".svg"))) {
      const svg = readFileSync(join(DIR, f), "utf8");
      const colours = [...svg.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map(m => m[1]);
      expect([f, colours.filter(c => c !== "currentColor" && c !== "none")]).toEqual([f, []]);
      expect([f, /#[0-9a-f]{3,8}\b|rgb\(|\bblack\b|\bwhite\b/i.test(svg)]).toEqual([f, false]);
    }
  });

  it("uses no element the object browser renders 0 px wide", () => {
    for (const f of readdirSync(DIR).filter(n => n.endsWith(".svg"))) {
      const inner = readFileSync(join(DIR, f), "utf8").replace(/^<svg[^>]*>/, "");
      expect([f, /<(rect|image|use|svg|foreignObject)\b/.test(inner)]).toEqual([f, false]);
    }
  });

  it("draws for a 64 box with stroke 4", () => {
    for (const f of readdirSync(DIR).filter(n => n.endsWith(".svg"))) {
      const root = /^<svg[^>]*>/.exec(readFileSync(join(DIR, f), "utf8"))?.[0] ?? "";
      expect([f, root.includes('viewBox="0 0 64 64"') && root.includes('stroke-width="4"')]).toEqual([f, true]);
    }
  });

  it("the CRLF proof: every file rewritten with CRLF still gives the same URIs", () => {
    const files = readdirSync(DIR).filter(n => n.endsWith(".svg"));
    const before = Object.fromEntries(files.map(f => [f, readFileSync(join(DIR, f), "utf8")]));
    try {
      for (const f of files) {
        writeFileSync(join(DIR, f), readLf(f).replace(/\n/g, "\r\n"));
      }
      for (const f of files) {
        const svg = normaliseLineEndings(readFileSync(join(DIR, f), "utf8"));
        expect(svg).toBe(before[f].replace(/\r\n/g, "\n"));
      }
    } finally {
      for (const f of files) {
        writeFileSync(join(DIR, f), before[f]);
      }
    }
  });
});
