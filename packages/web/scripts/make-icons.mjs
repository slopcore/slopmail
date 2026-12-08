// Writes the logo, favicons and app icons from the pixel-art envelope in envelope.mjs.
// Run: node packages/web/scripts/make-icons.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fullEnvelope, smallEnvelope, toPng, toSvg } from "./envelope.mjs";

const BG = "#0c0a12"; // tokens.css --bg (dark)
const pub = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const icons = resolve(pub, "icons");
mkdirSync(icons, { recursive: true });

const full = fullEnvelope();
const small = smallEnvelope();
writeFileSync(resolve(pub, "logo.svg"), toSvg(full));
writeFileSync(resolve(pub, "favicon.svg"), toSvg(small));
writeFileSync(resolve(icons, "favicon-32.png"), toPng(small, { size: 32, scale: 1 }));
writeFileSync(resolve(icons, "icon-192.png"), toPng(full, { size: 192, scale: 0.8, bg: BG, rounded: true }));
writeFileSync(resolve(icons, "icon-512.png"), toPng(full, { size: 512, scale: 0.8, bg: BG, rounded: true }));
// iOS needs an opaque square (it applies its own corner mask)
writeFileSync(resolve(icons, "apple-touch-icon.png"), toPng(full, { size: 180, scale: 0.8, bg: BG }));
// maskable: full-bleed background, art inside the central safe zone
writeFileSync(resolve(icons, "maskable-512.png"), toPng(full, { size: 512, scale: 0.6, bg: BG }));
// Android status-bar badge: only the alpha channel is used, so a white glyph on transparent
writeFileSync(resolve(icons, "badge-96.png"), toPng(small, { size: 96, scale: 0.9, mono: true }));
console.log("icons written to", pub);
