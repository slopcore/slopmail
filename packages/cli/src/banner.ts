import { BANNER_PALETTE, BANNER_ROWS } from "./banner-art.js";
import { bg, fg, paint, type ColorLevel } from "./theme.js";

/** Block letters for SLOPMAIL, 5 rows high. */
const FONT: Record<string, string[]> = {
  S: [" ###", "#   ", " ## ", "   #", "### "],
  L: ["#   ", "#   ", "#   ", "#   ", "####"],
  O: [" ## ", "#  #", "#  #", "#  #", " ## "],
  P: ["### ", "#  #", "### ", "#   ", "#   "],
  M: ["#   #", "## ##", "# # #", "#   #", "#   #"],
  A: [" ## ", "#  #", "####", "#  #", "#  #"],
  I: ["###", " # ", " # ", " # ", "###"],
};

const WORD = "SLOPMAIL";
const WORD_ROWS = Array.from({ length: 5 }, (_, r) => [...WORD].map((ch) => FONT[ch]![r]).join(" "));
const WORD_WIDTH = WORD_ROWS[0]!.length;
const ENVELOPE_WIDTH = BANNER_ROWS[0]!.length;
const GAP = 3;

/** The wordmark: magenta on top, violet underneath, solid blocks when coloured, # otherwise. */
function wordmark(level: ColorLevel): string[] {
  return WORD_ROWS.map((row, i) => {
    if (level === "none") return row;
    const blocks = row.replaceAll("#", "█");
    return i < 3 ? paint.accent(blocks, level) : paint.violet(blocks, level);
  });
}

/** The envelope as half-block lines: each character cell shows two pixels, top and bottom. */
function envelope(level: ColorLevel): string[] {
  const lines: string[] = [];
  for (let y = 0; y < BANNER_ROWS.length; y += 2) {
    const top = BANNER_ROWS[y]!;
    const bottom = BANNER_ROWS[y + 1] ?? ".".repeat(top.length);
    let line = "";
    for (let x = 0; x < top.length; x++) {
      const t = BANNER_PALETTE[top[x]!];
      const b = BANNER_PALETTE[bottom[x]!];
      if (t && b) line += `${fg(t, level)}${bg(b, level)}▀\x1b[0m`;
      else if (t) line += `${fg(t, level)}▀\x1b[0m`;
      else if (b) line += `${fg(b, level)}▄\x1b[0m`;
      else line += " ";
    }
    lines.push(line);
  }
  return lines;
}

/** The startup banner, ending in a newline. Fits in `columns`. */
export function renderBanner(version: string, level: ColorLevel, columns: number): string {
  const ver = paint.muted(`v${version} - self-hosted email`, level);
  if (columns < WORD_WIDTH) {
    return `\n${paint.accent("SLOPMAIL", level)} ${paint.muted(`v${version}`, level)}\n\n`;
  }
  const text = [...wordmark(level), "", ver];
  if (level === "none" || columns < ENVELOPE_WIDTH + GAP + WORD_WIDTH) {
    return `\n${text.join("\n")}\n\n`;
  }
  const art = envelope(level);
  const offset = Math.floor((art.length - text.length) / 2);
  const lines = art.map((a, i) => {
    const t = text[i - offset];
    return t ? `${a}${" ".repeat(GAP)}${t}` : a;
  });
  return `${lines.join("\n")}\n\n`;
}
