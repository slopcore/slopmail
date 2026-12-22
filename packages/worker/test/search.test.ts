import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { toFtsQuery } from "../src/api/routes/search";
import { api, loginAs } from "./helpers";
import { deliver, mail, resetAll, seedStandard } from "./seed";

let cookie: string;
const files = import.meta.glob("./fixtures/*.eml", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const fixture = (n: string) => files[`./fixtures/${n}`]!;
const search = async (q: string) => {
  const res = await api(`/api/search?q=${encodeURIComponent(q)}`, { cookie });
  return { status: res.status, body: await res.json<any>() };
};

beforeEach(async () => {
  await resetAll();
  await seedStandard();
  await deliver(fixture("plain.eml"), "me@example.test");
  await deliver(fixture("iso-8859-1.eml"), "me@example.test");
  cookie = await loginAs();
});

describe("toFtsQuery", () => {
  it("quotes and prefixes tokens", () => {
    expect(toFtsQuery("amazon order")).toBe('"amazon"* "order"*');
  });
  it("keeps punctuation inside the quotes, but never a quote", () => {
    expect(toFtsQuery("acme/api src/users.ts")).toBe('"acme/api"* "src/users.ts"*');
    expect(toFtsQuery('a"b OR "c"')).toBe('"a b"* "OR"* "c"*');
    expect(toFtsQuery("acme / api")).toBe('"acme"* "api"*');
  });
  it("returns null when nothing remains", () => {
    expect(toFtsQuery('"')).toBeNull();
    expect(toFtsQuery("*")).toBeNull();
    expect(toFtsQuery("  ")).toBeNull();
  });
});

describe("GET /api/search", () => {
  it.each(["NEAR(a b)", "a OR b", "-foo", "subject:hi", '"unterminated', "(", "💥"])("never 500s on %s", async (q) => {
    expect((await search(q)).status).toBe(200);
  });

  it("matches body, diacritics and to text", async () => {
    const hello = await search("hello");
    expect(hello.body.threads.map((t: any) => t.subject)).toContain("Hello plain");
    expect((await search("café")).body.threads).toHaveLength(1);
    expect((await search("cafe")).body.threads).toHaveLength(1);
    const to = await search("carol@example");
    expect(to.body.threads.map((t: any) => t.subject)).toEqual(["Hello plain"]);
  });

  it("finds words joined by punctuation", async () => {
    await deliver("Message-ID: <s1@x>\r\nFrom: ci@x.example\r\nTo: me@example.test\r\nSubject: [acme/api] Run failed\r\n\r\nat getUser (src/users.ts:42:11)\r\n", "me@example.test");
    for (const q of ["acme/api", "[acme/ap", "src/users.ts", "src/users.ts:42", "(src/users.ts:42:11)"]) {
      expect((await search(q)).body.threads.map((t: any) => t.subject), q).toEqual(["[acme/api] Run failed"]);
    }
    expect((await search("api/acme")).body.threads).toEqual([]);
  });

  it("empty query gives empty threads", async () => {
    expect((await search("*")).body).toEqual({ threads: [] });
  });

  it("excludes trashed messages", async () => {
    const id = (await env.DB.prepare("SELECT id FROM messages WHERE subject = 'Hello plain'").first<{ id: string }>())!.id;
    expect((await search("dave@example")).body.threads).toHaveLength(1);
    await env.DB.prepare("UPDATE messages SET trashed_at = 1 WHERE id = ?").bind(id).run();
    expect((await search("dave@example")).body.threads).toHaveLength(0);
  });

  it("search skips spam", async () => {
    expect((await search("dave@example")).body.threads).toHaveLength(1);
    await env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0 WHERE subject = 'Hello plain'").run();
    expect((await search("dave@example")).body.threads).toHaveLength(0);
  });

  it("returns bounded results for a common word", async () => {
    const r = await search("sender");
    expect(r.body.threads.length).toBeGreaterThan(0);
    expect(r.body.threads.length).toBeLessThanOrEqual(50);
  });

  it("requires a session", async () => {
    expect((await api("/api/search?q=hello")).status).toBe(401);
  });
});

describe("error handling", () => {
  const withDb = (fail: (sql: string) => Error | null) =>
    Object.assign(Object.create(Object.getPrototypeOf(env)), env, {
      DB: new Proxy(env.DB, {
        get: (t, k) =>
          k === "prepare"
            ? (sql: string) => {
                const e = fail(sql);
                if (e) throw e;
                return t.prepare(sql);
              }
            : (t as any)[k].bind(t),
      }),
    }) as typeof env;

  it("treats only fts5 errors as an empty result; other SQL errors are a JSON 500", async () => {
    const fts = await api("/api/search?q=hello", { cookie, env: withDb((q) => (q.includes("messages_fts") ? new Error("D1_ERROR: fts5: syntax error near") : null)) });
    expect(await fts.json()).toEqual({ threads: [] });
    const other = await api("/api/search?q=hello", { cookie, env: withDb((q) => (q.includes("messages_fts") ? new Error("D1_ERROR: syntax error near FROM") : null)) });
    expect(other.status).toBe(500);
    expect(await other.json()).toEqual({ error: "internal" });
  });

  it("unknown /api paths are JSON 404", async () => {
    const r = await api("/api/nope", { cookie });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });
});
