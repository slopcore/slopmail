import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { scanSql, viewWhere, type View } from "../src/api/threads";

const views: View[] = ["inbox", "all", "spam", "archive", "trash", "sent", "address:shop", "tag:t1"];
const expected: Record<string, string> = {
  inbox: "messages_v_inbox", all: "messages_v_all", spam: "messages_v_spam", archive: "messages_v_archive", trash: "messages_v_trash",
  sent: "messages_v_sent", "address:shop": "messages_v_address", "tag:t1": "message_tags_view",
};

async function plan(view: View, cursor: boolean): Promise<string[]> {
  const w = viewWhere(view);
  const params = [...w.params, ...(cursor ? [1_700_000_000_000, "zzz"] : []), 50];
  const r = await env.DB.prepare(`EXPLAIN QUERY PLAN ${scanSql(w, cursor)}`).bind(...params).all<{ detail: string }>();
  return r.results.map((x) => x.detail);
}

describe("view scans use their index", () => {
  for (const view of views) {
    for (const cursor of [false, true]) {
      it(`${view}${cursor ? " (with cursor)" : ""}: no table scan, no temp b-tree sort`, async () => {
        const d = await plan(view, cursor);
        const text = d.join("\n");
        expect(text, text).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
        // Every SCAN/SEARCH of a base table must go through an index.
        for (const line of d) {
          if (/^(SCAN|SEARCH) (m|mt|messages|message_tags)\b/.test(line)) expect(line, text).toMatch(/USING (COVERING )?INDEX/);
        }
        expect(d[0], text).toContain(expected[view]!);
      });
    }
  }
});
