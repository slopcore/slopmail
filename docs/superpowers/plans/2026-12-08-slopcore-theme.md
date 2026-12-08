# slopcore theme Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the slopmail PWA in a "full arcade" slopcore look (light and dark) with a pixel-art leaky-envelope logo and icons.

**Architecture:** Colours stay in `tokens.css` (`light-dark()`); global shape/typography rules in `base.css`; a few
shared utility classes (`.pixel`, `.chrome`) for the pixel font and scanlines; then a component pass. The logo is a
pixel grid in a dependency-free Node script that emits the SVG logo, favicons and PNG icons.

**Tech Stack:** Vue 3, plain CSS, vitest + happy-dom, Node (`node:zlib`) for icons, Playwright for screenshots.

**Spec:** `docs/superpowers/specs/2026-12-08-slopcore-theme-design.md`

## Global Constraints

- No new npm dependencies. No third-party requests at runtime; CSP in `public/_headers` unchanged.
- Colours only as tokens in `src/styles/tokens.css` via `light-dark()`; no hard-coded colours in components
  (exception: logo art and the white email body in `EmailFrame.vue`).
- Palette values exactly as the spec's table. Text tokens meet 4.5:1 on `--bg` and `--surface` in both schemes.
- Scanlines: dark mode only, only as a `background-image` on chrome (top bar, nav, buttons). Never an overlay,
  never on the message list, reading pane, compose form or email body.
- Pixel font (Press Start 2P, self-hosted, OFL) only on: buttons, nav links, headings, tag chips, section labels,
  wordmark. Other UI text: system monospace stack `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace`.
- Keep: layout, the `min-width: 900px` breakpoint, 24px/44px target sizes, `rem`-based type, safe-area insets.
- Commits: `feat(web): …` for the shipped change, `test:`/`docs:` for the rest; trailer
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- **Forced theme vs OS theme**: choosing Light on a dark-mode OS (and vice versa) must give the full light (dark)
  look, including no scanlines in forced light. Scanlines must key off the resolved scheme, not
  `prefers-color-scheme` alone → Task 2 test on the `.chrome` rule.
- **Large OS text size / browser zoom**: Press Start 2P is wide; buttons and nav labels must wrap or fit, not
  overflow, at 200% text → Task 4 screenshot at 200% zoom on a 390px phone.
- **Long unbroken content** (long subjects, addresses, tag names) in monospace must still truncate/wrap → Task 4
  screenshot with a long subject fixture.
- **Focus visibility**: keyboard focus ring visible on magenta buttons and on the dark/light surfaces → Task 2
  contrast test covers `--focus` against `--bg` and `--accent`.
- **Notification badge**: `badge-96.png` must stay a white glyph on transparent (Android uses alpha only) →
  Task 1 test.

---

### Task 1: Envelope logo and icons

**Files:**
- Modify (rewrite): `packages/web/scripts/make-icons.mjs`
- Create: `packages/web/scripts/envelope.mjs`
- Create (generated): `packages/web/public/logo.svg`, `public/favicon.svg`, `public/icons/favicon-32.png`;
  regenerate `public/icons/{icon-192,icon-512,maskable-512,apple-touch-icon,badge-96}.png`
- Modify: `packages/web/index.html` (favicon links)
- Test: `packages/web/test/icons.test.ts`

**Interfaces:**
- Produces: `envelope.mjs` exports
  - `PALETTE: Record<string, string>`: the round-4 palette (outline `k`, halo `h`, paper `P p q s l`, slime
    highlight `M`, slime ramp `0`–`5` from `#ff4ff0` to `#4f1fae`, glints `c C`).
  - `fullEnvelope(): string[]`: the owner's pick, round 4 "B1 · Rich, leaning": 76×64, one char per pixel,
    `.` transparent. Port `build({ angle: -0.1 })` and its helpers (`envelope` inverse-mapped lean, `shade`
    magenta→purple banded gradient, `gloss`, `cyan`, `bubble`, `topSlop`, `drips`, `seal`) from
    `.superpowers/brainstorm/23462-1796735405/content/logo-v5.html` to Node.
  - `smallEnvelope(): string[]`: simplified level leaky seal, 24×22, same palette and gradient, for 16–32px.
  - `toSvg(grid: string[]): string`: `<svg viewBox="0 0 W H" shape-rendering="crispEdges">` with one `<rect>`
    per run of same-coloured pixels in a row.
  - `toPng(grid, opts: { size: number; scale: number; bg?: string; mono?: boolean; rounded?: boolean }): Buffer`:
    nearest-neighbour, integer pixel size `floor(size*scale/W)`, centred; `mono` = white wherever the grid is
    not `.`, transparent elsewhere.
- Produces files: `/logo.svg` (full), `/favicon.svg` (small), icons on background `#0c0a12`.

- [ ] **Step 1: Write the failing test** `test/icons.test.ts`

```ts
import { fullEnvelope, smallEnvelope, toPng, toSvg, PALETTE } from "../scripts/envelope.mjs";
it("full grid is 76x64 and uses outline, paper, slop and glint", () => {
  const g = fullEnvelope();
  expect(g.length).toBe(64); expect(g.every((r) => r.length === 76)).toBe(true);
  for (const k of ["k", "h", "p", "0", "5", "c"]) expect(g.join("")).toContain(k);
});
it("small grid is 24x22", () => { const g = smallEnvelope(); expect(g.length).toBe(22); expect(g[0].length).toBe(24); });
it("svg has viewBox and only palette colours", () => {
  const s = toSvg(fullEnvelope());
  expect(s).toContain('viewBox="0 0 76 64"');
  for (const m of s.matchAll(/fill="(#[0-9a-f]{6})"/g)) expect(Object.values(PALETTE)).toContain(m[1]);
});
it("png has the requested size", () => {
  const b = toPng(fullEnvelope(), { size: 192, scale: 0.8, bg: "#0c0a12" });
  expect(b.subarray(1, 4).toString()).toBe("PNG"); expect(b.readUInt32BE(16)).toBe(192); expect(b.readUInt32BE(20)).toBe(192);
});
it("mono badge is white on transparent", () => { /* inflate IDAT, assert every pixel is (255,255,255,255) or alpha 0, and some are opaque */ });
it("committed icons match the generator", () => { /* read public/logo.svg and public/favicon.svg, expect === toSvg(...) */ });
```

- [ ] **Step 2: Run** `npm test -w packages/web -- icons` → FAIL (module not found).
- [ ] **Step 3: Implement `envelope.mjs`**: port the canvas helpers (`rect`, `line`, `ell`, `poly`, `outline`,
  `drip`) from the mockup; keep the existing PNG encoder (crc/chunk) from `make-icons.mjs` here. Add a
  `// @ts-check` + JSDoc types, or a sibling `envelope.d.mts`, so vue-tsc accepts the test import.
- [ ] **Step 4: Rewrite `make-icons.mjs`** to write: `public/logo.svg` (full), `public/favicon.svg` (small),
  `icons/favicon-32.png` (small, size 32, scale 1, transparent), `icon-192`/`icon-512` (full, scale 0.8, bg
  `#0c0a12`, rounded), `apple-touch-icon` (full, 180, scale 0.8, opaque square), `maskable-512` (full, scale 0.6,
  full-bleed bg), `badge-96` (small, scale 0.9, mono). Run `node packages/web/scripts/make-icons.mjs`.
- [ ] **Step 5:** In `index.html` add `<link rel="icon" href="/favicon.svg" type="image/svg+xml">` and
  `<link rel="icon" href="/icons/favicon-32.png" sizes="32x32">`.
- [ ] **Step 6: Run** `npm test -w packages/web && npm run typecheck -w packages/web` → PASS. Look at
  `icon-512.png` and `badge-96.png` with the Read tool.
- [ ] **Step 7: Commit** `feat(web): pixel-art leaky envelope logo and icons`.

### Task 2: Palette, font and global styles

**Files:**
- Create: `packages/web/public/fonts/PressStart2P-latin.woff2`, `public/fonts/OFL.txt`
- Modify: `src/styles/tokens.css`, `src/styles/base.css`, `index.html` (theme-color), `src/theme.ts`,
  `public/manifest.webmanifest` (`background_color` `#0c0a12`, `theme_color` `#0c0a12`)
- Test: `test/tokens.test.ts`, `test/theme.test.ts`

**Interfaces:**
- Produces tokens: `--bg --surface --surface-2 --text --text-muted --border --edge --accent --accent-2
  --on-accent --shadow --danger --focus` (values per spec table) and `--font-pixel`, `--font-mono`.
- Produces classes in `base.css`: `.pixel` (pixel font, uppercase, `letter-spacing: .04em`, `line-height: 1.6`,
  size `0.625rem`); `.chrome` (scanline `background-image` when the resolved scheme is dark).
- Produces `theme.ts`: `setTheme`/`initTheme` also set `<meta name="theme-color">` content to `#0c0a12` (dark),
  `#f7f2ff` (light), and for "system" leave the two media-qualified metas from `index.html` in place.

- [ ] **Step 1: Write failing `test/tokens.test.ts`**: read `tokens.css` as text, parse each
  `--name: light-dark(A, B)`, compute WCAG contrast. Assert ≥ 4.5 for `--text`, `--text-muted`, `--accent`,
  `--accent-2`, `--danger` on `--bg` and `--surface`, per scheme; ≥ 4.5 for `--on-accent` on `--accent`; ≥ 3 for
  `--focus` on `--bg`. Also assert the spec's exact values for `--bg`, `--accent`, `--accent-2` in both schemes, and that `--scan`
  is `light-dark(transparent, …)` (no scanlines in light, whichever way the scheme was chosen).
- [ ] **Step 2: Add to `test/theme.test.ts`**: `setTheme("dark")` → a `meta[name=theme-color]` has `#0c0a12`;
  `setTheme("light")` → `#f7f2ff`.
- [ ] **Step 3: Run** → both FAIL.
- [ ] **Step 4: Font.** Fetch the latin woff2 for Press Start 2P from the Google Fonts css2 API (modern browser
  UA) into `public/fonts/`, and its OFL licence text from the google/fonts repo (`ofl/pressstart2p/OFL.txt`).
  `@font-face { font-family: "Press Start 2P"; src: url(/fonts/PressStart2P-latin.woff2) format("woff2");
  font-display: swap; }` at the top of `base.css`. Check the service worker precache picks it up (it uses the
  build's asset list; if `public/` files are not in it, add `/fonts/…` and `/logo.svg` to the list in `sw.js`).
- [ ] **Step 5: tokens.css** to the spec table (`--danger`: pick values passing the test, e.g. `#c0213f` /
  `#ff6b8b`; `--focus`: `#00788f` / `#35e8ff`).
- [ ] **Step 6: base.css**: body font `--font-mono`; `--radius: 0`; `--border-w: 2px`; buttons: `.pixel`
  typography, `2px solid var(--edge)`, `box-shadow: 3px 3px 0 var(--shadow)`, hover `translate(-1px,-1px)` with
  a bigger shadow, active `translate(1px,1px)` with shadow `1px 1px` (drop the `scale` rule); a primary
  variant `.primary` (accent fill, `--on-accent` text). Inputs: `2px solid var(--border)`, focus border
  `--edge`. h1/h2: pixel font, `text-shadow: 2px 2px 0` accent at 35% (light) / full accent (dark).
  Dialog: `3px solid var(--edge)`, `box-shadow: 6px 6px 0 var(--shadow)`. Links: `--accent-2`.
  `.chrome` scanlines: `repeating-linear-gradient(to bottom, rgb(0 0 0 / .18) 0 1px, transparent 1px 4px)`,
  with the line colour from a token `--scan: light-dark(transparent, rgb(0 0 0 / .18))` (in tokens.css), so it
  follows the forced `color-scheme`, not `prefers-color-scheme` (`light-dark()` takes colours only, hence the
  token for the colour rather than the whole gradient).
  Body background: dark gets slopcore's violet top bloom via `radial-gradient(… light-dark(rgb(160 107 255 / .10), rgb(160 107 255 / .16)) …)`.
- [ ] **Step 7: theme-color.** `index.html`: replace the blue meta with
  `<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f2ff">` and the dark one
  `#0c0a12`; implement the `theme.ts` behaviour above.
- [ ] **Step 8: Run** `npm test -w packages/web && npm run typecheck -w packages/web` → PASS.
- [ ] **Step 9: Commit** `feat(web): slopcore palette, pixel font and arcade controls`.

### Task 3: App shell and brand

**Files:**
- Modify: `src/components/AppShell.vue`, `src/views/LoginView.vue`, `src/views/EnrollView.vue`,
  `src/components/NavIcon.vue` (stroke stays, `stroke-linecap/linejoin` → `square`/`miter` for a pixel feel)
- Test: `test/login-view.test.ts`, `test/secondary-views.test.ts` (or a new `test/app-shell.test.ts`)

**Interfaces:**
- Consumes: `.pixel`, `.chrome`, `.primary`, tokens from Task 2; `/logo.svg` from Task 1.

- [ ] **Step 1: Failing tests**: AppShell renders `img[src="/logo.svg"]` with `alt=""` inside the header next to
  text "SLOPMAIL" (`.wordmark`); LoginView renders `img[src="/logo.svg"]` and its heading.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Header (`.top`): `.chrome`, `--surface` background, bottom `3px solid var(--edge)`,
  brand = logo (28px tall, `image-rendering: pixelated`) + `.wordmark` (pixel font, dark: `text-shadow 2px 2px 0
  var(--accent), -1px -1px 0 var(--accent-2)`; light: accent at 35%). Compose = `.primary`. Nav: `.chrome`,
  links in `.pixel`, active link `--surface-2` background + `inset 3px 0 0 var(--accent)`, unread counts in
  `--accent-2` bold, section labels `.pixel` in `--text-muted`. On phones the popover nav gets
  `3px solid var(--edge)` and `6px 6px 0 var(--shadow)`. Login/Enroll: logo centred (≤ 200px wide), dark-mode
  glow `filter: drop-shadow(0 0 10px rgb(255 77 240 / .5))` gated on the dark scheme the same way as `.chrome`.
- [ ] **Step 4: Run** tests + typecheck → PASS.
- [ ] **Step 5: Commit** `feat(web): logo and arcade chrome in the app shell`.

### Task 4: Component pass and visual check

**Files:**
- Modify: every component/view that sets its own radius, shadow, font or colour mix:
  `AttachmentList.vue`, `MessageCard.vue`, `ThreadRow.vue`, `RecipientInput.vue`, `RuleDialog.vue`,
  `NewAddressBanner.vue`, `UpdateBanner.vue`, `UpdatePanel.vue`, `MailboxView.vue`, `ThreadView.vue`,
  `ComposeView.vue`, `SearchView.vue`, `TagsView.vue`, `AddressesView.vue`, `SettingsView.vue`
- Create: `packages/web/e2e/theme-screens.spec.ts` (screenshot sweep, not a CI gate)

- [ ] **Step 1: Restyle**, matching mockup B: thread rows (unread = 7px accent square + bold, selected =
  `--surface-2` + `inset 3px 0 0 var(--accent-2)`), tag chips `.pixel` at `0.5rem` in `--accent-2` with a 1px
  border, list/reader divider `3px dashed var(--edge)` on wide screens, message cards `2px solid var(--edge)` +
  `5px 5px 0 var(--shadow)`, thread subject heading pixel font, banners as bordered panels with the accent
  stripe. Remove leftover `border-radius` and hard-coded colours. `EmailFrame.vue` keeps white and gets no
  scanlines.
- [ ] **Step 2: Screenshot sweep** with Playwright against the Vite dev server, mocking `/api/` (match on
  `url.pathname.startsWith("/api/")`), including a 120-char unbroken subject and a long tag name: login,
  mailbox with reader open, compose, settings, tags, addresses; × light/dark (force via `localStorage
  slopmail.theme`) × 1280×800 and 390×844, plus 390×844 at 200% text (`page.addStyleTag` raising root size or
  Chrome zoom). Save to the scratchpad and inspect each: no overflow, no striped text, readable contrast.
- [ ] **Step 3: Run** `npm test && npm run typecheck -w packages/web && npm run build` → PASS.
- [ ] **Step 4: Commit** `feat(web): arcade styling across views` and `test(web): theme screenshot sweep`.
