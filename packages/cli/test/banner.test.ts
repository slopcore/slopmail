import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { BANNER_PALETTE, BANNER_ROWS } from "../src/banner-art.js";
import { renderBanner } from "../src/banner.js";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const here = path.dirname(fileURLToPath(import.meta.url));

describe("banner art", () => {
  it("matches the web app's small envelope (regenerate with scripts/make-banner.mjs)", async () => {
    const url = pathToFileURL(path.resolve(here, "../../web/scripts/envelope.mjs")).href;
    const web = (await import(url)) as {
      smallEnvelope(): string[];
      PALETTE: Record<string, string>;
    };
    expect([...BANNER_ROWS]).toEqual(web.smallEnvelope());
    for (const ch of new Set(BANNER_ROWS.join(""))) {
      if (ch === ".") continue;
      expect(BANNER_PALETTE[ch], `colour for "${ch}"`).toBe(web.PALETTE[ch]);
    }
  });
});

describe("renderBanner", () => {
  it("is plain ASCII with no colour", () => {
    const out = renderBanner("1.2.3", "none", 80);
    expect(out).not.toContain("\x1b");
    expect(out).toMatch(/^[\x20-\x7e\n]*$/);
    expect(out).toContain("1.2.3");
    // first row of the S, L, O, P block letters
    expect(out).toContain(" ### #     ##  ### ");
    expect(out.endsWith("\n")).toBe(true);
  });

  it("draws the envelope beside the wordmark in colour", () => {
    const out = renderBanner("1.2.3", "truecolor", 80);
    expect(out).toContain("▀");
    expect(out).toContain("38;2;");
    expect(out).toContain("1.2.3");
    const lines = out.trimEnd().split("\n");
    expect(lines.length).toBe(Math.ceil(BANNER_ROWS.length / 2));
    for (const line of lines) expect(strip(line).length).toBeLessThanOrEqual(80);
  });

  it("drops the envelope when the terminal is narrow", () => {
    const out = renderBanner("1.2.3", "truecolor", 50);
    expect(out).not.toMatch(/[▀▄]/);
    expect(out).toContain("1.2.3");
    for (const line of out.trimEnd().split("\n")) expect(strip(line).length).toBeLessThanOrEqual(50);
  });

  it("falls back to a one-line name when even the wordmark won't fit", () => {
    const out = renderBanner("1.2.3", "none", 30);
    expect(out).toContain("SLOPMAIL");
    for (const line of out.trimEnd().split("\n")) expect(line.length).toBeLessThanOrEqual(30);
  });
});
