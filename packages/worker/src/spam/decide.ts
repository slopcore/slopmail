import type { SpamCheck } from "../api/threads";
import type { Env } from "../env";

export interface SpamInput {
  fromAddr: string;
  fromName: string | null;
  recipientLocal: string;
  subject: string;
  auth: { spf: string; dkim: string; dmarc: string } | null;
  hasAttachments: boolean;
  bodyText: string;
  addressIsNew: boolean;
}

export interface SpamDecision {
  spam: boolean;
  score: number | null;
  check: SpamCheck;
  quotaExhausted: boolean;
}

const MODEL = "@cf/cloudflare/clef-flash";
const TIMEOUT_MS = 3000;
const BODY_MAX = 8000;
const DEFAULT_THRESHOLD = 0.8;
const INSTRUCTIONS = "Is this email unsolicited bulk mail, a scam, or phishing, rather than mail the recipient would want?";
const SETTINGS_SQL = "SELECT key, value FROM meta WHERE key IN ('spam_enabled', 'spam_threshold')";

function parseSettings(rows: { key: string; value: string }[]): { enabled: boolean; threshold: number } {
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const t = Number(m.get("spam_threshold"));
  return { enabled: m.get("spam_enabled") !== "0", threshold: m.has("spam_threshold") && Number.isFinite(t) ? t : DEFAULT_THRESHOLD };
}

export async function spamSettings(db: D1Database): Promise<{ enabled: boolean; threshold: number }> {
  const { results } = await db.prepare(SETTINGS_SQL).all<{ key: string; value: string }>();
  return parseSettings(results);
}

/**
 * Workers AI "Account limited" error: code 3036 (HTTP 429), "You have used up your daily free allocation of
 * 10,000 neurons." Source: https://developers.cloudflare.com/workers-ai/platform/errors/
 */
export function isQuotaError(e: unknown): boolean {
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /\b3036\b|daily free allocation/i.test(text);
}

const outcome = (check: SpamCheck, spam = false, score: number | null = null, quotaExhausted = false): SpamDecision => ({
  spam,
  score,
  check,
  quotaExhausted,
});

/** Never throws: any failure is a "failed" check, which delivers the mail to the inbox. */
export async function decideSpam(env: Env, input: SpamInput): Promise<SpamDecision> {
  try {
    const from = input.fromAddr.toLowerCase();
    const [settingsRes, allow, sent, sender] = await env.DB.batch([
      env.DB.prepare(SETTINGS_SQL),
      env.DB.prepare("SELECT 1 FROM spam_allow WHERE address = ?").bind(from),
      env.DB.prepare("SELECT 1 FROM sent_recipients WHERE address = ?").bind(from),
      env.DB.prepare("SELECT received, marked_spam, marked_not_spam FROM spam_senders WHERE address = ?").bind(from),
    ]);
    const { enabled, threshold } = parseSettings(settingsRes!.results as { key: string; value: string }[]);
    if (!enabled || !env.AI) return outcome("off");
    if (allow!.results.length > 0 || sent!.results.length > 0) return outcome("allowed");

    const s = sender!.results[0] as { received: number; marked_spam: number; marked_not_spam: number } | undefined;
    const payload = {
      model: "clef-flash",
      state: {
        from,
        fromName: input.fromName,
        to: input.recipientLocal,
        subject: input.subject,
        auth: input.auth,
        hasAttachments: input.hasAttachments,
        body: input.bodyText.slice(0, BODY_MAX),
        sender: { received: s?.received ?? 0, markedSpam: s?.marked_spam ?? 0, markedNotSpam: s?.marked_not_spam ?? 0 },
        addressFirstSeen: input.addressIsNew,
      },
      questions: { spam: { type: "noul", instructions: INSTRUCTIONS } },
    };

    // The generated Ai type does not know clef-flash yet, so call it through a minimal shape.
    const ai = env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("clef timeout")), TIMEOUT_MS);
    });
    let out: unknown;
    try {
      out = await Promise.race([ai.run(MODEL, payload), timeout]);
    } finally {
      clearTimeout(timer);
    }
    const score = (out as { answers?: { spam?: { noul?: unknown } } } | null)?.answers?.spam?.noul;
    if (typeof score !== "number" || !(score >= 0 && score <= 1)) return outcome("failed");
    return outcome("checked", score >= threshold, score);
  } catch (e) {
    return outcome("failed", false, null, isQuotaError(e));
  }
}
