/// <reference types="vite/client" />

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleEmail } from "../src/ingest/handler";
import * as logos from "../src/avatars/store";
import * as notify from "../src/push/notify";
import { fakeEmail } from "./helpers";

let notifyAll: ReturnType<typeof vi.spyOn>;


const files = import.meta.glob("./fixtures/*.eml", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const fx = (name: string): string => {
  const s = files[`./fixtures/${name}`];
  if (s === undefined) throw new Error(`missing fixture ${name}`);
  return s;
};

async function deliver(msg: ForwardableEmailMessage, e: typeof env = env) {
  const ctx = createExecutionContext();
  await handleEmail(msg, e, ctx);
  await waitOnExecutionContext(ctx);
}
const rows = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).all<any>()).results;
const r2Keys = async () => (await env.MAIL.list()).objects.map((o) => o.key);

beforeEach(async () => {
  await env.DB.exec("DELETE FROM message_tags");
  await env.DB.exec("DELETE FROM messages_fts");
  await env.DB.exec("DELETE FROM messages");
  await env.DB.exec("DELETE FROM addresses");
  await env.DB.exec("DELETE FROM tags");
  await env.DB.exec("DELETE FROM spam_senders");
  await env.DB.exec("DELETE FROM meta WHERE key LIKE 'spam_%'");
  vi.restoreAllMocks();
  notifyAll = vi.spyOn(notify, "notifyAll").mockResolvedValue(undefined);
  // no real lookups for the fixtures' senders
  vi.spyOn(logos, "cacheLogo").mockResolvedValue(false);
  vi.spyOn(logos, "cacheGravatar").mockResolvedValue(false);
  for (const k of await r2Keys()) await env.MAIL.delete(k);
});

describe("handleEmail", () => {
  it("stores a plain delivery", async () => {
    const raw = fx("plain.eml");
    await deliver(fakeEmail(raw));
    const m = await rows("SELECT * FROM messages");
    expect(m).toHaveLength(1);
    expect(m[0].recipient_local).toBe("me");
    expect(m[0].in_inbox).toBe(1);
    expect(m[0].read).toBe(0);
    expect(m[0].direction).toBe("in");
    expect(m[0].size).toBe(new TextEncoder().encode(raw).byteLength);
    expect(JSON.parse(m[0].to_addrs)).toEqual(["bob@example.test", "carol@example.test"]);
    expect(JSON.parse(m[0].auth_results).spf).toBe("pass");
    expect(m[0].r2_key).toBe(`raw/${m[0].id}.eml`);
    const obj = await env.MAIL.get(m[0].r2_key);
    expect(await obj!.text()).toBe(raw);
    const fts = await rows("SELECT message_id FROM messages_fts WHERE messages_fts MATCH 'hello'");
    expect(fts.map((r) => r.message_id)).toEqual([m[0].id]);
  });

  it("records unknown address as unreviewed", async () => {
    await deliver(fakeEmail(fx("plain.eml"), "New@example.test"));
    const a = await rows("SELECT * FROM addresses WHERE local_part='new'");
    expect(a).toHaveLength(1);
    expect(a[0].reviewed).toBe(0);
  });

  it("delete rule files mail in Trash, quietly, and it can be restored", async () => {
    await env.DB.exec("INSERT INTO addresses (local_part, first_seen, action) VALUES ('spam', 1, 'delete')");
    const msg = fakeEmail(fx("plain.eml"), "spam@example.test");
    await deliver(msg);
    const m = await rows("SELECT * FROM messages");
    expect(m).toHaveLength(1);
    expect(m[0].trashed_at).toBe(m[0].received_at);
    expect(m[0]).toMatchObject({ read: 1, spam: 0, spam_check: "off", in_inbox: 1 }); // in_inbox: where a restore puts it
    expect(await r2Keys()).toEqual([m[0].r2_key]);
    expect(notifyAll).not.toHaveBeenCalled();
    expect(logos.cacheLogo).not.toHaveBeenCalled();
    expect(await rows("SELECT * FROM spam_senders")).toEqual([]);
    expect((await rows("SELECT dropped_count FROM addresses WHERE local_part='spam'"))[0].dropped_count).toBe(1);
    expect(msg.setReject).not.toHaveBeenCalled();
  });

  it("tag rule with skip_inbox", async () => {
    await env.DB.exec("INSERT INTO tags (id, name) VALUES ('t1', 'shopping')");
    await env.DB.exec("INSERT INTO addresses (local_part, first_seen, action, tag_id, skip_inbox) VALUES ('shop', 1, 'tag', 't1', 1)");
    await deliver(fakeEmail(fx("plain.eml"), "shop@example.test"));
    const m = await rows("SELECT id, in_inbox, received_at FROM messages");
    expect(m[0].in_inbox).toBe(0);
    const t = await rows("SELECT * FROM message_tags");
    expect(t).toEqual([{ message_id: m[0].id, tag_id: "t1", received_at: m[0].received_at }]);
  });

  it("threads replies", async () => {
    await deliver(fakeEmail(fx("plain.eml")));
    const reply = [
      "Message-ID: <reply-1@example.com>",
      "From: bob@example.test",
      "To: alice@example.com",
      "Subject: Re: Hello plain",
      "In-Reply-To: <plain-1@example.com>",
      "",
      "thanks",
      "",
    ].join("\r\n");
    await deliver(fakeEmail(reply));
    const m = await rows("SELECT message_id, thread_id FROM messages");
    expect(m).toHaveLength(2);
    expect(m[0].thread_id).toBe(m[1].thread_id);
  });

  it("threads replies to a message that never arrived, and that message when it comes late", async () => {
    const root = "acme/api/pull/482@github.com";
    const gh = (id: string, extra: string[]) =>
      fakeEmail([`Message-ID: <${id}>`, "From: notifications@github.com", "To: me@example.test", "Subject: PR", ...extra, "", "hi", ""].join("\r\n"));
    const reply = [`In-Reply-To: <${root}>`, `References: <${root}>`];
    await deliver(gh("c1@github.com", reply));
    await deliver(gh("c2@github.com", reply));
    await deliver(gh(root, []));
    await deliver(gh("other@github.com", ["In-Reply-To: <acme/api/pull/9@github.com>"]));
    const m = await rows("SELECT message_id, thread_id FROM messages");
    const thread = (id: string) => m.find((x) => x.message_id === id).thread_id;
    expect(thread("c2@github.com")).toBe(thread("c1@github.com"));
    expect(thread(root)).toBe(thread("c1@github.com"));
    expect(thread("other@github.com")).not.toBe(thread(root));
  });

  it("ignores duplicate delivery to the same address", async () => {
    await deliver(fakeEmail(fx("plain.eml")));
    await deliver(fakeEmail(fx("plain.eml")));
    expect(await rows("SELECT * FROM messages")).toHaveLength(1);
    expect(await rows("SELECT * FROM messages_fts")).toHaveLength(1);
    expect(await r2Keys()).toHaveLength(1);
  });

  it("same message to two addresses gives two rows", async () => {
    await deliver(fakeEmail(fx("plain.eml"), "a@example.test"));
    await deliver(fakeEmail(fx("plain.eml"), "b@example.test"));
    expect(await rows("SELECT * FROM messages")).toHaveLength(2);
    expect(await r2Keys()).toHaveLength(2);
  });

  it("stores a malformed message with fallbacks", async () => {
    await deliver(fakeEmail(fx("malformed.eml")));
    const m = await rows("SELECT * FROM messages");
    expect(m).toHaveLength(1);
    expect(m[0].from_addr).toBe("(unknown sender)");
    expect(Math.abs(Date.now() - m[0].received_at)).toBeLessThan(5000);
  });

  it("stores a near-limit message headers-only", async () => {
    const head = "Message-ID: <big-1@example.com>\r\nFrom: a@example.com\r\nTo: me@example.test\r\nSubject: big headers only\r\n" +
      "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n";
    const line = "Plenty of readable text that a full parse would turn into a snippet, padded out to a long line....\r\n";
    const target = 24 * 1024 * 1024;
    const headBytes = new TextEncoder().encode(head);
    const lineBytes = new TextEncoder().encode(line);
    const n = Math.floor((target - headBytes.length) / lineBytes.length);
    const bytes = new Uint8Array(headBytes.length + n * lineBytes.length);
    bytes.set(headBytes, 0);
    for (let i = 0; i < n; i++) bytes.set(lineBytes, headBytes.length + i * lineBytes.length);
    await deliver(fakeEmail(bytes));
    const m = await rows("SELECT * FROM messages");
    expect(m).toHaveLength(1);
    expect(m[0].snippet).toBe("");
    expect(m[0].from_addr).toBe("a@example.com");
    expect(m[0].subject).toBe("big headers only");
    expect(m[0].size).toBe(bytes.length);
    expect((await env.MAIL.head(m[0].r2_key))!.size).toBe(bytes.length);
  }, 60_000);

  it("streams a large message with an attachment to R2 byte for byte", async () => {
    const head = "Message-ID: <big-att@example.com>\r\nFrom: a@example.com\r\nTo: me@example.test\r\nSubject: big attachment\r\n" +
      "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nsee attached\r\n" +
      "--b\r\nContent-Type: application/octet-stream; name=\"big.bin\"\r\nContent-Transfer-Encoding: base64\r\n\r\n";
    const line = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3\r\n";
    const body = head + line.repeat(Math.ceil((2 * 1024 * 1024) / line.length)) + "--b--\r\n";
    const bytes = new TextEncoder().encode(body);
    await deliver(fakeEmail(bytes));
    const m = await rows("SELECT * FROM messages");
    expect(m).toHaveLength(1);
    expect(m[0].subject).toBe("big attachment");
    expect(m[0].has_attachments).toBe(1);
    expect(m[0].size).toBe(bytes.length);
    const stored = new Uint8Array(await (await env.MAIL.get(m[0].r2_key))!.arrayBuffer());
    expect(stored.length).toBe(bytes.length);
    expect(stored.every((b, i) => b === bytes[i])).toBe(true);
  }, 60_000);

  it("still stores mail when the rule lookup throws", async () => {
    const realPrepare = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, "prepare").mockImplementationOnce(() => {
      throw new Error("D1 down");
    });
    spy.mockImplementation((q: string) => realPrepare(q));
    try {
      await deliver(fakeEmail(fx("plain.eml")));
    } finally {
      spy.mockRestore();
    }
    const m = await rows("SELECT in_inbox FROM messages");
    expect(m).toHaveLength(1);
    expect(m[0].in_inbox).toBe(1);
  });
});

describe("spam filing", () => {
  const withAi = (run: () => Promise<unknown>) => {
    const fake = { run: vi.fn(run) };
    return { fake, e: { ...env, AI: fake } as unknown as typeof env };
  };
  const score = (n: number) => async () => ({ answers: { spam: { noul: n } } });
  const tagged = async () => {
    await env.DB.exec("INSERT INTO tags (id, name) VALUES ('t1', 'shopping')");
    await env.DB.exec("INSERT INTO addresses (local_part, first_seen, action, tag_id) VALUES ('me', 1, 'tag', 't1')");
  };

  it("spam goes to Spam", async () => {
    await tagged();
    const { e } = withAi(score(0.95));
    await deliver(fakeEmail(fx("plain.eml")), e);
    const m = await rows("SELECT * FROM messages");
    expect(m).toHaveLength(1);
    expect(m[0].spam).toBe(1);
    expect(m[0].in_inbox).toBe(0);
    expect(m[0].spam_score).toBe(0.95);
    expect(m[0].spam_check).toBe("checked");
    expect(await rows("SELECT * FROM message_tags")).toHaveLength(0);
    expect(notifyAll).not.toHaveBeenCalled();
    const s = await rows("SELECT received FROM spam_senders");
    expect(s[0].received).toBe(1);
    expect(m[0].spam_at).toBe(m[0].received_at);
  });

  it("counts today's AI checks for Settings → Usage", async () => {
    await env.DB.exec("DELETE FROM meta WHERE key = 'ai_checks_day'");
    const { e } = withAi(score(0.1));
    await deliver(fakeEmail(fx("plain.eml")), e);
    const v = await rows("SELECT value FROM meta WHERE key = 'ai_checks_day'");
    expect(v[0].value).toBe(`${new Date().toISOString().slice(0, 10)} 1`);
  });

  it("ham is kept and tagged; tagged mail skips the inbox but still pings", async () => {
    await tagged();
    const { e } = withAi(score(0.1));
    await deliver(fakeEmail(fx("plain.eml")), e);
    const m = await rows("SELECT * FROM messages");
    expect(m[0].spam).toBe(0);
    expect(m[0].in_inbox).toBe(0); // the inbox is untagged mail; this shows under its tag and in All Mail
    expect(m[0].spam_check).toBe("checked");
    expect(m[0].spam_at).toBeNull();
    expect(await rows("SELECT * FROM message_tags")).toHaveLength(1);
    expect(notifyAll).toHaveBeenCalledTimes(1);
    // received counts every kept message, not only spam
    expect((await rows("SELECT received FROM spam_senders"))[0].received).toBe(1);
  });

  it("AI failure delivers to inbox", async () => {
    const { e } = withAi(async () => {
      throw new Error("boom");
    });
    await deliver(fakeEmail(fx("plain.eml")), e);
    const m = await rows("SELECT * FROM messages");
    expect(m[0].spam).toBe(0);
    expect(m[0].in_inbox).toBe(1);
    expect(m[0].spam_check).toBe("failed");
    expect(notifyAll).toHaveBeenCalledTimes(1);
  });

  it("delete rule never calls Clef", async () => {
    await env.DB.exec("INSERT INTO addresses (local_part, first_seen, action) VALUES ('me', 1, 'delete')");
    const { fake, e } = withAi(score(0.95));
    await deliver(fakeEmail(fx("plain.eml")), e);
    expect(fake.run).not.toHaveBeenCalled();
  });
});

describe("empty Message-ID", () => {
  for (const [label, hdr] of [["<>", "<>"], ["< >", "< >"]] as const) {
    it(`stores two mails with Message-ID: ${label} as separate messages`, async () => {
      const raw = (n: number) => `Message-ID: ${hdr}\r\nFrom: a@example.com\r\nTo: me@example.test\r\nSubject: s${n}\r\n\r\nbody ${n}\r\n`;
      await deliver(fakeEmail(raw(1)));
      await deliver(fakeEmail(raw(2)));
      const m = await rows("SELECT message_id FROM messages");
      expect(m).toHaveLength(2);
      for (const r of m) expect(r.message_id).toMatch(/@slopmail\.invalid$/);
      expect(await r2Keys()).toHaveLength(2);
    });
  }
});
