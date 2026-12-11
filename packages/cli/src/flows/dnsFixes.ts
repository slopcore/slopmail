// One-click DNS fixes in the web app (Settings › Domain). The Worker gets its own token that can only edit DNS
// records in this domain's zone, kept apart from the update token (which can't touch DNS) and from the CLI's token.
import { CfError } from "../cf/client.js";
import { DNS_TOKEN_SECRET, DNS_ZONE_SECRET, putWorkerSecret, type Install } from "../cf/workers.js";
import { findZone } from "../cf/zones.js";
import type { Deps } from "./install.js";
import { CancelledError, sanitizeError, withSpinner } from "./shared.js";

const DNS_WRITE = "DNS Write";

/** The name of the account-owned DNS token the CLI creates for one install (so remove can find it). */
export function dnsTokenName(domain: string): string {
  return `slopmail-dns ${domain}`;
}

/** Deletes the DNS tokens the CLI created for `domain`. Best effort: false if it couldn't. */
export async function revokeDnsTokens(cf: Deps["cf"], domain: string): Promise<boolean> {
  try {
    const tokens = await cf.paginate<{ id: string; name: string }>(`/accounts/${cf.accountId}/tokens`);
    for (const t of tokens.filter((t) => t.name === dnsTokenName(domain))) {
      await cf.request<unknown>("DELETE", `/accounts/${cf.accountId}/tokens/${encodeURIComponent(t.id)}`);
    }
    return true;
  } catch (err) {
    if (err instanceof CfError && (err.status === 401 || err.status === 403)) return false;
    throw err;
  }
}

/** The DNS Write permission group, or null when the CLI's token can't create tokens (or the account has none). */
async function dnsWriteGroup(cf: Deps["cf"]): Promise<{ id: string } | null> {
  try {
    const groups = await cf.request<{ id: string; name: string }[]>("GET", `/accounts/${cf.accountId}/tokens/permission_groups`, {
      query: { name: DNS_WRITE },
    });
    return groups.find((g) => g.name === DNS_WRITE) ?? null;
  } catch (err) {
    if (err instanceof CfError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
}

/**
 * Offers one-click DNS fixes and, if accepted, creates a token limited to DNS · Edit on this domain's zone and
 * stores it (with the zone id) as Worker secrets. Quietly does nothing when the CLI's token can't create tokens.
 */
export async function enableDnsFixes(deps: Deps, install: Install): Promise<"enabled" | "declined" | "unavailable"> {
  const cf = deps.cf;
  const group = await dnsWriteGroup(cf);
  if (!group) return "unavailable";
  const zone = await findZone(cf, install.domain);
  if (!zone) return "unavailable";

  deps.ui.note(
    [
      `Settings › Domain checks ${install.domain}'s mail DNS (SPF, DMARC and so on).`,
      "It can also fix what it finds with one click, after a passkey check. For that the Worker keeps",
      `its own Cloudflare token that can only edit DNS records for ${zone.name}.`,
      "It only ever writes the records its checks suggest, and never deletes your MX records.",
    ].join("\n"),
    "One-click DNS fixes",
  );
  const ok = await deps.ui.confirm(`Let the web app fix DNS records for ${install.domain}?`, true);
  if (deps.ui.cancelled(ok)) throw new CancelledError();
  if (!ok) return "declined";

  let token: string | undefined;
  let tokenId: string | undefined;
  try {
    // A token left by an earlier run would otherwise pile up.
    await revokeDnsTokens(cf, install.domain);
    const created = await cf.request<{ id?: string; value?: string }>("POST", `/accounts/${cf.accountId}/tokens`, {
      body: {
        name: dnsTokenName(install.domain),
        policies: [{ effect: "allow", resources: { [`com.cloudflare.api.account.zone.${zone.id}`]: "*" }, permission_groups: [{ id: group.id }] }],
      },
    });
    token = created.value;
    tokenId = created.id;
    if (!token) throw new Error("Cloudflare returned no token value");
    const value = token;
    await withSpinner(deps.ui, `Saving the DNS token in ${install.worker}…`, "DNS token saved", async () => {
      // The Worker offers fixes only once both are set, so the token goes last.
      await putWorkerSecret(cf, install.worker, DNS_ZONE_SECRET, zone.id);
      await putWorkerSecret(cf, install.worker, DNS_TOKEN_SECRET, value);
    });
  } catch (err) {
    if (tokenId) await cf.request<unknown>("DELETE", `/accounts/${cf.accountId}/tokens/${encodeURIComponent(tokenId)}`).catch(() => {});
    throw sanitizeError(err, [...(token ? [token] : []), deps.token]);
  }
  install.dnsFixes = true;
  return "enabled";
}

/** For install and upgrade: asks at most once a run, and a failure never undoes the deploy. */
export async function turnOnDnsFixes(
  deps: Deps,
  install: Install,
  enable: (deps: Deps, install: Install) => Promise<unknown> = enableDnsFixes,
): Promise<void> {
  if (install.dnsFixes || deps.dnsFixesAsked?.has(install.domain)) return;
  (deps.dnsFixesAsked ??= new Set()).add(install.domain);
  try {
    await enable(deps, install);
  } catch (err) {
    if (err instanceof CancelledError) throw err;
    deps.ui.note(
      `${err instanceof Error ? err.message : String(err)}\n\nRun \`npx slopmail ${install.domain}\` again to retry.`,
      "Couldn't turn on one-click DNS fixes",
    );
  }
}
