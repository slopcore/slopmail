import { CfError, createClient } from "../cf/client.js";
import { updateTokenTemplateUrl } from "../cf/preflight.js";
import {
  putWorkerSecret,
  UPDATE_ACCOUNT_SECRET,
  UPDATE_TOKEN_SECRET,
  type Install,
} from "../cf/workers.js";
import type { Deps } from "./install.js";
import { CancelledError, sanitizeError, withSpinner } from "./shared.js";

export type WebUpdatesOutcome = "enabled" | "cancelled";

const EXPLAIN = [
  "The web app installs new slopmail releases itself (Settings → Updates).",
  "For that, the Worker keeps a Cloudflare API token as a secret. Your CLI token can't create one",
  "(it would need Account · Account API Tokens · Edit), so create one with only:",
  "(Leave this empty to skip: you'll be asked again next time you run the CLI.)",
  "",
  "- Account · Workers Scripts · Edit (this account only)",
  "- Account · Account Analytics · Read (optional: shows your free plan usage in Settings → Usage)",
  "",
  "Anyone signed in to the mailbox can then install the latest official release from npm.",
  "Nothing else can be deployed with it from the web app.",
].join("\n");

const WORKERS_SCRIPTS_WRITE = "Workers Scripts Write";
/** Added when the account offers it: unverified whether a script PUT with an `ai` binding needs it. */
const WORKERS_AI_READ = "Workers AI Read";

/** The name of the account-owned token the CLI creates for one install (so remove can find it). */
export function updateTokenName(domain: string): string {
  return `slopmail-updates ${domain}`;
}

/** Deletes the account-owned update tokens the CLI created for `domain`. Best effort: false if it couldn't. */
export async function revokeUpdateTokens(cf: Deps["cf"], domain: string): Promise<boolean> {
  try {
    const tokens = await cf.paginate<{ id: string; name: string }>(`/accounts/${cf.accountId}/tokens`);
    for (const t of tokens.filter((t) => t.name === updateTokenName(domain))) {
      await cf.request<unknown>("DELETE", `/accounts/${cf.accountId}/tokens/${encodeURIComponent(t.id)}`);
    }
    return true;
  } catch (err) {
    if (err instanceof CfError && (err.status === 401 || err.status === 403)) return false;
    throw err;
  }
}

/** Added when the account offers it: lets the install show account-wide usage in Settings → Usage. */
const ACCOUNT_ANALYTICS_READ = "Account Analytics Read";

type TokenRow = { id: string; name: string; policies?: { permission_groups?: { id: string; name?: string }[] }[] };

async function permissionGroups(cf: Deps["cf"]) {
  const lookup = async (name: string) =>
    (
      await cf.request<{ id: string; name: string }[]>("GET", `/accounts/${cf.accountId}/tokens/permission_groups`, {
        query: { name },
      })
    ).find((g) => g.name === name);
  const scripts = await lookup(WORKERS_SCRIPTS_WRITE);
  if (!scripts) return null;
  const ai = await lookup(WORKERS_AI_READ);
  const analytics = await lookup(ACCOUNT_ANALYTICS_READ);
  return { scripts, ai, analytics };
}

async function mintToken(cf: Deps["cf"], domain: string, groups: NonNullable<Awaited<ReturnType<typeof permissionGroups>>>) {
  const created = await cf.request<{ id?: string; value?: string }>("POST", `/accounts/${cf.accountId}/tokens`, {
    body: {
      name: updateTokenName(domain),
      policies: [
        {
          effect: "allow",
          resources: { [`com.cloudflare.api.account.${cf.accountId}`]: "*" },
          permission_groups: [groups.scripts, groups.ai, groups.analytics].filter((g) => g).map((g) => ({ id: g!.id })),
        },
      ],
    },
  });
  return created;
}

/**
 * Creates an account-owned token that can only edit Workers scripts (and read Workers AI and account analytics,
 * when the account offers those) on this account. Returns null when the CLI's own token isn't allowed to create
 * tokens (Account API Tokens · Edit).
 */
export async function createUpdateToken(cf: Deps["cf"], domain: string): Promise<string | null> {
  try {
    const groups = await permissionGroups(cf);
    if (!groups) return null;
    // A token left by an earlier run (e.g. one that stopped before saving it) would otherwise pile up.
    await revokeUpdateTokens(cf, domain);
    const created = await mintToken(cf, domain, groups);
    return created.value || null;
  } catch (err) {
    if (err instanceof CfError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
}

/**
 * Installs set up before Settings → Usage have an update token that can't read account analytics. When the CLI
 * created that token, swap it for one that can: the new token is saved before the old one is deleted, so the install
 * is never left with a dead token. Best effort: any failure leaves the install as it was.
 */
export async function addAnalyticsToUpdateToken(deps: Deps, install: Install): Promise<boolean> {
  const cf = deps.cf;
  let newId: string | undefined;
  try {
    const old = (await cf.paginate<TokenRow>(`/accounts/${cf.accountId}/tokens`)).filter((t) => t.name === updateTokenName(install.domain));
    if (!old.length) return false; // a pasted token: not ours to replace
    const groups = await permissionGroups(cf);
    if (!groups?.analytics) return false;
    const has = (t: TokenRow) => (t.policies ?? []).some((p) => (p.permission_groups ?? []).some((g) => g.id === groups.analytics!.id));
    if (old.every(has)) return false;
    const created = await mintToken(cf, install.domain, groups);
    newId = created.id;
    if (!created.value) throw new Error("no token value");
    await saveUpdateToken(deps, install, created.value);
    newId = undefined;
    for (const t of old) await cf.request<unknown>("DELETE", `/accounts/${cf.accountId}/tokens/${encodeURIComponent(t.id)}`);
    return true;
  } catch {
    if (newId) await cf.request<unknown>("DELETE", `/accounts/${cf.accountId}/tokens/${encodeURIComponent(newId)}`).catch(() => {});
    return false;
  }
}

async function saveUpdateToken(deps: Deps, install: Install, token: string): Promise<void> {
  try {
    await withSpinner(deps.ui, `Saving the update token in ${install.worker}…`, "Update token saved", async () => {
      // The Worker only offers updates once both are set, so the token goes last.
      await putWorkerSecret(deps.cf, install.worker, UPDATE_ACCOUNT_SECRET, deps.cf.accountId);
      await putWorkerSecret(deps.cf, install.worker, UPDATE_TOKEN_SECRET, token);
    });
  } catch (err) {
    throw sanitizeError(err, [token, deps.token]);
  }
  install.webUpdates = true;
}

/**
 * Makes sure the install can update itself from the web app. Installs and upgrades call this, so nobody
 * has to turn it on: the CLI creates a Workers-Scripts-only token by itself, and only asks for one to be
 * pasted when its own token can't create tokens.
 */
export async function ensureWebUpdates(
  deps: Deps,
  install: Install,
  enable: (deps: Deps, install: Install) => Promise<WebUpdatesOutcome | void> = enableWebUpdates,
): Promise<WebUpdatesOutcome | "already" | void> {
  if (install.webUpdates) {
    await addAnalyticsToUpdateToken(deps, install);
    return "already";
  }
  return enable(deps, install);
}

/** `ensureWebUpdates` for install and upgrade: a failure is reported, but never undoes the deploy. */
export async function turnOnWebUpdates(
  deps: Deps,
  install: Install,
  enable?: (deps: Deps, install: Install) => Promise<WebUpdatesOutcome | void>,
): Promise<void> {
  if (deps.webUpdatesDeclined) return;
  try {
    const outcome = await ensureWebUpdates(deps, install, enable);
    if (outcome !== "enabled" && outcome !== "already" && !install.webUpdates) deps.webUpdatesDeclined = true;
  } catch (err) {
    if (err instanceof CancelledError) throw err;
    deps.webUpdatesDeclined = true;
    deps.ui.note(
      `${err instanceof Error ? err.message : String(err)}\n\nRun \`npx slopmail ${install.domain}\` again to retry.`,
      "Couldn't turn on updates from the web app",
    );
  }
}

/** Stores a Workers-Scripts-only token in the install so the web app can update it. */
export async function enableWebUpdates(deps: Deps, install: Install): Promise<WebUpdatesOutcome> {
  let minted: string | null;
  try {
    minted = await createUpdateToken(deps.cf, install.domain);
  } catch (err) {
    throw sanitizeError(err, [deps.token]);
  }
  if (minted) {
    await saveUpdateToken(deps, install, minted);
    deps.ui.note(
      `${install.domain} updates itself from the web app (Settings → Updates). It holds its own token that can only edit Workers scripts.`,
      "Updates from the web app are on",
    );
    return "enabled";
  }

  const url = updateTokenTemplateUrl(deps.cf.accountId);
  if (deps.ui.link) {
    deps.ui.note(`${EXPLAIN}\n\nThe token link is printed below on one line.`, "Updates from the web app");
    deps.ui.link(url);
  } else {
    deps.ui.note(`${EXPLAIN}\n\n${url}`, "Updates from the web app");
  }
  if (deps.ui.openUrl) {
    const open = await deps.ui.confirm("Open the token page in your browser now?", true);
    if (deps.ui.cancelled(open)) throw new CancelledError();
    if (open) await deps.ui.openUrl(url);
  }

  const entered = await deps.ui.password("Update token (Workers Scripts · Edit):");
  if (deps.ui.cancelled(entered)) throw new CancelledError();
  const token = entered.trim();
  if (!token) {
    deps.ui.note("No token entered — nothing was changed.", "Updates from the web app");
    return "cancelled";
  }
  if (token === deps.token) {
    deps.ui.note(
      "That is the token this CLI is using, which can also change DNS and mail routing. Create a separate token with only Workers Scripts · Edit — nothing was changed.",
      "Use a separate token",
    );
    return "cancelled";
  }

  try {
    const probe = await createClient(token, { accountId: deps.cf.accountId, fetchImpl: deps.fetchImpl });
    await probe.request("GET", `/accounts/${deps.cf.accountId}/workers/scripts`);
  } catch (err) {
    if (err instanceof CfError && (err.status === 401 || err.status === 403 || err.status === 400)) {
      deps.ui.note(
        "Cloudflare rejected that token for this account. It needs Account · Workers Scripts · Edit — nothing was changed.",
        "Token rejected",
      );
      return "cancelled";
    }
    throw sanitizeError(err, [token, deps.token]);
  }

  await saveUpdateToken(deps, install, token);
  deps.ui.note(
    `Open https://${install.hostname}/settings to check for and install updates.`,
    "Updates from the web app are on",
  );
  return "enabled";
}
