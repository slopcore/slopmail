/**
 * The slopcore palette for the terminal, matching the web app's dark tokens (packages/web/src/styles/tokens.css).
 * clack hard-codes basic ANSI colours (cyan, green, grey, ...) with no theming hook, so installRecolor() rewrites
 * those exact codes on their way to stdout. If clack ever changes how it prints colour, the rewrite simply stops
 * matching and its default colours show through.
 */

export type ColorLevel = "none" | "256" | "truecolor";

export const PALETTE = {
  magenta: "#ff4df0",
  cyan: "#35e8ff",
  violet: "#a06bff",
  muted: "#b0a0d0",
  danger: "#ff6b8b",
} as const;

export function colorLevel(env: NodeJS.ProcessEnv, isTTY: boolean): ColorLevel {
  if (!isTTY || env.NO_COLOR !== undefined || env.CI) return "none";
  const ct = (env.COLORTERM ?? "").toLowerCase();
  return ct === "truecolor" || ct === "24bit" ? "truecolor" : "256";
}

function rgb(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

const CUBE = [0, 95, 135, 175, 215, 255];

/** Nearest colour in xterm's 6×6×6 cube. */
function ansi256(hex: string): number {
  const idx = rgb(hex).map((v) => {
    let best = 0;
    for (let i = 1; i < CUBE.length; i++) {
      if (Math.abs(CUBE[i]! - v) < Math.abs(CUBE[best]! - v)) best = i;
    }
    return best;
  });
  return 16 + 36 * idx[0]! + 6 * idx[1]! + idx[2]!;
}

function sgr(layer: 38 | 48, hex: string, level: ColorLevel): string {
  if (level === "none") return "";
  if (level === "256") return `\x1b[${layer};5;${ansi256(hex)}m`;
  return `\x1b[${layer};2;${rgb(hex).join(";")}m`;
}

export const fg = (hex: string, level: ColorLevel): string => sgr(38, hex, level);
export const bg = (hex: string, level: ColorLevel): string => sgr(48, hex, level);

/** clack's basic SGR foreground codes → slopcore colours. */
const MAP: Record<string, string> = {
  "36": PALETTE.cyan,
  "32": PALETTE.magenta,
  "90": PALETTE.muted,
  "33": PALETTE.violet,
  "31": PALETTE.danger,
  "35": PALETTE.magenta,
};

const CODE_RE = /\x1b\[(36|32|90|33|31|35)m/g;

export function recolor(chunk: string, level: ColorLevel): string {
  if (level === "none") return chunk;
  return chunk.replace(CODE_RE, (_m, code: string) => fg(MAP[code]!, level));
}

/** Wrap stream.write so string chunks are recoloured. Returns a function that restores the original. */
export function installRecolor(stream: NodeJS.WriteStream, level: ColorLevel): () => void {
  if (level === "none") return () => {};
  const original = stream.write;
  stream.write = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
    const out = typeof chunk === "string" ? recolor(chunk, level) : chunk;
    return (original as (...a: unknown[]) => boolean).call(this, out, ...rest);
  } as NodeJS.WriteStream["write"];
  return () => {
    stream.write = original;
  };
}

const wrap =
  (hex: string) =>
  (s: string, level: ColorLevel): string =>
    level === "none" ? s : `${fg(hex, level)}${s}\x1b[39m`;

export const paint = {
  accent: wrap(PALETTE.magenta),
  cyan: wrap(PALETTE.cyan),
  violet: wrap(PALETTE.violet),
  muted: wrap(PALETTE.muted),
};
