import { listInstalls, type Install } from "../cf/workers.js";
import { normaliseDomain } from "../names.js";
import { CLI_VERSION, compareVersions } from "../version.js";
import { printEnrollLink } from "./enroll.js";
import { exportInstall } from "./export.js";
import { installDomain, type Deps as InstallDeps } from "./install.js";
import { removeInstall } from "./remove.js";
import { CancelledError } from "./shared.js";
import { upgradeAll, upgradeInstall, type UpgradeOutcome } from "./upgrade.js";
import { enableWebUpdates, turnOnWebUpdates, type WebUpdatesOutcome } from "./webUpdates.js";

export { CancelledError };

export interface MenuDeps extends InstallDeps {
  installDomain?: typeof installDomain;
  printEnrollLink?: typeof printEnrollLink;
  upgradeInstall?: (
    deps: MenuDeps,
    install: Install,
    opts?: { redeployScheduler?: boolean },
  ) => Promise<UpgradeOutcome | void>;
  upgradeAll?: (deps: MenuDeps, installs?: Install[]) => Promise<Record<string, string> | void>;
  exportInstall?: (
    deps: MenuDeps,
    install: Install,
    dir?: string,
  ) => Promise<{ messages: number; bytes: number } | void>;
  removeInstall?: (
    deps: MenuDeps,
    install: Install,
  ) => Promise<"removed" | "cancelled" | void>;
  enableWebUpdates?: (deps: MenuDeps, install: Install) => Promise<WebUpdatesOutcome | void>;
}

export type Deps = MenuDeps;

export type InstallStatus =
  | "update available"
  | "newer than this CLI"
  | "up to date"
  | "unknown";

export function installStatus(version: string): InstallStatus {
  try {
    const cmp = compareVersions(version, CLI_VERSION);
    if (cmp < 0) return "update available";
    if (cmp > 0) return "newer than this CLI";
    return "up to date";
  } catch {
    return "unknown";
  }
}

export function isOutdated(install: Install): boolean {
  return installStatus(install.version) === "update available";
}

function formatInstallsTable(installs: Install[]): string {
  if (installs.length === 0) {
    return "No Slopmail domains installed yet.";
  }

  const rows = installs.map((i) => ({
    domain: i.domain,
    version: i.version,
    status: installStatus(i.version),
  }));

  const domainWidth = Math.max("Domain".length, ...rows.map((r) => r.domain.length));
  const versionWidth = Math.max("Version".length, ...rows.map((r) => r.version.length));

  const header = `${"Domain".padEnd(domainWidth)}  ${"Version".padEnd(versionWidth)}  Status`;
  const divider = `${"-".repeat(domainWidth)}  ${"-".repeat(versionWidth)}  ------`;
  const body = rows.map(
    (r) => `${r.domain.padEnd(domainWidth)}  ${r.version.padEnd(versionWidth)}  ${r.status}`,
  );

  return [header, divider, ...body].join("\n");
}

async function pickInstall(
  deps: MenuDeps,
  installs: Install[],
  prompt: string,
): Promise<Install> {
  const chosen = await deps.ui.select<Install>(
    prompt,
    installs.map((i) => ({
      value: i,
      label: i.domain,
      hint: `${i.version} (${installStatus(i.version)})`,
    })),
  );
  if (deps.ui.cancelled(chosen)) {
    throw new CancelledError();
  }
  return chosen;
}

type MainMenuAction =
  | "add"
  | "upgrade-all"
  | "upgrade-one"
  | "export"
  | "remove"
  | "enroll"
  | "web-updates"
  | "quit";

const TURN_ON_LABEL = "Turn on updates from the web app";

export async function mainMenu(deps: MenuDeps): Promise<void> {
  while (true) {
    const installs = await listInstalls(deps.cf);
    deps.ui.note(formatInstallsTable(installs), "Slopmail installs");

    const outdated = installs.filter(isOutdated);
    const options: { value: MainMenuAction; label: string; hint?: string }[] = [
      { value: "add", label: "Add a new domain" },
    ];

    if (outdated.length > 0) {
      options.push({
        value: "upgrade-all",
        label: "Upgrade all",
        hint: `${outdated.length} out of date`,
      });
    }

    if (installs.length > 0) {
      options.push(
        { value: "upgrade-one", label: "Upgrade one…" },
        { value: "export", label: "Export a domain…" },
        { value: "remove", label: "Remove a domain…" },
        { value: "enroll", label: "Print a passkey setup link…" },
      );
    }
    // Only offered for installs where turning it on failed earlier: there is no way to turn it off.
    const withoutWebUpdates = installs.filter((i) => !i.webUpdates);
    if (withoutWebUpdates.length > 0) {
      options.push({ value: "web-updates", label: `${TURN_ON_LABEL}…` });
    }

    options.push({ value: "quit", label: "Quit" });

    const action = await deps.ui.select<MainMenuAction>("What would you like to do?", options);
    if (deps.ui.cancelled(action)) {
      throw new CancelledError();
    }

    switch (action) {
      case "quit":
        return;

      case "add": {
        const raw = await deps.ui.text("Domain name:", {
          validate: (v) =>
            normaliseDomain(v) ? undefined : "Enter a valid domain name (e.g. example.com)",
        });
        if (deps.ui.cancelled(raw)) {
          throw new CancelledError();
        }
        const domain = normaliseDomain(raw);
        if (!domain) {
          deps.ui.note(`"${raw}" is not a valid domain name.`, "Invalid domain");
          break;
        }
        const runInstall = deps.installDomain ?? installDomain;
        await runInstall(deps, domain);
        break;
      }

      case "upgrade-all": {
        const runUpgradeAll = deps.upgradeAll ?? upgradeAll;
        await runUpgradeAll(deps, outdated);
        break;
      }

      case "upgrade-one": {
        const target = await pickInstall(deps, installs, "Select a domain to upgrade:");
        const runUpgrade = deps.upgradeInstall ?? upgradeInstall;
        await runUpgrade(deps, target);
        break;
      }

      case "export": {
        const target = await pickInstall(deps, installs, "Select a domain to export:");
        const runExport = deps.exportInstall ?? exportInstall;
        await runExport(deps, target);
        break;
      }

      case "remove": {
        const target = await pickInstall(deps, installs, "Select a domain to remove:");
        const runRemove = deps.removeInstall ?? removeInstall;
        await runRemove(deps, target);
        break;
      }

      case "enroll": {
        const target = await pickInstall(deps, installs, "Select a domain:");
        const runEnroll = deps.printEnrollLink ?? printEnrollLink;
        await runEnroll(deps, target);
        break;
      }

      case "web-updates": {
        const target = await pickInstall(deps, withoutWebUpdates, "Select a domain:");
        await (deps.enableWebUpdates ?? enableWebUpdates)(deps, target);
        break;
      }
    }
  }
}

type DomainMenuAction = "upgrade" | "enroll" | "web-updates" | "export" | "remove" | "quit";

/** The menu for one domain. It comes back after each action until the user quits or removes the domain. */
export async function domainMenu(deps: MenuDeps, install: Install): Promise<void> {
  // Every install should be able to update itself; an older one gets its update token here.
  if (!install.webUpdates) await turnOnWebUpdates(deps, install, deps.enableWebUpdates);

  while (true) {
    const status = installStatus(install.version);
    deps.ui.note(`${install.domain}  v${install.version}  (${status})`, install.domain);

    const options: { value: DomainMenuAction; label: string; hint?: string }[] = [];
    if (status === "update available") {
      options.push({
        value: "upgrade",
        label: "Upgrade",
        hint: `${install.version} → ${CLI_VERSION}`,
      });
    }
    options.push({ value: "enroll", label: "Print a passkey setup link" });
    // Only offered when turning it on failed earlier: there is no way to turn it off.
    if (!install.webUpdates) options.push({ value: "web-updates", label: TURN_ON_LABEL });
    options.push(
      { value: "export", label: "Export" },
      { value: "remove", label: "Remove" },
      { value: "quit", label: "Quit" },
    );

    const action = await deps.ui.select<DomainMenuAction>(`Manage ${install.domain}:`, options);
    if (deps.ui.cancelled(action)) {
      throw new CancelledError();
    }

    switch (action) {
      case "upgrade": {
        const runUpgrade = deps.upgradeInstall ?? upgradeInstall;
        const outcome = await runUpgrade(deps, install);
        if (outcome === "upgraded") install = { ...install, version: CLI_VERSION };
        break;
      }
      case "enroll": {
        const runEnroll = deps.printEnrollLink ?? printEnrollLink;
        await runEnroll(deps, install);
        break;
      }
      case "web-updates":
        await (deps.enableWebUpdates ?? enableWebUpdates)(deps, install);
        break;
      case "export": {
        const runExport = deps.exportInstall ?? exportInstall;
        await runExport(deps, install);
        break;
      }
      case "remove": {
        const runRemove = deps.removeInstall ?? removeInstall;
        if ((await runRemove(deps, install)) !== "cancelled") return;
        break;
      }
      case "quit":
        return;
    }
  }
}
