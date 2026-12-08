import { describe, expect, it } from "vitest";
import { CfError } from "../src/cf/client.js";
import { sanitizeError } from "../src/flows/shared.js";
import { ResendError } from "../src/resend.js";
import { WranglerError } from "../src/wrangler.js";

describe("sanitizeError", () => {
  const secret = "cf_secret_token_99999";

  it("preserves CfError metadata while scrubbing secrets from message, path, stack, and cause", () => {
    const cause = new Error(`Nested cause leaked ${secret} and Bearer tok_nested`);
    const err = new CfError(
      `Cloudflare API error (403) with ${secret}`,
      403,
      [10000, 9109],
      `/accounts/acc-1/${secret}`,
    );
    (err as Error & { cause?: unknown }).cause = cause;

    const sanitized = sanitizeError(err, [secret]);

    expect(sanitized).toBeInstanceOf(CfError);
    const cfErr = sanitized as CfError & { cause?: Error };
    expect(cfErr.status).toBe(403);
    expect(cfErr.codes).toEqual([10000, 9109]);
    expect(cfErr.path).toBe("/accounts/acc-1/[REDACTED]");
    expect(cfErr.message).not.toContain(secret);
    expect(cfErr.message).toContain("[REDACTED]");
    expect(cfErr.stack).not.toContain(secret);
    expect(cfErr.cause).toBeInstanceOf(Error);
    expect(cfErr.cause?.message).not.toContain(secret);
    expect(cfErr.cause?.message).not.toContain("tok_nested");
    expect(cfErr.cause?.message).toContain("[REDACTED]");
  });

  it("preserves WranglerError and ResendError metadata while scrubbing secrets", () => {
    const wranglerErr = new WranglerError(`wrangler failed with ${secret}`, 1);
    const cleanWrangler = sanitizeError(wranglerErr, [secret]);
    expect(cleanWrangler).toBeInstanceOf(WranglerError);
    expect((cleanWrangler as WranglerError).code).toBe(1);
    expect(cleanWrangler.message).not.toContain(secret);

    const resendErr = new ResendError(`resend failed with ${secret}`, 422, `err_${secret}`);
    const cleanResend = sanitizeError(resendErr, [secret]);
    expect(cleanResend).toBeInstanceOf(ResendError);
    expect((cleanResend as ResendError).status).toBe(422);
    expect((cleanResend as ResendError).name_).toBe("err_[REDACTED]");
    expect(cleanResend.message).not.toContain(secret);
  });
});
