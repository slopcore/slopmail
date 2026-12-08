# CLI slopcore theme

Short design, 2026-12-08.

## Why

The web app now has the slopcore look (`2026-12-08-slopcore-theme-design.md`). The owner wants `npx slopmail`
to match: ASCII art and the same colours.

## Decisions

- **The owner picked approach B:** recolour clack's own frame (bars, diamonds, ticks), not only our text.
- **Banner (builder's call):** the leaky-envelope logo and a SLOPMAIL wordmark, printed once when the
  interactive CLI starts. The envelope is drawn in half-block characters (`▀`), with truecolour foreground and
  background, from the same `smallEnvelope()` pixel grid the web icons use. The wordmark is block-letter
  ASCII art in magenta and violet, with the version shown under it.

## How (builder's calls)

- **Colours:** the dark palette from `tokens.css`: magenta `#ff4df0`, cyan `#35e8ff`, violet `#a06bff`, muted
  `#b0a0d0`, danger `#ff6b8b`. We can't detect the terminal background, so these are used as they are. Muted
  lilac replaces clack's grey, so hint text stays readable on a white terminal too.
- **Recolouring clack:** clack hard-codes `node:util` `styleText` colours (cyan, green, grey, yellow, red,
  magenta). `createUi()` wraps `process.stdout.write` and maps the basic SGR codes clack emits (`36`, `32`,
  `90`, `33`, `31`, `35`) to truecolour equivalents. If clack changes how it prints colour, the output
  falls back to clack's defaults. Nothing breaks.
- **Our own text:** small `theme.ts` helpers (`accent`, `cyan`, `violet`, `muted`) for headings and links.
- **Turning colour off:** with `NO_COLOR` set, when stdout isn't a TTY, or in CI, there is no recolouring and
  the banner is plain ASCII without the envelope. When `COLORTERM` isn't `truecolor`/`24bit`, the nearest
  256-colour codes are used instead.
- **Art source:** a script in `packages/cli/scripts/` renders the grid into a generated `src/banner-art.ts`
  (committed). A test checks it matches the web grid, so the two logos can't drift apart.
- `--help` and `--version` output stay plain, so scripts can still parse them.

## Non-goals

No change to flows, prompts, wording or behaviour. No new dependencies.

## Approaches considered

- A: banner + our own text only. Safe, but clack's green and cyan clash with it. Not picked.
- **B: banner + recolour clack's frame (chosen).** On-theme everywhere. Relies on clack's colour codes, but
  fails safe.
- C: replace clack with our own prompts. Too much code for a visual change.

## Verification

`npm test -w packages/cli`, typecheck, and a manual run in a terminal (dark and light) with a screenshot.
