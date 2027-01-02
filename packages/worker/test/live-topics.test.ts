import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { readMailboxMeta } from "../src/api/rev";
import { topicsForWrite } from "../src/live/topics";
import { api, loginAs } from "./helpers";
import { resetAll } from "./seed";

function nextMessage(ws: WebSocket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for WebSocket message")), timeoutMs);
    ws.addEventListener(
      "message",
      (ev: MessageEvent) => {
        clearTimeout(timer);
        resolve(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      },
      { once: true },
    );
  });
}

const topics = async () => (await readMailboxMeta(env.DB)).topics;

beforeEach(async () => {
  await resetAll();
  await env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('mailbox_rev', '1')").run();
});

describe("topicsForWrite", () => {
  it("maps writes to the parts of the UI they change", () => {
    expect(topicsForWrite("GET", "/api/tags")).toEqual([]);
    expect(topicsForWrite("POST", "/api/tags")).toEqual(["tags"]);
    expect(topicsForWrite("PATCH", "/api/tags/t1")).toEqual(["tags"]);
    expect(topicsForWrite("DELETE", "/api/tags/t1")).toEqual(["tags", "addresses"]);
    expect(topicsForWrite("POST", "/api/messages/tags")).toEqual([]);
    expect(topicsForWrite("PUT", "/api/addresses/bob")).toEqual(["addresses", "mailbox"]);
    expect(topicsForWrite("PUT", "/api/images/allow/a@b.c")).toEqual(["images"]);
    expect(topicsForWrite("DELETE", "/api/spam/allow/a@b.c")).toEqual(["spam"]);
    expect(topicsForWrite("DELETE", "/api/settings/sessions/abc")).toEqual(["account"]);
    expect(topicsForWrite("DELETE", "/api/agents/a1")).toEqual(["account"]);
    expect(topicsForWrite("POST", "/api/agents/approve")).toEqual([]);
    expect(topicsForWrite("POST", "/api/auth/login/verify")).toEqual(["account"]);
    expect(topicsForWrite("POST", "/api/auth/login/options")).toEqual([]);
    expect(topicsForWrite("POST", "/api/send")).toEqual([]);
  });
});

describe("live topic revisions", () => {
  it("bumps a topic on a successful write, returns it from /api/counts and tells open clients", async () => {
    const cookie = await loginAs();
    const ws = (await api("/api/live", { cookie, headers: { Upgrade: "websocket", Origin: "https://localhost" } })).webSocket!;
    ws.accept();
    try {
      const before = await topics();
      const update = nextMessage(ws);
      const res = await api("/api/images/allow/news@example.com", { method: "PUT", cookie });
      expect(res.status).toBe(200);
      expect(JSON.parse(await update)).toEqual({ type: "update" });
      const after = await topics();
      expect(after.images).toBe(before.images + 1);
      expect(after.tags).toBe(before.tags);

      // Both the short-circuit and the full answer carry the topics.
      const { rev } = await readMailboxMeta(env.DB);
      const same = (await (await api(`/api/counts?since=${rev}`, { cookie })).json()) as { changed: boolean; topics: unknown };
      expect(same).toMatchObject({ changed: false, topics: after });
      const full = (await (await api("/api/counts", { cookie })).json()) as { changed: boolean; topics: unknown };
      expect(full).toMatchObject({ changed: true, topics: after });
    } finally {
      ws.close(1000, "done");
    }
  });

  it("bumps tags on a rename, which used to tell nobody", async () => {
    const cookie = await loginAs();
    const created = (await (await api("/api/tags", { method: "POST", cookie, body: JSON.stringify({ name: "Work" }) })).json()) as {
      tag: { id: string };
    };
    const before = await topics();
    const res = await api(`/api/tags/${created.tag.id}`, { method: "PATCH", cookie, body: JSON.stringify({ name: "Jobs" }) });
    expect(res.status).toBe(200);
    expect((await topics()).tags).toBe(before.tags + 1);
  });

  it("bumps addresses and the mailbox rev when an address is reviewed", async () => {
    const cookie = await loginAs();
    await env.DB.prepare("INSERT INTO addresses (local_part, first_seen, reviewed) VALUES ('shop', 1, 0)").run();
    const before = await readMailboxMeta(env.DB);
    expect((await api("/api/addresses/shop/review", { method: "POST", cookie })).status).toBe(200);
    const after = await readMailboxMeta(env.DB);
    expect(after.topics.addresses).toBe(before.topics.addresses + 1);
    expect(after.rev).toBe(before.rev + 1);
  });

  it("leaves revisions alone on reads and failed writes", async () => {
    const cookie = await loginAs();
    const before = await topics();
    await api("/api/tags", { cookie });
    expect((await api("/api/tags", { method: "POST", cookie, body: JSON.stringify({ name: "" }) })).status).toBe(400);
    expect((await api("/api/addresses/nobody/review", { method: "POST", cookie })).status).toBe(404);
    expect(await topics()).toEqual(before);
  });
});
