import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { api, loginAs } from "./helpers";
import { deliver, mail, resetAll, seedStandard } from "./seed";

let cookie: string;
beforeEach(async () => {
  await resetAll();
  await seedStandard();
  cookie = await loginAs();
});
const send = (method: string, path: string, body?: unknown) =>
  api(path, { method, cookie, body: body === undefined ? undefined : JSON.stringify(body) });
const count = async (sql = "SELECT count(*) AS n FROM messages") => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

describe("addresses", () => {
  it("lists with counts", async () => {
    const r = await (await api("/api/addresses", { cookie })).json<any>();
    const shop = r.addresses.find((a: any) => a.localPart === "shop");
    expect(shop).toMatchObject({ action: "inbox", tagId: null, skipInbox: false, reviewed: false, messageCount: 3, droppedCount: 0 });
    expect(typeof shop.firstSeen).toBe("number");
    expect(r.addresses).toHaveLength(3);
    expect(r.nextCursor).toBeNull();
  });

  it("message_count follows ingest (duplicates excluded) and purge", async () => {
    const counts = async () =>
      Object.fromEntries((await env.DB.prepare("SELECT local_part, message_count FROM addresses").all<any>()).results.map((r) => [r.local_part, r.message_count]));
    expect(await counts()).toEqual({ me: 2, shop: 3, other: 1 });
    await deliver(mail("s1", "Deal 1"), "shop@example.test"); // duplicate delivery: no increment
    expect((await counts()).shop).toBe(3);
    await env.DB.exec("UPDATE messages SET trashed_at = 1 WHERE recipient_local = 'shop' AND message_id != 's3@example.com'");
    const { purge } = await import("../src/cron/purge");
    await purge(env, Date.now());
    expect(await counts()).toEqual({ me: 2, shop: 1, other: 1 });
  });

  it("paginates by first_seen DESC, local_part with an opaque cursor, and filters unreviewed", async () => {
    await env.DB.exec("DELETE FROM addresses");
    const rows = [["a", 10, 0], ["b", 10, 1], ["c", 10, 0], ["d", 20, 1], ["e.f+g", 5, 0]] as const;
    for (const [l, t, rv] of rows) await env.DB.prepare("INSERT INTO addresses (local_part, first_seen, reviewed) VALUES (?, ?, ?)").bind(l, t, rv).run();
    const walk = async (q: string) => {
      const out: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const r: any = await (await api(`/api/addresses?limit=2${q}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { cookie })).json();
        out.push(...r.addresses.map((a: any) => a.localPart));
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      return out;
    };
    expect(await walk("")).toEqual(["d", "a", "b", "c", "e.f+g"]);
    expect(await walk("&unreviewed=1")).toEqual(["a", "c", "e.f+g"]);
    expect((await api("/api/addresses?cursor=zzz", { cookie })).status).toBe(400);
  });

  it("delete + applyToExisting trashes but never hard-deletes", async () => {
    const before = await count();
    const r = await send("PUT", "/api/addresses/SHOP", { action: "delete", applyToExisting: true });
    expect(await r.json()).toEqual({ affected: 3 });
    expect(await count("SELECT count(*) AS n FROM messages WHERE recipient_local='shop' AND trashed_at IS NOT NULL")).toBe(3);
    expect(await count()).toBe(before);
    expect(await count("SELECT reviewed AS n FROM addresses WHERE local_part='shop'")).toBe(1);
    await deliver(mail("s9", "Later"), "shop@example.test");
    expect(await count()).toBe(before + 1);
    expect(await count("SELECT count(*) AS n FROM messages WHERE recipient_local='shop' AND trashed_at IS NOT NULL")).toBe(4);
    expect(await count("SELECT dropped_count AS n FROM addresses WHERE local_part='shop'")).toBe(1);
  });

  it("tag rule without applyToExisting leaves old mail; new mail is tagged and skips inbox", async () => {
    const tag = (await (await send("POST", "/api/tags", { name: "Shop" })).json<any>()).tag;
    const r = await send("PUT", "/api/addresses/shop", { action: "tag", tagId: tag.id, skipInbox: true, applyToExisting: false });
    expect(await r.json()).toEqual({ affected: 0 });
    expect(await count("SELECT count(*) AS n FROM message_tags")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM messages WHERE in_inbox=0")).toBe(0);
    await deliver(mail("s9", "Later"), "shop@example.test");
    expect(await count("SELECT count(*) AS n FROM message_tags")).toBe(1);
    expect(await count("SELECT count(*) AS n FROM messages WHERE in_inbox=0")).toBe(1);
  });

  it("tag rule with applyToExisting tags and archives-from-inbox", async () => {
    const tag = (await (await send("POST", "/api/tags", { name: "Shop" })).json<any>()).tag;
    const r = await send("PUT", "/api/addresses/shop", { action: "tag", tagId: tag.id, skipInbox: true, applyToExisting: true });
    expect(await r.json()).toEqual({ affected: 3 });
    expect(await count("SELECT count(*) AS n FROM message_tags")).toBe(3);
    expect(await count("SELECT count(*) AS n FROM messages WHERE in_inbox=0")).toBe(3);
  });

  it("rule changes leave spam alone, except that delete trashes it", async () => {
    await env.DB.exec("UPDATE messages SET spam = 1, in_inbox = 0 WHERE message_id = 's1@example.com'");
    const tag = (await (await send("POST", "/api/tags", { name: "Shop" })).json<any>()).tag;
    await send("PUT", "/api/addresses/shop", { action: "tag", tagId: tag.id, skipInbox: true, applyToExisting: true });
    expect(await count("SELECT count(*) AS n FROM message_tags WHERE message_id IN (SELECT id FROM messages WHERE spam = 1)")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM message_tags")).toBe(2);
    await send("PUT", "/api/addresses/shop", { action: "delete", applyToExisting: true });
    expect(await count("SELECT count(*) AS n FROM messages WHERE spam = 1 AND trashed_at IS NOT NULL")).toBe(1);
  });

  it("validates", async () => {
    expect((await send("PUT", "/api/addresses/shop", { action: "bogus", applyToExisting: false })).status).toBe(400);
    expect((await send("PUT", "/api/addresses/shop", { action: "tag", applyToExisting: false })).status).toBe(400);
    expect((await send("PUT", "/api/addresses/shop", { action: "tag", tagId: "nope", applyToExisting: false })).status).toBe(404);
  });

  it("review keeps the rule", async () => {
    await send("PUT", "/api/addresses/shop", { action: "inbox", applyToExisting: false });
    await env.DB.exec("UPDATE addresses SET reviewed=0 WHERE local_part='shop'");
    expect((await send("POST", "/api/addresses/shop/review")).status).toBe(200);
    expect(await count("SELECT reviewed AS n FROM addresses WHERE local_part='shop'")).toBe(1);
    expect((await send("POST", "/api/addresses/ghost/review")).status).toBe(404);
  });
});
