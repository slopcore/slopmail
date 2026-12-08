import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { decideSpam, isQuotaError, spamSettings, type SpamInput } from "../src/spam/decide";

const input: SpamInput = {
  fromAddr: "Anna@Shop.COM",
  fromName: "Anna",
  recipientLocal: "me",
  subject: "Hello",
  auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
  hasAttachments: false,
  bodyText: "x".repeat(20000),
  addressIsNew: true,
};

function withAi(run: (model: string, payload: unknown) => Promise<unknown>) {
  const fake = { run: vi.fn(run) };
  return { fake, e: { ...env, AI: fake } as unknown as Env };
}
const answer = (noul: unknown) => async () => ({ answers: { spam: { noul } } });

beforeEach(async () => {
  await env.DB.exec("DELETE FROM spam_allow");
  await env.DB.exec("DELETE FROM spam_senders");
  await env.DB.exec("DELETE FROM sent_recipients");
  await env.DB.exec("UPDATE meta SET value = '1' WHERE key = 'spam_enabled'");
  await env.DB.exec("UPDATE meta SET value = '0.8' WHERE key = 'spam_threshold'");
});
afterEach(() => vi.useRealTimers());

describe("decideSpam", () => {
  it("is off when disabled or without a binding", async () => {
    const { fake, e } = withAi(answer(0.99));
    await env.DB.exec("UPDATE meta SET value = '0' WHERE key = 'spam_enabled'");
    expect(await decideSpam(e, input)).toEqual({ spam: false, score: null, check: "off", quotaExhausted: false });
    expect(fake.run).not.toHaveBeenCalled();
    await env.DB.exec("UPDATE meta SET value = '1' WHERE key = 'spam_enabled'");
    expect((await decideSpam({ ...env, AI: undefined } as Env, input)).check).toBe("off");
  });

  it("skips Clef for an allowed sender", async () => {
    const { fake, e } = withAi(answer(0.99));
    await env.DB.exec("INSERT INTO spam_allow (address, created_at) VALUES ('anna@shop.com', 1)");
    expect(await decideSpam(e, input)).toMatchObject({ spam: false, score: null, check: "allowed" });
    expect(fake.run).not.toHaveBeenCalled();
  });

  it("skips Clef for someone we have mailed", async () => {
    const { fake, e } = withAi(answer(0.99));
    await env.DB.exec("INSERT INTO sent_recipients (address) VALUES ('anna@shop.com')");
    expect((await decideSpam(e, input)).check).toBe("allowed");
    expect(fake.run).not.toHaveBeenCalled();
  });

  it("treats a score above the threshold as spam and sends the sender history", async () => {
    await env.DB.exec(
      "INSERT INTO spam_senders (address, received, marked_spam, marked_not_spam) VALUES ('anna@shop.com', 5, 2, 1)",
    );
    const { fake, e } = withAi(answer(0.93));
    expect(await decideSpam(e, input)).toEqual({ spam: true, score: 0.93, check: "checked", quotaExhausted: false });
    const [model, payload] = fake.run.mock.calls[0] as [string, any];
    expect(model).toBe("@cf/cloudflare/clef-flash");
    expect(payload.model).toBe("clef-flash");
    expect(payload.questions.spam.type).toBe("noul");
    expect(payload.state.sender).toEqual({ received: 5, markedSpam: 2, markedNotSpam: 1 });
    expect(payload.state.body.length).toBeLessThanOrEqual(8000);
  });

  it("treats a score below the threshold as not spam, honouring a custom threshold", async () => {
    const { e } = withAi(answer(0.5));
    expect(await decideSpam(e, input)).toEqual({ spam: false, score: 0.5, check: "checked", quotaExhausted: false });
    await env.DB.exec("UPDATE meta SET value = '0.4' WHERE key = 'spam_threshold'");
    expect((await decideSpam(e, input)).spam).toBe(true);
  });

  it("treats a malformed answer as a failed check", async () => {
    for (const result of [{}, { answers: { spam: { noul: "x" } } }, { answers: { spam: { noul: 5 } } }, { answers: { spam: { noul: -1 } } }]) {
      const { e } = withAi(async () => result);
      expect(await decideSpam(e, input)).toEqual({ spam: false, score: null, check: "failed", quotaExhausted: false });
    }
  });

  it("treats a timeout as a failed check", async () => {
    vi.useFakeTimers();
    const { e } = withAi(() => new Promise(() => {}));
    const p = decideSpam(e, input);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await p).check).toBe("failed");
  });

  it("flags quota errors only", async () => {
    const quota = withAi(async () => {
      throw new Error("3036: You have used up your daily free allocation of 10,000 neurons.");
    });
    expect(await decideSpam(quota.e, input)).toMatchObject({ check: "failed", quotaExhausted: true });
    const other = withAi(async () => {
      throw new Error("3040: capacity");
    });
    expect(await decideSpam(other.e, input)).toMatchObject({ check: "failed", quotaExhausted: false });
  });
});

describe("spamSettings / isQuotaError", () => {
  it("reads the defaults", async () => {
    expect(await spamSettings(env.DB)).toEqual({ enabled: true, threshold: 0.8 });
  });
  it("matches the daily allocation error", () => {
    expect(isQuotaError(new Error("AiError: 3036: daily free allocation"))).toBe(true);
    expect(isQuotaError("nope")).toBe(false);
  });
});
