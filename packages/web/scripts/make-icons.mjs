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
// 0.85 lands on a 6px pixel step at 512 (art ~84% wide); 0.8 rounded down to 5px (~70%) and looked small
writeFileSync(resolve(icons, "icon-512.png"), toPng(full, { size: 512, scale: 0.85, bg: BG, rounded: true }));
// iOS needs an opaque square (it applies its own corner mask)
writeFileSync(resolve(icons, "apple-touch-icon.png"), toPng(full, { size: 180, scale: 0.8, bg: BG }));
// maskable: full-bleed background, art in the central safe zone. Chrome on macOS masks this one into the
// Dock squircle, so keep it as big as the safe zone allows: 0.75 gives a 5px step (~70% wide); only a few
// halo/outline pixels poke past the 40% safe-zone circle and none past 45%. (0.6 gave 4px, ~56%, too small.)
writeFileSync(resolve(icons, "maskable-512.png"), toPng(full, { size: 512, scale: 0.75, bg: BG }));
// Android status-bar badge: only the alpha channel is used, so a white glyph on transparent
writeFileSync(resolve(icons, "badge-96.png"), toPng(small, { size: 96, scale: 0.9, mono: true }));
console.log("icons written to", pub);
