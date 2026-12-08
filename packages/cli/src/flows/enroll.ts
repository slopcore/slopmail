import type { CfClient } from "../cf/client.js";
import { d1Query } from "../cf/storage.js";
import type { Install } from "../cf/workers.js";
import { newEnrollToken } from "../secrets.js";
import type { Ui } from "../ui.js";

export interface EnrollDeps {
  cf: CfClient;
  ui: Ui;
  now(): number;
}

export async function printEnrollLink(deps: EnrollDeps, install: Install): Promise<string> {
  const { token, hash, expiresAt } = newEnrollToken(deps.now());
  await d1Query(
    deps.cf,
    install.d1Id,
    "INSERT INTO enroll_tokens (token_hash, expires_at) VALUES (?, ?)",
    [hash, expiresAt],
  );
  const url = `https://${install.hostname}/enroll#${token}`;
  deps.ui.note(`${url}\n\nThis one-time link expires in 1 hour.`, "Passkey enrollment link");
  return url;
}
