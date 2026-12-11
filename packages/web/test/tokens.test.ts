import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Reads every `--name: light-dark(A, B)` token from tokens.css and checks the spec's palette and WCAG contrast.
const css = readFileSync(resolve(import.meta.dirname, "../src/styles/tokens.css"), "utf8");
const tokens: Record<string, [string, string]> = {};
for (const m of css.matchAll(/(--[\w-]+):\s*light-dark\(\s*([^,]+?),\s*(.+?)\s*\);/g)) tokens[m[1]!] = [m[2]!.trim(), m[3]!.trim()];

function rgb(c: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(c);
  if (!m) throw new Error(`not a hex colour: ${c}`);
  return [0, 2, 4].map((i) => parseInt(m[1]!.slice(i, i + 2), 16)) as [number, number, number];
}
function lum(c: string): number {
  const [r, g, b] = rgb(c).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}
const SCHEMES = [
  ["light", 0],
  ["dark", 1],
] as const;
const tok = (name: string, i: 0 | 1) => {
  const t = tokens[name];
  if (!t) throw new Error(`missing token ${name}`);
  return t[i];
};

describe("colour tokens", () => {
  it("use the spec's palette", () => {
    expect(tokens["--bg"]).toEqual(["#f7f2ff", "#0c0a12"]);
    expect(tokens["--surface"]).toEqual(["#ffffff", "#171327"]);
    expect(tokens["--surface-2"]).toEqual(["#efe6ff", "#1f1936"]);
    expect(tokens["--text"]).toEqual(["#1b1230", "#efe6ff"]);
    expect(tokens["--text-muted"]).toEqual(["#5e4f80", "#b0a0d0"]);
    expect(tokens["--edge"]).toEqual(["#7c4ddb", "#a06bff"]);
    expect(tokens["--accent"]).toEqual(["#b5179e", "#ff4df0"]);
    expect(tokens["--accent-2"]).toEqual(["#006b80", "#35e8ff"]);
  });

  for (const [scheme, i] of SCHEMES) {
    it(`text colours are readable on the backgrounds (${scheme})`, () => {
      for (const fg of ["--text", "--text-muted", "--accent", "--accent-2", "--danger", "--ok", "--warn"])
        for (const bg of ["--bg", "--surface", "--surface-2"])
          expect(contrast(tok(fg, i), tok(bg, i)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tok("--on-accent", i), tok("--accent", i)), "--on-accent on --accent").toBeGreaterThanOrEqual(4.5);
    });

    it(`focus ring and strong borders stand out (${scheme})`, () => {
      for (const bg of ["--bg", "--surface"]) {
        expect(contrast(tok("--focus", i), tok(bg, i)), `--focus on ${bg}`).toBeGreaterThanOrEqual(3);
        expect(contrast(tok("--edge", i), tok(bg, i)), `--edge on ${bg}`).toBeGreaterThanOrEqual(3);
      }
    });
  }

  it("scanlines are transparent in light, whichever way the scheme was chosen", () => {
    expect(tokens["--scan"]?.[0]).toBe("transparent");
    expect(tokens["--scan"]?.[1]).not.toBe("transparent");
  });
});
