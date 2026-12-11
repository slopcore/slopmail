import { listInstalls, type Install } from "../cf/workers.js";
import { CLI_VERSION, compareVersions } from "../version.js";
import { installConfig, schedulerConfig, type WranglerCtx } from "../wrangler.js";
import type { Deps } from "./install.js";
import { SPAM_CHECKING_NOTE, sanitizeError, withSpinner } from "./shared.js";
import { turnOnWebUpdates } from "./webUpdates.js";
import { turnOnDnsFixes } from "./dnsFixes.js";

export type UpgradeOutcome = "upgraded" | "current" | "refused-downgrade";

export async function upgradeInstall(
  deps: Deps,
  install: Install,
  opts?: { redeployScheduler?: boolean },
): Promise<UpgradeOutcome> {
  const cmp = compareVersions(install.version, CLI_VERSION);
  if (cmp === 0) {
    await turnOnWebUpdates(deps, install);
    await turnOnDnsFixes(deps, install);
    return "current";
  }
  if (cmp > 0) {
    deps.ui.note(
      `${install.domain} runs ${install.version}; this CLI is ${CLI_VERSION} — run \`npx slopmail@latest\``,
      "Newer version installed",
    );
    return "refused-downgrade";
  }

  const vars: Record<string, string> = {
    ...install.vars,
    SLOPMAIL_VERSION: CLI_VERSION,
  };

  const cfg = installConfig({
    domain: install.domain,
    hostname: install.hostname,
    d1Id: install.d1Id,
    r2Bucket: install.r2Bucket,
    vars,
    payloadDir: deps.payloadDir,
  });

  const wranglerCtx: WranglerCtx = {
    token: deps.token,
    accountId: deps.cf.accountId,
  };

  try {
    await withSpinner(
      deps.ui,
      `Applying D1 migrations for ${install.domain}…`,
      `Migrations applied for ${install.domain}`,
      () => deps.wrangler.applyMigrations(wranglerCtx, cfg),
    );
  } catch (err) {
    deps.ui.note(
      `Migrations failed for ${install.domain}. Deploy was not attempted; ${install.version} is still running.`,
      "Upgrade failed",
    );
    throw sanitizeError(err, [deps.token]);
  }

  try {
    await withSpinner(
      deps.ui,
      `Deploying ${install.worker}…`,
      `Deployed ${install.domain} (${CLI_VERSION})`,
      () => deps.wrangler.deployInstall(wranglerCtx, cfg),
    );
  } catch (err) {
    deps.ui.note(
      `Deploy failed for ${install.domain} after migrations ran. The old Worker (${install.version}) is still serving on a schema it's compatible with — re-running will retry.`,
      "Upgrade failed",
    );
    throw sanitizeError(err, [deps.token]);
  }

  // Only the upgrade that adds the AI binding turns spam checking on; later upgrades must not claim it is on
  // (it may have been switched off in Settings).
  if (!install.hasAi) deps.ui.note(SPAM_CHECKING_NOTE);

  await turnOnWebUpdates(deps, install);
  await turnOnDnsFixes(deps, install);

  const redeployScheduler = opts?.redeployScheduler ?? true;
  if (redeployScheduler) {
    try {
      await withSpinner(
        deps.ui,
        "Redeploying scheduler…",
        "Scheduler redeployed",
        async () => {
          const allInstalls = await listInstalls(deps.cf);
          await deps.wrangler.deployScheduler(
            wranglerCtx,
            schedulerConfig(allInstalls, deps.payloadDir),
          );
        },
      );
    } catch (err) {
      throw sanitizeError(err, [deps.token]);
    }
  }

  return "upgraded";
}

export async function upgradeAll(
  deps: Deps,
  installs?: Install[],
): Promise<Record<string, string>> {
  const targets = installs ?? (await listInstalls(deps.cf));
  const results: Record<string, string> = {};
  let upgradedCount = 0;

  for (const install of targets) {
    const outcome = await upgradeInstall(deps, install, { redeployScheduler: false });
    results[install.domain] = outcome;
    if (outcome === "upgraded") {
      upgradedCount += 1;
    }
  }

  if (upgradedCount > 0) {
    const wranglerCtx: WranglerCtx = {
      token: deps.token,
      accountId: deps.cf.accountId,
    };
    try {
      await withSpinner(
        deps.ui,
        "Redeploying scheduler…",
        "Scheduler redeployed",
        async () => {
          const allInstalls = installs ? await listInstalls(deps.cf) : targets;
          await deps.wrangler.deployScheduler(
            wranglerCtx,
            schedulerConfig(allInstalls, deps.payloadDir),
          );
        },
      );
    } catch (err) {
      throw sanitizeError(err, [deps.token]);
    }
  }

  return results;
}
