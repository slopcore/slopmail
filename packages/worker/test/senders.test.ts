import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { api, fakeEmail, loginAs } from "./helpers";
import { handleEmail } from "../src/ingest/handler";
import { resetAll, seedStandard } from "./seed";

let cookie: string;
beforeEach(async () => {
  await resetAll();
  await env.DB.exec("DELETE FROM sender_tags");
  await seedStandard();
  await env.DB.exec("INSERT INTO tags (id, name) VALUES ('t1', 'friends'), ('t2', 'bob')");
  cookie = await loginAs();
});
const send = (method: string, path: string, body?: unknown) =>
  api(path, { method, cookie, body: body === undefined ? undefined : JSON.stringify(body) });
const rows = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).all<any>()).results;
const raw = (mid: string, from: string) =>
  `From: ${from}\r\nTo: me@example.test\r\nSubject: hi\r\nMessage-ID: <${mid}>\r\nDate: Thu, 10 Dec 2026 10:00:00 +0000\r\n\r\nhello\r\n`;
async function deliver(mid: string, from: string) {
  const ctx = createExecutionContext();
  await handleEmail(fakeEmail(raw(mid, from)), env, ctx);
  await waitOnExecutionContext(ctx);
}
const tagsOf = async (mid: string) =>
  (await rows("SELECT mt.tag_id FROM message_tags mt JOIN messages m ON m.id = mt.message_id WHERE m.message_id = ? ORDER BY 1", mid)).map(
    (r) => r.tag_id,
  );

describe("sender tag rules", () => {
  it("adds, lists and removes a rule, lowercasing the address", async () => {
    const put = await send("PUT", `/api/senders/${encodeURIComponent("Bob@Example.com")}/tags/t1`);
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ affected: 0 });
    const list = await (await api("/api/senders/tags", { cookie })).json<any>();
    expect(list.rules).toEqual([{ address: "bob@example.com", tagId: "t1", createdAt: expect.any(Number) }]);
    await send("DELETE", `/api/senders/${encodeURIComponent("BOB@example.com")}/tags/t1`);
    expect((await (await api("/api/senders/tags", { cookie })).json<any>()).rules).toEqual([]);
  });

  it("rejects a bad address or unknown tag", async () => {
    expect((await send("PUT", "/api/senders/nobody/tags/t1")).status).toBe(400);
    expect((await send("PUT", "/api/senders/a%40b.c/tags/nope")).status).toBe(404);
    expect((await send("PUT", "/api/senders/a%40b.c/tags/t1", { applyToExisting: "yes" })).status).toBe(400);
  });

  it("tags new mail from that sender only", async () => {
    await send("PUT", "/api/senders/carol%40example.org/tags/t1");
    await send("PUT", "/api/senders/carol%40example.org/tags/t2");
    await deliver("n1@x", "Carol <CAROL@example.org>");
    await deliver("n2@x", "Dave <dave@example.org>");
    expect(await tagsOf("n1@x")).toEqual(["t1", "t2"]);
    expect(await tagsOf("n2@x")).toEqual([]);
    const m = await rows("SELECT in_inbox FROM messages WHERE message_id = 'n1@x'");
    expect(m[0].in_inbox).toBe(0); // the inbox is untagged mail
    const n = await rows("SELECT in_inbox FROM messages WHERE message_id = 'n2@x'");
    expect(n[0].in_inbox).toBe(1);
  });

  it("combines with an address rule for the same tag without failing", async () => {
    await env.DB.exec("UPDATE addresses SET action = 'tag', tag_id = 't1' WHERE local_part = 'me'");
    await send("PUT", "/api/senders/carol%40example.org/tags/t1");
    await deliver("n3@x", "carol@example.org");
    expect(await tagsOf("n3@x")).toEqual(["t1"]);
  });

  it("can tag existing mail from the sender", async () => {
    const r = await send("PUT", "/api/senders/bob%40example.com/tags/t2", { applyToExisting: true });
    const { affected } = await r.json<any>();
    const bob = await rows("SELECT id FROM messages WHERE lower(from_addr) = 'bob@example.com' AND direction = 'in'");
    expect(bob.length).toBeGreaterThan(0);
    expect(affected).toBe(bob.length);
    const tagged = await rows("SELECT message_id FROM message_tags WHERE tag_id = 't2'");
    expect(tagged.length).toBe(bob.length);
  });

  it("goes away with its tag", async () => {
    await send("PUT", "/api/senders/carol%40example.org/tags/t1");
    expect((await send("DELETE", "/api/tags/t1")).status).toBe(200);
    expect(await rows("SELECT * FROM sender_tags")).toEqual([]);
  });

  it("bumps the addresses topic on change", async () => {
    const rev = async () => (await env.DB.prepare("SELECT value FROM meta WHERE key = 'rev:addresses'").first<{ value: string }>())?.value ?? "0";
    const before = Number(await rev());
    await send("PUT", "/api/senders/carol%40example.org/tags/t1");
    expect(Number(await rev())).toBe(before + 1);
  });
});
