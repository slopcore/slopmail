import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import NavIcon from "../src/components/NavIcon.vue";
import { fullEnvelope, PALETTE, smallEnvelope, toPng, toSvg } from "../scripts/envelope.mjs";

const pub = resolve(import.meta.dirname, "../public");

/** Decodes an RGBA, filter-0 PNG as written by toPng into [width, height, pixels]. */
function decode(png: Buffer): [number, number, Buffer] {
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  let off = 8;
  const idat: Buffer[] = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString("ascii");
    if (type === "IDAT") idat.push(png.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) raw.copy(px, y * w * 4, y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1));
  return [w, h, px];
}

describe("envelope logo", () => {
  it("full grid is 76x64 and uses outline, halo, paper, both ends of the slime ramp and glints", () => {
    const g = fullEnvelope();
    expect(g.length).toBe(64);
    expect(g.every((r) => r.length === 76)).toBe(true);
    for (const k of ["k", "h", "p", "0", "5", "c"]) expect(g.join("")).toContain(k);
  });

  it("small grid is 24x22 with the same slime ramp", () => {
    const g = smallEnvelope();
    expect(g.length).toBe(22);
    expect(g.every((r) => r.length === 24)).toBe(true);
    for (const k of ["k", "p", "0", "c"]) expect(g.join("")).toContain(k);
  });

  it("every grid character has a palette colour", () => {
    for (const g of [fullEnvelope(), smallEnvelope()])
      for (const ch of new Set(g.join(""))) if (ch !== ".") expect(PALETTE[ch], ch).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("svg has the grid's viewBox and only palette colours", () => {
    const s = toSvg(fullEnvelope());
    expect(s).toContain('viewBox="0 0 76 64"');
    const fills = [...s.matchAll(/fill="(#[0-9a-f]{6})"/g)].map((m) => m[1]);
    expect(fills.length).toBeGreaterThan(0);
    for (const f of fills) expect(Object.values(PALETTE)).toContain(f);
  });

  it("png has the requested size and an opaque background when given one", () => {
    const [w, h, px] = decode(toPng(fullEnvelope(), { size: 192, scale: 0.8, bg: "#0c0a12" }));
    expect([w, h]).toEqual([192, 192]);
    expect([...px.subarray(0, 4)]).toEqual([0x0c, 0x0a, 0x12, 255]);
  });

  it("mono badge is a white glyph on transparent", () => {
    const [, , px] = decode(toPng(smallEnvelope(), { size: 96, scale: 0.9, mono: true }));
    let opaque = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] === 0) continue;
      opaque++;
      expect([...px.subarray(i, i + 4)]).toEqual([255, 255, 255, 255]);
    }
    expect(opaque).toBeGreaterThan(500);
  });

  it("committed logo and favicon match the generator", () => {
    expect(readFileSync(resolve(pub, "logo.svg"), "utf8")).toBe(toSvg(fullEnvelope()));
    expect(readFileSync(resolve(pub, "favicon.svg"), "utf8")).toBe(toSvg(smallEnvelope()));
  });
});

describe("nav icons", () => {
  it("has a spam icon drawn as a stroked path", () => {
    const w = mount(NavIcon, { props: { name: "spam" } });
    expect(w.get("path").attributes("d")).toMatch(/^M/);
    expect(w.get("svg").attributes("stroke")).toBe("currentColor");
  });
});
