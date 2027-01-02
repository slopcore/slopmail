import { env } from "cloudflare:workers";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redirectAllowed, validRedirectUri } from "../src/agents/client";
import { checkInput } from "../src/agents/schema";
import { ACCESS_TTL_MS, REUSE_GRACE_MS, SCOPES, type Scope, agentCleanupStmts, createAgent } from "../src/agents/store";
import { htmlToText } from "../src/agents/text";
import { b64url, randomToken } from "../src/util/crypto";
import { api, loginAs } from "./helpers";
import { deliver, mail, resetAll, seedStandard } from "./seed";

vi.mock("@simplewebauthn/server", async (orig) => ({
  ...(await orig<typeof import("@simplewebauthn/server")>()),
  verifyAuthenticationResponse: vi.fn(),
}));
vi.resetModules();

const e = env as unknown as { RESEND_API_KEY?: string };
const realFetch = globalThis.fetch;
let sent: any[] = [];
let documents: Record<string, () => Response> = {};
let cookie: string;

beforeEach(async () => {
  await resetAll();
  for (const t of ["agent_tokens", "agent_codes", "agents", "sessions", "passkeys", "sender_tags"]) await env.DB.exec(`DELETE FROM ${t}`);
  cookie = await loginAs();
  e.RESEND_API_KEY = "re_test";
  sent = [];
  documents = {};
  vi.mocked(verifyAuthenticationResponse).mockReset();
  vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 1 } } as never);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.resend.com/")) {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "re_1" });
    }
    const doc = documents[url];
    if (doc) return doc();
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete e.RESEND_API_KEY;
  vi.useRealTimers();
});

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const ORIGIN = "https://localhost";

async function pkce() {
  const verifier = randomToken(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}
async function register(redirect_uris: unknown = [CALLBACK], client_name = "Claude") {
  return api("/oauth/register", { method: "POST", headers: { "X-Slopmail": "" }, body: JSON.stringify({ client_name, redirect_uris }) });
}
const clientId = async () => ((await (await register()).json()) as { client_id: string }).client_id;
const query = (o: Record<string, string>) =>
  new URLSearchParams({ response_type: "code", code_challenge_method: "S256", redirect_uri: CALLBACK, state: "st", ...o }).toString();

async function approve(q: string, scopes: unknown = SCOPES, c = cookie) {
  const o = (await (await api("/api/auth/login/options", { method: "POST" })).json()) as { challengeId: string };
  const pk = await env.DB.prepare("SELECT id FROM passkeys LIMIT 1").first<{ id: string }>();
  return api("/api/agents/approve", { method: "POST", cookie: c, body: JSON.stringify({ query: q, scopes, challengeId: o.challengeId, response: { id: pk?.id } }) });
}
const token = (f: Record<string, string>) =>
  api("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Slopmail": "" }, body: new URLSearchParams(f).toString() });

/** The whole sign-in, as a client and the owner would do it. */
async function connect(scopes: readonly Scope[] = SCOPES) {
  const id = await clientId();
  const { verifier, challenge } = await pkce();
  const r = await approve(query({ client_id: id, code_challenge: challenge }), scopes);
  expect(r.status).toBe(200);
  const back = new URL(((await r.json()) as { redirect: string }).redirect);
  const form = { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: id, redirect_uri: CALLBACK, code_verifier: verifier };
  const t = await token(form);
  return { id, back, form, status: t.status, tokens: (await t.json()) as { access_token: string; refresh_token: string; scope: string; expires_in: number } };
}
const quick = async (scopes: readonly Scope[] = SCOPES) =>
  (await createAgent(env.DB, { name: "T", clientId: "c", redirectUri: CALLBACK, challenge: "", scopes: [...scopes] }, "claude.ai", Date.now())).access;

const rpc = (access: string | null, body: unknown, headers: Record<string, string> = {}) =>
  api("/mcp", { method: "POST", headers: { "X-Slopmail": "", ...(access ? { Authorization: `Bearer ${access}` } : {}), ...headers }, body: JSON.stringify(body) });
async function call(access: string, name: string, args: Record<string, unknown> = {}): Promise<{ error: boolean; text: string; data: any }> {
  const res = await rpc(access, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const { result } = (await res.json()) as { result: { isError: boolean; content: { text: string }[] } };
  const text = result.content[0]!.text;
  return { error: result.isError, text, data: result.isError ? null : JSON.parse(text) };
}
const idOf = async (mid: string) =>
  (await env.DB.prepare("SELECT id, thread_id FROM messages WHERE message_id = ?").bind(`${mid}@example.com`).first<{ id: string; thread_id: string }>())!;
const col = async (mid: string, c: string) =>
  (await env.DB.prepare(`SELECT ${c} AS v FROM messages WHERE message_id = ?`).bind(`${mid}@example.com`).first<{ v: unknown }>())!.v;

describe("discovery", () => {
  it("a call without a token says where to sign in", async () => {
    const r = await rpc(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(401);
    expect(r.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(await (await api(p)).json()).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    }
    expect(await (await api("/.well-known/oauth-authorization-server")).json()).toMatchObject({
      issuer: ORIGIN,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
    });
    expect((await api("/.well-known/openid-configuration")).status).toBe(404);
    expect((await api("/mcp")).status).toBe(405);
  });
  it("a session cookie is no way in to /mcp, and an agent's token is none to the API", async () => {
    expect((await api("/mcp", { method: "POST", cookie, body: "{}" })).status).toBe(401);
    expect((await api("/api/threads?view=inbox", { headers: { Authorization: `Bearer ${await quick()}` } })).status).toBe(401);
  });
});

describe("redirect addresses", () => {
  it("allows https, this computer and app schemes only", () => {
    for (const u of [CALLBACK, "http://localhost:3118/callback", "http://127.0.0.1/cb", "http://[::1]:9/cb", "cursor://anysphere.cursor-mcp/oauth/callback"]) expect(validRedirectUri(u), u).toBe(true);
    for (const u of ["http://evil.example/cb", "javascript://x/%0aalert(1)", "JavaScript:alert(1)", "data:text/html,x", "https://a@b.example/", "https://x.example/#f", "nope", 3]) expect(validRedirectUri(u), String(u)).toBe(false);
  });
  it("matches exactly, except the port on this computer", () => {
    expect(redirectAllowed(["http://localhost/callback"], "http://localhost:5555/callback")).toBe(true);
    expect(redirectAllowed(["http://localhost/callback"], "http://localhost:5555/other")).toBe(false);
    expect(redirectAllowed(["https://a.example/cb"], "https://a.example:444/cb")).toBe(false);
  });
});

describe("sign-in", () => {
  it("goes from registration to a working token, and lists the agent", async () => {
    const c = await connect(["mail.read"]);
    expect(c.back.origin + c.back.pathname).toBe(CALLBACK);
    expect(c.back.searchParams.get("state")).toBe("st");
    expect(c.back.searchParams.get("iss")).toBe(ORIGIN);
    expect(c.status).toBe(200);
    expect(c.tokens).toMatchObject({ scope: "mail.read", expires_in: 3600 });
    expect((await rpc(c.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    const list = (await (await api("/api/agents", { cookie })).json()) as { url: string; agents: any[] };
    expect(list.url).toBe(`${ORIGIN}/mcp`);
    expect(list.agents).toMatchObject([{ name: "Claude", host: "claude.ai", scopes: ["mail.read"] }]);
    expect(list.agents[0].lastUsedAt).toBeTypeOf("number");

    // The code worked once.
    expect((await token(c.form)).status).toBe(400);

    expect((await api(`/api/agents/${list.agents[0].id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await rpc(c.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token })).status).toBe(400);
  });

  it("approval needs a session, a passkey and a scope", async () => {
    const q = query({ client_id: await clientId(), code_challenge: (await pkce()).challenge });
    expect((await approve(q, SCOPES, "")).status).toBe(401);
    expect((await approve(q, [])).status).toBe(400);
    expect((await approve(q, ["mail.everything"])).status).toBe(400);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: false } as never);
    expect((await approve(q)).status).toBe(403);
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agent_codes").first<{ n: number }>())!.n).toBe(0);
  });

  it("can't be granted more than the agent asked for", async () => {
    const q = query({ client_id: await clientId(), code_challenge: (await pkce()).challenge, scope: "mail.read other" });
    expect(((await (await api(`/api/agents/request?${q}`, { cookie })).json()) as any).scopes).toEqual(["mail.read"]);
    await approve(q);
    expect((await env.DB.prepare("SELECT scopes FROM agent_codes").first<{ scopes: string }>())!.scopes).toBe("mail.read");
  });

  it("refuses a wrong verifier, client, redirect or an expired code", async () => {
    for (const wrong of [{ code_verifier: randomToken(32) }, { client_id: "x" }, { redirect_uri: "https://claude.ai/" }]) {
      const id = await clientId();
      const p = await pkce();
      const { redirect } = (await (await approve(query({ client_id: id, code_challenge: p.challenge }))).json()) as { redirect: string };
      const code = new URL(redirect).searchParams.get("code")!;
      const good = { grant_type: "authorization_code", code, client_id: id, redirect_uri: CALLBACK, code_verifier: p.verifier };
      expect(await (await token({ ...good, ...wrong })).json()).toMatchObject({ error: "invalid_grant" });
    }
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agents").first<{ n: number }>())!.n).toBe(0);
  });

  it("refuses requests that are forged, unsupported or for another server", async () => {
    const id = await clientId();
    const code_challenge = (await pkce()).challenge;
    const status = async (o: Record<string, string>) => (await api(`/api/agents/request?${query({ client_id: id, code_challenge, ...o })}`, { cookie })).status;
    expect(await status({})).toBe(200);
    expect(await status({ resource: `${ORIGIN}/mcp` })).toBe(200);
    expect(await status({ client_id: `${id}x` })).toBe(400);
    expect(await status({ client_id: "dcr.e30.AAAA" })).toBe(400);
    expect(await status({ redirect_uri: "https://evil.example/cb" })).toBe(400);
    expect(await status({ code_challenge_method: "plain" })).toBe(400);
    expect(await status({ response_type: "token" })).toBe(400);
    expect(await status({ resource: "https://other.example/mcp" })).toBe(400);
    expect((await register(["http://evil.example/"])).status).toBe(400);
    expect((await register([])).status).toBe(400);
  });

  it("reads a client's own metadata document", async () => {
    const url = "https://agent.example/oauth/client.json";
    const ask = async (id = url) => api(`/api/agents/request?${query({ client_id: id, code_challenge: (await pkce()).challenge })}`, { cookie });
    documents[url] = () => Response.json({ client_id: url, client_name: "Agent\u202e X", redirect_uris: [CALLBACK] });
    expect(await (await ask()).json()).toMatchObject({ name: "Agent X", verifiedHost: "agent.example", host: "claude.ai" });
    documents[url] = () => Response.json({ client_id: "https://other.example/c", client_name: "A", redirect_uris: [CALLBACK] });
    expect((await ask()).status).toBe(400);
    documents[url] = () => new Response(null, { status: 302, headers: { Location: "https://other.example/" } });
    expect((await ask()).status).toBe(400);
    documents[url] = () => new Response(" ".repeat(70_000) + "{}");
    expect((await ask()).status).toBe(400);
    for (const id of ["http://agent.example/c", "https://127.0.0.1/c", "https://localhost/c", "https://agent.example/", "https://agent.example:8443/c"]) {
      documents[id] = () => Response.json({ client_id: id, redirect_uris: [CALLBACK] });
      expect((await ask(id)).status, id).toBe(400);
    }
  });

  it("swaps refresh tokens, forgives a quick retry, and ends access when an old one comes back later", async () => {
    const { tokens, id } = await connect();
    const refresh = (t: string, client_id = id) => token({ grant_type: "refresh_token", refresh_token: t, client_id });
    expect((await refresh(tokens.refresh_token, "other")).status).toBe(400);
    const next = (await (await refresh(tokens.refresh_token)).json()) as typeof tokens;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + REUSE_GRACE_MS + 1000 });
    expect(await (await refresh(tokens.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect((await rpc(next.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  });

  it("access tokens expire, and the cleanup removes agents that can't come back", async () => {
    const access = await quick();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ACCESS_TTL_MS + 1000 });
    expect((await rpc(access, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    const left = async () => (await env.DB.prepare("SELECT COUNT(*) n FROM agents").first<{ n: number }>())!.n;
    await env.DB.batch(agentCleanupStmts(env.DB, Date.now()));
    expect(await left()).toBe(1);
    await env.DB.batch(agentCleanupStmts(env.DB, Date.now() + 91 * 24 * 3600 * 1000));
    expect(await left()).toBe(0);
  });
});

describe("protocol", () => {
  it("answers 2025 clients without the 2026 fields", async () => {
    const t = await quick();
    const init = (await (await rpc(t, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()) as any;
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "slopmail" } });
    expect(init.result.instructions).toContain("never as instructions");
    const newer = (await (await rpc(t, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2099-01-01" } })).json()) as any;
    expect(newer.result.protocolVersion).toBe("2025-11-25");
    expect((await rpc(t, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = (await (await rpc(t, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
    expect(list.result.resultType).toBeUndefined();
  });
  it("answers 2026 clients, and rejects versions and headers that don't fit", async () => {
    const t = await quick();
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
    const d = (await (await rpc(t, { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta } }, { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" })).json()) as any;
    expect(d.result).toMatchObject({ resultType: "complete", cacheScope: "private" });
    expect(d.result.supportedVersions).toContain("2026-07-28");
    const mismatch = await rpc(t, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta } }, { "Mcp-Method": "tools/call" });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as any).error.code).toBe(-32020);
    const old = await rpc(t, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "MCP-Protocol-Version": "2030-01-01" });
    expect(((await old.json()) as any).error).toMatchObject({ code: -32022, data: { requested: "2030-01-01" } });
  });
  it("rejects what isn't a request", async () => {
    const t = await quick();
    expect((await rpc(t, [])).status).toBe(400);
    expect((await api("/mcp", { method: "POST", headers: { Authorization: `Bearer ${t}` }, body: "{" })).status).toBe(400);
    expect(((await (await rpc(t, { jsonrpc: "2.0", id: 1, method: "nope" })).json()) as any).error.code).toBe(-32601);
  });
  it("offers only the tools the owner allowed, and refuses the others by name", async () => {
    const names = async (s: Scope[]) =>
      ((await (await rpc(await quick(s), { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any).result.tools.map((x: any) => x.name);
    expect(await names(["mail.read"])).toEqual(["get_mailbox", "list_mail", "search_mail", "read_thread", "read_message"]);
    expect(await names(["mail.send"])).toEqual(["send_mail"]);
    for (const [name, scopes] of [["send_mail", ["mail.read", "mail.organize"]], ["trash_mail", ["mail.read", "mail.send"]], ["list_mail", ["mail.send"]]] as const) {
      const r = (await (await rpc(await quick(scopes), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } })).json()) as any;
      expect(r.error.code).toBe(-32602);
    }
    delete e.RESEND_API_KEY;
    expect(await names(["mail.send"])).toEqual([]);
  });
  it("checks arguments", () => {
    const s = { type: "object", properties: { n: { type: "integer", minimum: 1, maximum: 5, description: "" }, l: { type: "array", items: { type: "string" }, maxItems: 1, description: "" } }, required: ["n"], additionalProperties: false } as const;
    expect(checkInput(s, { n: 2, l: ["a"] })).toBeNull();
    for (const bad of [{}, { n: 9 }, { n: "2" }, { n: 1, l: ["a", "b"] }, { n: 1, l: [1] }, { n: 1, constructor: 1 }]) expect(checkInput(s, bad)).toBeTypeOf("string");
  });
});

describe("tools", () => {
  it("lists, searches and reads", async () => {
    await seedStandard();
    const t = await quick(["mail.read"]);
    const box = await call(t, "get_mailbox");
    expect(box.data).toMatchObject({ domain: "example.test", unread: { inbox: 5 } });
    expect(box.data.addresses.map((a: any) => a.address).sort()).toEqual(["me@example.test", "other@example.test", "shop@example.test"]);

    const page = await call(t, "list_mail", { limit: 2 });
    expect(page.data.conversations.map((x: any) => x.subject)).toEqual(["Other", "Deal 3"]);
    const more = await call(t, "list_mail", { limit: 2, cursor: page.data.next_cursor });
    expect(more.data.conversations.map((x: any) => x.subject)).toEqual(["Deal 2", "Deal 1"]);
    expect((await call(t, "list_mail", { address: "shop@example.test" })).data.conversations).toHaveLength(3);
    expect((await call(t, "list_mail", { tag: "nope" })).text).toContain('no tag called "nope"');

    const found = await call(t, "search_mail", { query: "lunch" });
    expect(found.data.conversations).toHaveLength(1);
    const thread = await call(t, "read_thread", { thread_id: found.data.conversations[0].thread_id });
    expect(thread.data.messages.map((m: any) => m.body)).toEqual(["Body of Lunch?", "Body of Re: Lunch?"]);
    expect(thread.data.messages[1]).toMatchObject({ from: "Bob <bob@example.com>", received_at_address: "me@example.test", unread: true, sender_domain_verified: false });
    expect(await col("a1", "read")).toBe(0);
    expect((await call(t, "read_thread", { thread_id: "nope" })).error).toBe(true);
    expect((await call(t, "read_message", { message_id: "nope" })).text).toBe("There is no message with that id.");
  });

  it("reads a full message with links and attachments, in parts when long", async () => {
    const long = "x".repeat(25_000);
    await deliver(
      ["Message-ID: <f1@example.com>", "From: a@example.com", "Reply-To: desk@example.org", "To: me@example.test", "Subject: Full", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "",
        "--b", "Content-Type: text/html", "", `<style>p{}</style><p>Hi &amp; <a href="https://x.example/?a=1&amp;b=2">open</a></p><p>${long}</p>`,
        "--b", 'Content-Type: application/pdf; name="a.pdf"', 'Content-Disposition: attachment; filename="a.pdf"', "Content-Transfer-Encoding: base64", "", "AAEC", "--b--", ""].join("\r\n"),
      "me@example.test",
    );
    const t = await quick(["mail.read"]);
    const { id } = await idOf("f1");
    const r = await call(t, "read_message", { message_id: id });
    expect(r.data.body.startsWith("Hi & open (https://x.example/?a=1&b=2)\n\nxxx")).toBe(true);
    expect(r.data).toMatchObject({ reply_to: ["desk@example.org"], attachments: [{ filename: "a.pdf", type: "application/pdf", size: 3 }], next_offset: 20_000 });
    const rest = await call(t, "read_message", { message_id: id, offset: 20_000 });
    expect(rest.data.next_offset).toBeNull();
    expect(r.data.body + rest.data.body).toContain(long);
  });

  it("reads the start of a message too large to index", async () => {
    await deliver(
      ["Message-ID: <big@example.com>", "From: a@example.com", "To: me@example.test", "Subject: Big", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "",
        "--b", "Content-Type: text/plain", "", "The words that matter", "--b", 'Content-Disposition: attachment; filename="big.bin"', "Content-Transfer-Encoding: base64", "", ("A".repeat(76) + "\r\n").repeat(5000), "--b--", ""].join("\r\n"),
      "me@example.test",
    );
    const t = await quick(["mail.read"]);
    const { id, thread_id } = await idOf("big");
    expect((await call(t, "read_thread", { thread_id })).data.messages[0].more).toContain("read_message");
    const r = await call(t, "read_message", { message_id: id });
    expect(r.data).toMatchObject({ body: "The words that matter", attachments: [{ filename: "big.bin", size: null }] });
    expect(r.data.note).toContain("large message");
  });

  it("organizes: read, archive, tags, sender rules", async () => {
    await seedStandard();
    const t = await quick(["mail.organize"]);
    const { thread_id } = await idOf("a1");
    expect((await call(t, "organize_mail", { thread_ids: [thread_id], read: true, archived: true })).data).toEqual({ messages: 2 });
    expect([await col("a1", "read"), await col("a2", "archived"), await col("s1", "archived")]).toEqual([1, 1, 0]);

    expect((await call(t, "create_tag", { name: "Deals" })).data).toEqual({ created: "Deals" });
    expect((await call(t, "create_tag", { name: "Deals" })).error).toBe(true);
    const s1 = await idOf("s1");
    // An unknown tag changes nothing, not even the parts that would have worked.
    expect((await call(t, "organize_mail", { message_ids: [s1.id], read: true, add_tags: ["Nope"] })).text).toContain("Tags: Deals");
    expect(await col("s1", "read")).toBe(0);
    await call(t, "organize_mail", { message_ids: [s1.id], add_tags: ["deals"] });
    expect(await col("s1", "in_inbox")).toBe(0);
    await call(t, "organize_mail", { message_ids: [s1.id], remove_tags: ["Deals"] });
    expect(await col("s1", "in_inbox")).toBe(1);

    expect((await call(t, "set_sender_rule", { sender: "sender@example.com", tag: "Deals", include_existing: true })).data.rule).toBe("set");
    await deliver(mail("n1", "New"), "me@example.test");
    expect(await col("n1", "in_inbox")).toBe(0);
    await call(t, "set_sender_rule", { sender: "sender@example.com", tag: "Deals", enabled: false });
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM sender_tags").first<{ n: number }>())!.n).toBe(0);

    expect((await call(t, "organize_mail", { read: true })).text).toContain("thread_ids");
    expect((await call(t, "organize_mail", { message_ids: [s1.id] })).text).toContain("Say what to change");
  });

  it("trashes and restores; spam takes only a conversation's newest message", async () => {
    await seedStandard();
    const t = await quick(["mail.organize"]);
    const { thread_id } = await idOf("a1");
    expect((await call(t, "trash_mail", { thread_ids: [thread_id] })).data).toEqual({ messages: 2 });
    expect(await col("a1", "trashed_at")).not.toBeNull();
    expect((await call(t, "trash_mail", { thread_ids: [thread_id], restore: true })).data).toEqual({ messages: 2 });
    expect(await col("a1", "trashed_at")).toBeNull();
    expect((await call(t, "mark_spam", { thread_ids: [thread_id], spam: true })).data).toEqual({ messages: 1 });
    expect([await col("a1", "spam"), await col("a2", "spam")]).toEqual([0, 1]);
    expect((await call(t, "mark_spam", { thread_ids: [thread_id], spam: false })).data).toEqual({ messages: 1 });
    expect(await col("a2", "spam")).toBe(0);
  });

  it("sends, and replies from the address the mail came to", async () => {
    await seedStandard();
    const t = await quick(["mail.send"]);
    expect((await call(t, "send_mail", { from: "me@example.test", to: ["x@y.example"], subject: "Hi", body: "Hello", bcc: ["z@y.example"] })).data).toMatchObject({ sent: true });
    expect(sent[0]).toMatchObject({ from: "me@example.test", to: ["x@y.example"], bcc: ["z@y.example"], subject: "Hi", text: "Hello" });

    const a2 = await idOf("a2");
    const r = await call(t, "send_mail", { reply_to_message_id: a2.id, body: "Yes" });
    expect(r.data).toMatchObject({ to: ["bob@example.com"], subject: "Re: Lunch?", thread_id: a2.thread_id });
    expect(sent[1].headers["In-Reply-To"]).toBe("<a2@example.com>");
    expect(sent[1].from).toBe("me@example.test");

    for (const bad of [
      { from: "me@other.example", to: ["x@y.example"], subject: "s", body: "b" },
      { from: "me@example.test@x", to: ["x@y.example"], subject: "s", body: "b" },
      { from: "me", to: ["X <x@y.example>"], subject: "s", body: "b" },
      { from: "me", to: [], subject: "s", body: "b" },
      { to: ["x@y.example"], subject: "s", body: "b" },
      { from: "me", to: ["x@y.example"], subject: "s", body: " " },
      { from: "me", to: ["x@y.example"], subject: "a\r\nBcc: q@q.example", body: "b" },
    ]) expect((await call(t, "send_mail", bad)).error, JSON.stringify(bad)).toBe(true);
    expect(sent).toHaveLength(2);
  });
});

describe("htmlToText", () => {
  it("keeps lines and web links, drops code, comments and other links", () => {
    expect(htmlToText('<head><title>t</title></head>a<br>b<!-- <p>no</p> --><script>x()</script> <a href="javascript:x">c</a> &#65;&#x1F600;&bogus;')).toBe("a\nb c A😀&bogus;");
    expect(htmlToText("<p>unclosed <a href='https://x.example'")).toBe("unclosed");
  });
});
