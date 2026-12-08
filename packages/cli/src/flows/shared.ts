import { CfError } from "../cf/client.js";
import { ResendError } from "../resend.js";
import type { Ui } from "../ui.js";
import { WranglerError } from "../wrangler.js";

export const SPAM_CHECKING_NOTE =
  "Spam checking is on: mail from unknown senders is checked by Cloudflare Workers AI. Turn it off in Settings → Spam.";

export class CancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "CancelledError";
  }
}

export function scrubSecrets(text: string, secrets: string[]): string {
  const unique = [...new Set(secrets.filter((s) => s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  let out = text;
  for (const secret of unique) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/Authorization\s*:\s*[^\r\n,;]+/gi, "[REDACTED]");
  out = out.replace(/Bearer\s+\S+/gi, "[REDACTED]");
  return out;
}

export function sanitizeError(err: unknown, secrets: string[]): Error {
  if (err instanceof Error) {
    const cleanMsg = scrubSecrets(err.message, secrets);
    const cleanStack =
      typeof err.stack === "string" ? scrubSecrets(err.stack, secrets) : undefined;
    const hasCause = "cause" in err && err.cause !== undefined;
    const cleanCause = hasCause ? sanitizeError(err.cause, secrets) : undefined;

    if (err instanceof CfError) {
      const cleanPath = scrubSecrets(err.path, secrets);
      if (
        cleanMsg === err.message &&
        cleanPath === err.path &&
        cleanStack === err.stack &&
        !hasCause
      ) {
        return err;
      }
      const sanitized = new CfError(cleanMsg, err.status, [...err.codes], cleanPath);
      if (cleanStack !== undefined) {
        sanitized.stack = cleanStack;
      }
      if (cleanCause !== undefined) {
        (sanitized as Error & { cause?: unknown }).cause = cleanCause;
      }
      return sanitized;
    }

    if (err instanceof WranglerError) {
      if (cleanMsg === err.message && cleanStack === err.stack && !hasCause) {
        return err;
      }
      const sanitized = new WranglerError(cleanMsg, err.code);
      if (cleanStack !== undefined) {
        sanitized.stack = cleanStack;
      }
      if (cleanCause !== undefined) {
        (sanitized as Error & { cause?: unknown }).cause = cleanCause;
      }
      return sanitized;
    }

    if (err instanceof ResendError) {
      const cleanName = scrubSecrets(err.name_, secrets);
      if (
        cleanMsg === err.message &&
        cleanName === err.name_ &&
        cleanStack === err.stack &&
        !hasCause
      ) {
        return err;
      }
      const sanitized = new ResendError(cleanMsg, err.status, cleanName);
      if (cleanStack !== undefined) {
        sanitized.stack = cleanStack;
      }
      if (cleanCause !== undefined) {
        (sanitized as Error & { cause?: unknown }).cause = cleanCause;
      }
      return sanitized;
    }

    if (cleanMsg === err.message && cleanStack === err.stack && !hasCause) {
      return err;
    }

    const sanitized =
      cleanCause !== undefined
        ? new Error(cleanMsg, { cause: cleanCause })
        : new Error(cleanMsg);
    sanitized.name = err.name;
    if (cleanStack !== undefined) {
      sanitized.stack = cleanStack;
    }
    return sanitized;
  }

  return new Error(scrubSecrets(String(err), secrets));
}

export async function withSpinner<T>(
  ui: Ui,
  startMsg: string,
  stopMsg: string,
  fn: () => Promise<T>,
): Promise<T> {
  const spin = ui.spinner();
  spin.start(startMsg);
  try {
    const res = await fn();
    spin.stop(stopMsg);
    return res;
  } catch (err) {
    spin.stop(`${startMsg} failed`);
    throw err;
  }
}
