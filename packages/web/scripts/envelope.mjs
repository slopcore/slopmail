// @ts-check
// The slopmail logo: a pixel-art envelope leaking slime, in the slopcore bucket's colours.
// Drawn on a character grid (one char per pixel, "." = transparent) so the same art becomes the SVG logo,
// the favicon and the PNG app icons. No dependencies beyond node:zlib. See scripts/make-icons.mjs.
import { deflateSync } from "node:zlib";

/** @type {Record<string, string>} */
export const PALETTE = {
  k: "#160c26", // outline
  h: "#c9a2ff", // lavender halo outside the outline
  P: "#e3d4fb", // paper, lit edge
  p: "#c0a5ef", // paper
  q: "#9d7fd8", // paper shade, folds
  s: "#7a5cbc", // paper deep shade
  l: "#d9c8f8", // flap face
  M: "#ffb3f8", // slime highlight
  0: "#ff4ff0", // slime ramp: hot magenta ...
  1: "#f02ee8",
  2: "#cf2cf2",
  3: "#a83dff",
  4: "#7c30e6",
  5: "#4f1fae", // ... down to deep purple
  c: "#3ef0ff", // glint
  C: "#b9fbff", // bright glint
};

const RAMP = ["0", "1", "2", "3", "4", "5"];
const SLIME = new Set([...RAMP, "M", "m", "c", "C"]);
const BAYER = [
  [0, 0.5],
  [0.75, 0.25],
];
const FOUR = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** @param {number} w @param {number} h */
function canvas(w, h) {
  const g = Array.from({ length: h }, () => Array(w).fill("."));
  /** @param {number} x @param {number} y */
  const get = (x, y) => {
    x = Math.round(x);
    y = Math.round(y);
    return (g[y] && g[y][x]) || ".";
  };
  /** @param {number} x @param {number} y @param {string} v */
  const set = (x, y, v) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x >= 0 && y >= 0 && x < w && y < h) g[y][x] = v;
  };
  return {
    g,
    w,
    h,
    get,
    set,
    /** Filled ellipse. @param {number} cx @param {number} cy @param {number} rx @param {number} ry @param {string} v */
    ell(cx, cy, rx, ry, v) {
      for (let y = -ry; y <= ry; y++)
        for (let x = -rx; x <= rx; x++) if ((x * x) / (rx * rx + 0.5) + (y * y) / (ry * ry + 0.5) <= 1) set(cx + x, cy + y, v);
    },
    /** A drip: a column `wide` px wide and `len` long, ending in a rounded blob. Drips fall straight down. */
    drip(/** @type {number} */ x, /** @type {number} */ y0, /** @type {number} */ len, wide = 2) {
      x = Math.round(x);
      y0 = Math.round(y0);
      for (let i = 0; i < len; i++) for (let j = 0; j < wide; j++) set(x + j, y0 + i, "m");
      for (let j = -1; j <= wide; j++) set(x + j, y0 + len, "m");
      for (let j = 0; j < wide; j++) set(x + j, y0 + len + 1, "m");
    },
    /** Rings every filled pixel with `v` (4-neighbour). @param {string} v */
    outline(v) {
      const src = g.map((r) => r.slice());
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          if (src[y][x] === "." && FOUR.some(([a, b]) => src[y + b] && src[y + b][x + a] && src[y + b][x + a] !== ".")) g[y][x] = v;
    },
    rows: () => g.map((r) => r.join("")),
  };
}
/** @typedef {ReturnType<typeof canvas>} Canvas */

/**
 * Paints the envelope by inverse mapping, so it can lean by `angle` radians. Returns pt(u, v) mapping envelope
 * coordinates (u across 0..W, v down 0..H) to canvas pixels.
 * @param {Canvas} c
 * @param {{ cx: number, cy: number, W: number, H: number, apex: number, angle?: number, folds?: boolean, edge?: number }} o
 */
function envelope(c, { cx, cy, W, H, apex, angle = 0, folds = true, edge = 2 }) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  /** @param {number} u @param {number} v @returns {[number, number]} */
  const pt = (u, v) => {
    const x = u - W / 2;
    const y = v - H / 2;
    return [Math.round(cx + x * cos - y * sin), Math.round(cy + x * sin + y * cos)];
  };
  /** Distance from (px,py) to segment a-b. */
  const seg = (/** @type {number[]} */ ...[px, py, ax, ay, bx, by]) => {
    const dx = bx - ax;
    const dy = by - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  };
  for (let y = 0; y < c.h; y++)
    for (let x = 0; x < c.w; x++) {
      const X = x + 0.5 - cx;
      const Y = y + 0.5 - cy;
      const u = X * cos + Y * sin + W / 2;
      const v = -X * sin + Y * cos + H / 2;
      if (u < 0 || v < 0 || u >= W || v >= H) continue;
      let col = "p";
      if (u < edge) col = "P";
      if (u > W - 2 * edge) col = "q";
      if (u > W - edge) col = "s";
      if (v > H - edge) col = "q";
      const fy = apex * (1 - Math.abs(u - W / 2) / (W / 2)); // flap edge
      if (v < fy) col = "l";
      else if (v < fy + edge * 0.7) col = "q";
      if (folds && (seg(u, v, 1, H - 1, W / 2 - 9, apex + 4) < 0.6 || seg(u, v, W - 1, H - 1, W / 2 + 9, apex + 4) < 0.6)) col = "q";
      if (Math.abs(v - fy) < 0.75 && v < apex + 0.5) col = "k";
      c.set(x, y, col);
    }
  return pt;
}

/**
 * Gives the slime volume and its gradient: hot magenta at `top`, banded (dithered only at the seams) down to deep
 * purple at `bottom`; undersides a step or two deeper, top rims highlighted.
 * @param {Canvas} c @param {number} top @param {number} bottom @param {number} bands
 */
function shade(c, top, bottom, bands = 4) {
  const src = c.g.map((r) => r.slice());
  const isS = (/** @type {number} */ x, /** @type {number} */ y) => !!src[y] && SLIME.has(src[y][x]);
  for (let y = 0; y < c.h; y++)
    for (let x = 0; x < c.w; x++) {
      if (src[y][x] !== "m") continue;
      const t = Math.max(0, Math.min(1, (y - top) / (bottom - top)));
      let L = Math.floor(t * bands + 0.2 + BAYER[y % 2][x % 2] * 0.45);
      if (!isS(x, y + 1)) L += 2;
      else if (!isS(x, y + 2) || !isS(x + 1, y)) L += 1;
      else if (!isS(x, y - 1) || (!isS(x - 1, y) && !isS(x - 1, y - 1))) {
        c.g[y][x] = L <= 1 ? "M" : RAMP[L - 1];
        continue;
      }
      c.g[y][x] = RAMP[Math.min(5, L)];
    }
}

/** Paints `v` over slime pixels only. @param {Canvas} c @param {number[][]} list [x, y, n, vertical] @param {string} v */
function over(c, list, v) {
  for (const [x, y, n = 1, vert = 0] of list)
    for (let i = 0; i < n; i++) {
      const X = vert ? x : x + i;
      const Y = vert ? y + i : y;
      if (SLIME.has(c.get(X, Y))) c.set(X, Y, v);
    }
}

/** A bubble, drawn after the outlines: its own thin outline, no halo. @param {Canvas} c */
function bubble(c, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ r) {
  if (r === 0) return c.set(x, y, "C");
  /** @type {number[][]} */
  const pts = [];
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (i * i + j * j <= r * r + r) pts.push([x + i, y + j]);
  for (const [a, b] of pts) for (const [dx, dy] of FOUR) if (c.get(a + dx, b + dy) === ".") c.set(a + dx, b + dy, "k");
  for (const [a, b] of pts) c.set(a, b, "1");
  c.set(x - Math.ceil(r / 2), y - Math.ceil(r / 2), "M");
  if (r > 1) c.set(x + 1, y + 1, "3");
}

/** The full logo: the leaky-seal envelope leaning a few degrees, 76x64. Round-4 "B1 · Rich, leaning". */
export function fullEnvelope() {
  const c = canvas(76, 64);
  const W = 52;
  const EH = 33;
  const apex = 19;
  const cx = 38;
  const cy = 33;
  const top = cy - EH / 2;
  const py = cy + EH / 2 + 3; // puddle line

  c.ell(cx - 1, py, 30, 3, "m");
  c.ell(cx + 22, py + 1, 10, 2, "m");
  c.ell(cx - 24, py + 1, 8, 2, "m");
  const pt = envelope(c, { cx, cy, W, H: EH, apex, angle: -0.1 });
  // goo along the top edge, then lumps
  for (let u = -1; u <= W; u++) {
    const [x, y] = pt(u, 1);
    c.ell(x, y, 1, 2, "m");
  }
  for (const [u, r, ry, lift] of [
    [5, 5, 3, 0],
    [16, 4, 3, 1],
    [28, 8, 5, 2],
    [41, 6, 4, 1],
    [50, 4, 3, 0],
  ]) {
    const [x, y] = pt(u, 0);
    c.ell(x, y - lift, r, ry, "m");
  }
  for (const [u, len, w] of [
    [2, 10, 3],
    [12, 5, 2],
    [25, 2, 2],
    [40, EH - 4, 3],
    [49, 7, 2],
  ]) {
    const [x, y] = pt(u, 3);
    c.drip(x, y, len, w);
  }
  const [sx, sy] = pt(W / 2, apex); // gooey seal
  c.ell(sx, sy, 5, 4, "m");
  c.drip(sx - 1, sy + 4, 7, 3);

  shade(c, top - 8, py + 3);
  over(
    c,
    [
      [cx - 6, top - 7, 4],
      [cx - 7, top - 6, 2],
      [cx - 22, top - 4, 3],
      [cx + 9, top - 5, 3],
      [sx - 2, sy - 2, 2],
      [cx - 10, py - 1, 6],
      [cx + 12, py - 1, 4],
    ],
    "M",
  );
  const [lx, ly] = pt(40, 3); // cyan core down the long drip
  over(
    c,
    [
      [cx - 3, top - 6, 3],
      [cx - 19, top - 3, 2],
      [cx + 11, top - 4, 2],
      [sx - 3, sy - 1, 2],
      [cx - 25, py, 3],
      [cx - 4, py + 1, 4],
      [cx + 15, py, 3],
      [cx + 25, py + 1, 2],
      [lx + 1, ly + 4, 5, 1],
      [lx + 1, ly + 13, 3, 1],
    ],
    "c",
  );
  c.outline("k");
  c.outline("h");
  bubble(c, cx + 12, 4, 2);
  bubble(c, cx - 14, 7, 1);
  bubble(c, cx + 27, 9, 1);
  bubble(c, cx + 34, py + 2, 1);
  bubble(c, 3, py + 1, 0);
  bubble(c, cx + 6, 2, 0);
  return c.rows();
}

/** Crops a grid to the bounding box of its filled cells. */
function trim(/** @type {string[]} */ grid) {
  const ys = grid.flatMap((row, y) => (/[^.]/.test(row) ? [y] : []));
  if (!ys.length) return grid;
  let x0 = Infinity;
  let x1 = -1;
  for (const row of grid) {
    const m = row.match(/^\.*/)?.[0].length ?? 0;
    if (m < row.length) {
      x0 = Math.min(x0, m);
      x1 = Math.max(x1, row.length - (row.match(/\.*$/)?.[0].length ?? 0) - 1);
    }
  }
  return grid.slice(ys[0], ys[ys.length - 1] + 1).map((row) => row.slice(x0, x1 + 1));
}

/** The small logo for 16–32px: the same leaky seal, level, fewer details, 24x22. */
export function smallEnvelope() {
  const c = canvas(24, 22);
  const cx = 12;
  const cy = 12;
  c.ell(cx, 19, 10, 1, "m");
  const pt = envelope(c, { cx, cy, W: 18, H: 12, apex: 7, folds: false, edge: 1 });
  for (let u = 0; u < 18; u++) {
    const [x, y] = pt(u, 0);
    c.ell(x, y, 0, 1, "m");
  }
  c.ell(cx - 1, 5, 4, 2, "m");
  c.ell(cx + 6, 6, 2, 1, "m");
  for (const [u, len, w] of [
    [1, 5, 2],
    [14, 9, 2],
  ]) {
    const [x, y] = pt(u, 1);
    c.drip(x, y, len, w);
  }
  const [sx, sy] = pt(9, 7);
  c.ell(sx, sy, 2, 1, "m");
  shade(c, 3, 20, 3);
  over(c, [[cx - 3, 4, 2], [cx + 9, 11, 2, 1], [cx - 5, 19, 2]], "c");
  c.outline("k");
  return c.rows();
}

/** SVG for a grid: one rect per run of same-coloured pixels in a row. @param {string[]} grid */
export function toSvg(grid) {
  const h = grid.length;
  const w = grid[0].length;
  let r = "";
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      const v = grid[y][x];
      let n = 1;
      while (x + n < w && grid[y][x + n] === v) n++;
      if (v !== ".") r += `<rect x="${x}" y="${y}" width="${n}" height="1" fill="${PALETTE[v]}"/>`;
      x += n;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges">${r}</svg>\n`;
}

// ---- PNG ----------------------------------------------------------------------------------------------------

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
/** @param {Buffer} buf */
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
/** @param {string} type @param {Buffer} data */
const chunk = (type, data) => {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
};
/** @param {string} hex @returns {[number, number, number]} */
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/**
 * Square RGBA PNG of a grid, scaled by a whole number of pixels per grid cell and centred.
 * @param {string[]} grid
 * @param {{ size: number, scale: number, bg?: string, mono?: boolean, rounded?: boolean }} o
 *   scale: fraction of the canvas the art spans; bg: opaque background (else transparent);
 *   mono: white wherever the grid is filled (notification badges use alpha only); rounded: rounded-square mask.
 */
export function toPng(grid, { size, scale, bg, mono = false, rounded = false }) {
  grid = trim(grid); // blank margins would cost a whole pixel step at small sizes
  const gh = grid.length;
  const gw = grid[0].length;
  const ps = Math.max(1, Math.floor((size * scale) / Math.max(gw, gh)));
  const ox = Math.floor((size - gw * ps) / 2);
  const oy = Math.floor((size - gh * ps) / 2);
  const back = bg ? [...rgb(bg), 255] : [0, 0, 0, 0];
  const r = size * 0.18;
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      let px = back;
      const gx = Math.floor((x - ox) / ps);
      const gy = Math.floor((y - oy) / ps);
      const v = x >= ox && y >= oy && gx < gw && gy < gh ? grid[gy][gx] : ".";
      if (v !== ".") px = mono ? [255, 255, 255, 255] : [...rgb(PALETTE[v]), 255];
      if (rounded) {
        const cx = Math.min(Math.max(x + 0.5, r), size - r);
        const cy = Math.min(Math.max(y + 0.5, r), size - r);
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 > r * r) px = [0, 0, 0, 0];
      }
      row.set(px, 1 + x * 4);
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
