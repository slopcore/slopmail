# slopcore theme and sloppy-envelope logo

Short design, approved by the owner on 2026-12-08.

## Why

The web app looks boring (plain blue on white, system font). The owner wants it to feel like part of the
slopcore family (https://slopcore.io): a pixel-art, neon, arcade look, used as inspiration rather than copied.

## Decisions (the owner's)

- **Keep light mode.** The System/Light/Dark setting (`src/theme.ts`) stays. slopcore.io itself is dark only, so
  light mode gets its own "daylight" version.
- **Style: "Full arcade"** (option B in the mockups): pixel font on buttons, nav, headings and chips, monospace
  UI text, thick violet borders, hard offset shadows, glow on headings, square corners.
- **Scanlines never cover text or email content.** They go only on UI chrome (top bar, nav, buttons), as a
  background layer behind the text, never as an overlay.
- **Logo: "Leaky seal"** (option B): a sealed pixel-art envelope in the slop-bucket colours (lilac paper, black
  outline, magenta slop with cyan glints), slop oozing over the top edge and out of a gooey seal, a puddle below.

## Palette

| Token | Dark (slopcore night) | Light (daylight) |
|---|---|---|
| `--bg` | `#0c0a12` | `#f7f2ff` |
| `--surface` | `#171327` | `#ffffff` |
| `--surface-2` | `#1f1936` | `#efe6ff` |
| `--text` | `#efe6ff` | `#1b1230` |
| `--text-muted` | `#b0a0d0` | `#5e4f80` |
| `--border` (hairlines) | `#2e2550` | `#dccff5` |
| `--edge` (strong borders) | `#a06bff` | `#7c4ddb` |
| `--accent` (magenta) | `#ff4df0` | `#b5179e` |
| `--accent-2` (cyan) | `#35e8ff` | `#00788f` |
| `--on-accent` | `#12001a` | `#ffffff` |
| `--shadow` | `rgb(160 107 255 / .32)` | `rgb(124 77 219 / .28)` |
| `--danger` | a readable pink-red in each scheme |
| `--focus` | cyan in dark, the darker cyan in light |

Text colours must meet WCAG AA (4.5:1) on `--bg` and `--surface` in both schemes.

## How (builder's calls, stated to the owner)

- **Fonts.** Press Start 2P (SIL OFL) is self-hosted under `public/fonts/` with its licence; no third-party
  requests, CSP unchanged (`font-src` falls back to `default-src 'self'`). UI text uses the system monospace
  stack. Email bodies (`EmailFrame.vue`) keep their own fonts and stay light.
- **Where the pixel font goes:** buttons, nav links, page/thread headings, tag chips, section labels, the
  wordmark. Lists, forms, message headers and body copy stay monospace for readability.
- **Scanlines:** dark mode only (they look dirty on light backgrounds), as a `background-image` on the top bar,
  nav and buttons.
- **Logo pipeline.** The envelope is defined once as a pixel grid in a small Node script (no new dependencies;
  PNGs written with `node:zlib`). It generates the SVG logo, `icon-192`, `icon-512`, `maskable-512`,
  `apple-touch-icon`, a monochrome `badge-96` for notifications, and a favicon. A simplified version of the
  same envelope is used at 16/32px where the full one gets muddy.
- The logo plus a "SLOPMAIL" wordmark sits in the top bar and on the login and enrol screens.
- `theme-color` (index.html) and the manifest colours move off the old blue.
- Global look lives in `tokens.css` and `base.css`; then a pass over the components and views that set their
  own radius, shadows or fonts.

## Non-goals

Layout, the 900px breakpoint, features and behaviour do not change. Email bodies stay light on purpose.

## Approaches considered

1. **Tokens + base styles + component pass** (chosen): the existing structure already routes colour through
   tokens, so this is the smallest change that gets the full look.
2. Tokens only: cheap, but keeps rounded corners and the system font, so it would not look like slopcore.
3. A CSS framework or a separate theme layer: adds a dependency and a second source of truth; ruled out by
   the supply-chain policy.

## Verification

`npm test` and the web typecheck pass; screenshots of each screen in light and dark, at phone and desktop
widths, checked against the mockups.
