import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CfError, createClient, listAccounts } from "./cf/client.js";
import { checkToken, R2_ENABLE_URL, tokenTemplateUrl } from "./cf/preflight.js";
import { getInstall } from "./cf/workers.js";
import { findZone } from "./cf/zones.js";
import { printEnrollLink } from "./flows/enroll.js";
import { exportInstall } from "./flows/export.js";
import { installDomain } from "./flows/install.js";
import { CancelledError, domainMenu, mainMenu, type MenuDeps } from "./flows/menu.js";
import { removeInstall } from "./flows/remove.js";
import { upgradeAll, upgradeInstall } from "./flows/upgrade.js";
import { normaliseDomain } from "./names.js";
import { createUi, type Ui } from "./ui.js";
import { CLI_VERSION } from "./version.js";
import {
  applyMigrations,
  cleanupWranglerTempDirs,
  deployInstall,
  deployScheduler,
} from "./wrangler.js";

const HELP_TEXT = `slopmail v${CLI_VERSION}

Usage:
  slopmail [domain] [options]

Options:
  -v, --version  Show CLI version
  -h, --help     Show help

Environment:
  CLOUDFLARE_API_TOKEN  Cloudflare API token (if unset, you will be prompted)
`;

const TOKEN_PERMISSIONS_SUMMARY = [
  "Required permissions:",
  "- Account · Workers Scripts · Edit",
  "- Account · D1 · Edit",
  "- Account · Workers R2 Storage · Edit",
  "- Account · Workers Routes · Edit",
  "- Zone · Zone · Read",
  "- Zone · DNS · Edit",
  "- Zone · Zone Settings · Edit",
  "- Zone · Email Routing Rules · Edit",
  "",
  "Optional permissions:",
  "- Account · Billing · Read (detect Workers plan)",
  "- Account · Account API Tokens · Edit (installs update themselves without asking for a second token)",
  "- User · User Details · Read (check 2FA status)",
].join("\n");

export interface MainIo {
  env: NodeJS.ProcessEnv;
  ui?: Ui;
  fetch?: typeof fetch;
  deps?: Partial<MenuDeps>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function defaultPayloadDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const adjacent = path.join(here, "payload");
  if (existsSync(adjacent)) {
    return adjacent;
  }
  return path.resolve(here, "../dist/payload");
}

function scrubSecret(text: string, token: string | undefined): string {
  let out = text;
  if (token && token.length > 0) {
    out = out.split(token).join("[REDACTED]");
  }
  out = out.replace(/Authorization\s*:\s*[^\r\n,;]+/gi, "[REDACTED]");
  out = out.replace(/Bearer\s+\S+/gi, "[REDACTED]");
  return out;
}

/**
 * Shows token instructions in a note and the link itself on its own unwrapped line (clickable where the
 * terminal supports it), then offers to open it in the browser. Falls back to putting the URL in the note
 * when the UI can't print raw links.
 */
async function showTokenLink(ui: Ui, title: string, body: string): Promise<void> {
  const url = tokenTemplateUrl();
  if (!ui.link) {
    ui.note(`${body}\n\n${url}`, title);
    return;
  }
  ui.note(`${body}\n\nThe token link is printed below on one line — click it, or copy the whole line.`, title);
  ui.link(url);
  if (ui.openUrl) {
    const open = await ui.confirm("Open the token page in your browser now?", true);
    if (ui.cancelled(open)) throw new CancelledError();
    if (open && !(await ui.openUrl(url))) {
      ui.note("Couldn't open a browser here — use the link above.", "Open manually");
    }
  }
}

export async function main(
  argv: string[],
  io: MainIo = { env: process.env },
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  if (argv.includes("--version") || argv.includes("-v")) {
    stdout(CLI_VERSION);
    return 0;
  }

  if (argv.includes("--help") || argv.includes("-h")) {
    stdout(HELP_TEXT);
    return 0;
  }

  const unknownFlag = argv.find((a) => a.startsWith("-"));
  if (unknownFlag) {
    stderr(`Unknown option: ${unknownFlag}`);
    stderr("Run 'slopmail --help' for usage.");
    return 1;
  }

  if (argv.length > 1) {
    stderr("Expected at most one domain argument.");
    stderr("Run 'slopmail --help' for usage.");
    return 1;
  }

  const rawDomainArg = argv[0];
  let domain: string | null = null;
  if (rawDomainArg !== undefined) {
    domain = normaliseDomain(rawDomainArg);
    if (!domain) {
      stderr(`Invalid domain: ${rawDomainArg}`);
      return 1;
    }
  }

  const ui = io.ui ?? createUi({ env: io.env });
  ui.banner?.();
  const fetchImpl = io.fetch ?? globalThis.fetch;
  let token = io.env.CLOUDFLARE_API_TOKEN?.trim() || "";
  let tokenBootstrapped = false;

  try {
    if (!token) {
      await showTokenLink(ui, "Create a Cloudflare API token", TOKEN_PERMISSIONS_SUMMARY);
      const entered = await ui.password("Cloudflare API token:");
      if (ui.cancelled(entered)) {
        throw new CancelledError();
      }
      token = entered.trim();
      if (!token) {
        ui.note("No Cloudflare API token provided.", "Missing token");
        return 1;
      }
    }

    const accounts = await listAccounts(token, fetchImpl);
    tokenBootstrapped = true;
    if (accounts.length === 0) {
      ui.note("No Cloudflare accounts were found for this API token.", "No accounts");
      return 1;
    }

    let accountId: string;
    if (accounts.length === 1) {
      accountId = accounts[0].id;
    } else {
      const selected = await ui.select<string>(
        "Select a Cloudflare account:",
        accounts.map((a) => ({ value: a.id, label: a.name, hint: a.id })),
      );
      if (ui.cancelled(selected)) {
        throw new CancelledError();
      }
      accountId = selected;
    }

    const cf = await createClient(token, { accountId, fetchImpl });

    // Resolve a zone ID for zone-scoped permission probes before any mutating call.
    let zoneId: string | undefined;
    try {
      if (domain) {
        const zone = await findZone(cf, domain);
        zoneId = zone?.id;
      } else {
        const zones = await cf.request<{ id: string }[]>("GET", "/zones", {
          query: { per_page: 1 },
        });
        zoneId = zones[0]?.id;
      }
    } catch (err) {
      if (!(err instanceof CfError && err.status === 403)) {
        throw err;
      }
    }

    const checks = await checkToken(cf, zoneId);
    const notEnabled = checks.filter((c) => !c.ok && !c.optional && c.notEnabled);
    if (notEnabled.length > 0) {
      ui.note(
        `${notEnabled.map((c) => c.why).join("\n\n")}\n\nYour API token is fine — nothing was changed.`,
        "Cloudflare setup needed",
      );
      if (notEnabled.some((c) => c.name.includes("R2"))) {
        if (ui.link) ui.link(R2_ENABLE_URL);
        if (ui.openUrl) {
          const open = await ui.confirm("Open the R2 page in your browser now?", true);
          if (!ui.cancelled(open) && open) await ui.openUrl(R2_ENABLE_URL);
        }
      }
      return 1;
    }
    const missing = checks.filter((c) => !c.ok && !c.optional && !c.notEnabled);
    if (missing.length > 0) {
      const missingLines = missing.map((m) => `- ${m.name} — ${m.why}`).join("\n");
      await showTokenLink(
        ui,
        "Missing permissions",
        `Your Cloudflare API token is missing required permissions:\n\n${missingLines}\n\nCreate a new token with the required permissions using the link below.`,
      );
      return 1;
    }

    const deps: MenuDeps = {
      cf,
      ui,
      wrangler: {
        deployInstall,
        applyMigrations,
        deployScheduler,
      },
      payloadDir: defaultPayloadDir(),
      now: () => Date.now(),
      token,
      fetchImpl,
      installDomain,
      printEnrollLink,
      upgradeInstall,
      upgradeAll,
      exportInstall,
      removeInstall,
      ...io.deps,
    };

    if (domain) {
      const existing = await getInstall(cf, domain);
      if (existing && existing.version.length > 0) {
        await domainMenu(deps, existing);
      } else {
        const runInstall = deps.installDomain ?? installDomain;
        await runInstall(deps, domain);
      }
    } else {
      await mainMenu(deps);
    }

    return 0;
  } catch (err) {
    if (err instanceof CancelledError) {
      ui.note("Cancelled — nothing else was changed");
      return 130;
    }
    if (
      err instanceof CfError &&
      (err.status === 401 ||
        (!tokenBootstrapped && err.status === 403) ||
        (err.status === 400 &&
          (err.codes.includes(6003) ||
            err.codes.includes(6111) ||
            err.codes.includes(9109))))
    ) {
      ui.note(
        "Your Cloudflare API token was rejected. Check that it is valid and has not expired.",
        "Authentication failed",
      );
      return 1;
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    ui.note(scrubSecret(rawMsg, token), "Error");
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entry);
  }
}

if (isMainModule()) {
  process.on("SIGINT", () => {
    cleanupWranglerTempDirs();
    console.error("\nCancelled — nothing else was changed");
    process.exit(130);
  });

  main(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) {
        process.exit(code);
      }
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
