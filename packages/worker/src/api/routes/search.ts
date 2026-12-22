import { Hono } from "hono";
import type { AppEnv } from "../app";
import { MAX_THREADS_PAGE, listMessageSummaries, listThreadSummaries } from "../threads";
import { readThreading } from "../badge";

export const searchRoutes = new Hono<AppEnv>();

/** Cap on FTS candidates considered before grouping, so cost does not scale with the mailbox. */
const FTS_CAP = 500;

/**
 * Turns free text into a safe FTS5 query: each word quoted with prefix match, implicit AND. Punctuation stays inside
 * the quotes, where the index's own tokenizer splits on it: `acme/api` finds "acme" followed by "api…".
 */
export function toFtsQuery(input: string): string | null {
  const tokens = input
    .split(/\s+/)
    .map((t) => t.replace(/["\0]/g, " ").trim())
    .filter((t) => /[\p{L}\p{N}]/u.test(t));
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(" ");
}

const isFtsError = (e: unknown) => /fts5/i.test(String(e instanceof Error ? `${e.message} ${(e as { cause?: unknown }).cause ?? ""}` : e));

searchRoutes.get("/search", async (c) => {
  const fts = toFtsQuery(c.req.query("q") ?? "");
  if (!fts) return c.json({ threads: [] });
  const limitQ = c.req.query("limit");
  const limitN = limitQ === undefined ? 50 : Number(limitQ);
  const limit = Number.isInteger(limitN) && limitN >= 1 ? Math.min(limitN, MAX_THREADS_PAGE) : 50;
  try {
    const threaded = await readThreading(c.env.DB);
    const list = threaded ? listThreadSummaries : listMessageSummaries;
    const { threads } = await list(
      c.env.DB,
      { sql: "m.trashed_at IS NULL AND m.spam = 0", params: [] },
      {
        limit,
        ownDomain: c.env.DOMAIN,
        orderByRank: true,
        rankSql: threaded ? "min(f.r)" : "f.r",
        rankJoin: {
          sql: `SELECT rowid AS rid, bm25(messages_fts) AS r FROM messages_fts WHERE messages_fts MATCH ? ORDER BY r LIMIT ${FTS_CAP}`,
          params: [fts],
        },
      },
    );
    return c.json({ threads });
  } catch (e) {
    if (isFtsError(e)) return c.json({ threads: [] });
    throw e;
  }
});
