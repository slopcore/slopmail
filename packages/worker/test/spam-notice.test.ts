/// <reference types="vite/client" />

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleEmail } from "../src/ingest/handler";
import * as notify from "../src/push/notify";
import { sendQuotaNotice } from "../src/spam/notice";
import { fakeEmail } from "./helpers";

let notifyAll: ReturnType<typeof vi.spyOn>;


const rows = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).all<any>()).results;
const SUBJECT = "Spam checking paused until 00:00 UTC";
const mail = (n: number) =>
  `Message-ID: <q-${n}@example.com>\r\nFrom: a${n}@example.com\r\nTo: me@example.test\r\nSubject: s${n}\r\n\r\nbody ${n}\r\n`;
const quotaEnv = {
  ...env,
  AI: {
    run: vi.fn(async () => {
      throw new Error("3036: you have used up your daily free allocation of 10,000 neurons");
    }),
  },
} as unknown as typeof env;

async function deliver(raw: string) {
  const ctx = createExecutionContext();
  await handleEmail(fakeEmail(raw), quotaEnv, ctx);
  await waitOnExecutionContext(ctx);
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM messages_fts");
  await env.DB.exec("DELETE FROM messages");
  await env.DB.exec("DELETE FROM addresses");
  await env.DB.exec("DELETE FROM meta WHERE key LIKE 'spam_%'");
  for (const o of (await env.MAIL.list()).objects) await env.MAIL.delete(o.key);
  vi.restoreAllMocks();
  notifyAll = vi.spyOn(notify, "notifyAll").mockResolvedValue(undefined);
  vi.useRealTimers();
});

describe("quota notice", () => {
  it("quota failure sends one notice per day", async () => {
    await deliver(mail(1));
    await deliver(mail(2));
    const notices = await rows("SELECT * FROM messages WHERE subject = ?", SUBJECT);
    expect(notices).toHaveLength(1);
    expect(notices[0].in_inbox).toBe(1);
    expect(notices[0].from_addr).toBe("slopmail@example.test");
    expect(notices[0].to_addrs).toBe('["slopmail@example.test"]');
    expect(notices[0].message_id).toMatch(/^spam-quota-\d{4}-\d{2}-\d{2}@example\.test$/);
    expect(await env.MAIL.get(notices[0].r2_key)).not.toBeNull();
    // the two real mails were delivered unchecked
    const real = await rows("SELECT spam_check, in_inbox FROM messages WHERE subject <> ?", SUBJECT);
    expect(real.map((r) => [r.spam_check, r.in_inbox])).toEqual([
      ["failed", 1],
      ["failed", 1],
    ]);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 3600 * 1000);
    await deliver(mail(3));
    expect(await rows("SELECT * FROM messages WHERE subject = ?", SUBJECT)).toHaveLength(2);
  });

  it("second quota failure the same day sends no second notice", async () => {
    const now = Date.now();
    const res = await Promise.all([sendQuotaNotice(env, now), sendQuotaNotice(env, now)]);
    expect(res.filter(Boolean)).toHaveLength(1);
    expect(await rows("SELECT * FROM messages WHERE subject = ?", SUBJECT)).toHaveLength(1);
    expect(notifyAll).toHaveBeenCalledTimes(1);
  });

  it("logs when the notice cannot be stored", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    const failing = {
      ...quotaEnv,
      MAIL: {
        put: async (k: string, v: ArrayBuffer) => {
          if (n++ === 0) return env.MAIL.put(k, v);
          throw new Error("r2 down");
        },
      },
    } as unknown as typeof env;
    const ctx = createExecutionContext();
    await handleEmail(fakeEmail(mail(9)), failing, ctx);
    await waitOnExecutionContext(ctx);
    expect(err.mock.calls.some((c) => String(c[0]).includes("spam quota notice failed"))).toBe(true);
  });
});
