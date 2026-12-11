import { CfError, type CfClient } from "../cf/client.js";
import {
  deleteRule,
  enableRouting,
  getCatchAll,
  listRules,
  routingStatus,
  setCatchAllWorker,
  type RoutingRule,
} from "../cf/email.js";
import { detectWorkersPaid } from "../cf/plan.js";
import { ensureD1, ensureR2 } from "../cf/storage.js";
import { attachDomain, getInstall, listInstalls, type Install } from "../cf/workers.js";
import { createDns, deleteDns, findZone, listDns, type DnsRecord } from "../cf/zones.js";
import { normaliseDomain, resourceNames } from "../names.js";
import { ResendClient, type ResendDomain } from "../resend.js";
import { newSessionSecret, newVapidKeys } from "../secrets.js";
import type { Ui } from "../ui.js";
import { CLI_VERSION } from "../version.js";
import {
  applyMigrations,
  deployInstall,
  deployScheduler,
  installConfig,
  schedulerConfig,
  type WranglerCtx,
} from "../wrangler.js";
import { printEnrollLink } from "./enroll.js";
import { CancelledError, SPAM_CHECKING_NOTE, sanitizeError, withSpinner } from "./shared.js";
import { turnOnWebUpdates } from "./webUpdates.js";
import { turnOnDnsFixes } from "./dnsFixes.js";

export interface WranglerDeps {
  deployInstall: typeof deployInstall;
  applyMigrations: typeof applyMigrations;
  deployScheduler: typeof deployScheduler;
}

export interface Deps {
  cf: CfClient;
  ui: Ui;
  wrangler: WranglerDeps;
  resend?: (key: string) => ResendClient;
  payloadDir: string;
  now(): number;
  token: string;
  sleep?: (ms: number) => Promise<void>;
  /** For clients made with a token other than `token` (e.g. checking an update token). */
  fetchImpl?: typeof fetch;
  /** Set once this run has tried to turn on web updates without success, so it asks for a token only once. */
  webUpdatesDeclined?: boolean;
  /** Domains this run has already asked about one-click DNS fixes, so it asks once per domain. */
  dnsFixesAsked?: Set<string>;
}

export type InstallResult =
  | { status: "installed"; hostname: string; enrollUrl: string }
  | { status: "aborted"; reason: string }
  | { status: "already-installed"; install: Install };

interface WorkerDomainRecord {
  id: string;
  hostname: string;
  service: string;
  zone_id?: string;
}

type StepState = "pending" | "done" | "skipped";

interface InstallProgress {
  started: boolean;
  d1: StepState;
  r2: StepState;
  migrations: StepState;
  worker: StepState;
  customDomain: StepState;
  routing: StepState;
  resend: StepState;
  scheduler: StepState;
  enrollLink: StepState;
}

interface ProgressLabels {
  d1: string;
  r2: string;
  worker: string;
  hostname: string;
}

function formatProgressNote(progress: InstallProgress, labels: ProgressLabels): string {
  const entries: { label: string; state: StepState }[] = [
    { label: `D1 database (${labels.d1})`, state: progress.d1 },
    { label: `R2 bucket (${labels.r2})`, state: progress.r2 },
    { label: "D1 migrations", state: progress.migrations },
    { label: `Worker deploy (${labels.worker})`, state: progress.worker },
    { label: `Custom domain (${labels.hostname})`, state: progress.customDomain },
    { label: "Email Routing / catch-all", state: progress.routing },
    { label: "Resend", state: progress.resend },
    { label: "Scheduler", state: progress.scheduler },
    { label: "Enroll link", state: progress.enrollLink },
  ];

  const completed = entries.filter((e) => e.state === "done").map((e) => `- ${e.label}`);
  const skipped = entries.filter((e) => e.state === "skipped").map((e) => `- ${e.label}`);
  const pending = entries.filter((e) => e.state === "pending").map((e) => `- ${e.label}`);

  const sections: string[] = [
    completed.length > 0
      ? `Created / completed:\n${completed.join("\n")}`
      : "Created / completed:\n- (none)",
  ];
  if (skipped.length > 0) {
    sections.push(`Skipped:\n${skipped.join("\n")}`);
  }
  if (pending.length > 0) {
    sections.push(`Not completed:\n${pending.join("\n")}`);
  }
  sections.push("Re-run the install command to resume where it left off.");

  return sections.join("\n\n");
}

const CF_MX_RE = /^route[^.]*\.mx\.cloudflare\.net\.?$/i;
const SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PAID_INDEX_MAX_BYTES = "26214400";
const FREE_INDEX_MAX_BYTES = "262144";
const RESEND_VERIFY_POLLS = 6;
const RESEND_VERIFY_INTERVAL_MS = 5000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCloudflareMx(record: DnsRecord): boolean {
  return CF_MX_RE.test(record.content.trim());
}

function isConflictingSpf(record: DnsRecord): boolean {
  const content = record.content.replace(/"\s*"/g, "").replace(/"/g, "").trim().toLowerCase();
  return content.startsWith("v=spf1") && !content.includes("include:_spf.mx.cloudflare.net");
}

export function parseSpfSnapshot(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
    }
  } catch {
    // legacy plain-string snapshot
  }
  return [raw];
}

function mergeMxSnapshot(
  existingRaw: string | undefined,
  found: { content: string; priority: number }[],
): string {
  let prior: { content: string; priority: number }[] = [];
  try {
    const parsed: unknown = JSON.parse(existingRaw || "[]");
    if (Array.isArray(parsed)) {
      prior = parsed.filter(
        (r): r is { content: string; priority: number } =>
          Boolean(r) && typeof (r as { content?: unknown }).content === "string",
      );
    }
  } catch {
    prior = [];
  }
  const seen = new Set<string>();
  const out: { content: string; priority: number }[] = [];
  for (const r of [...prior, ...found]) {
    const key = `${r.content}|${r.priority}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ content: r.content, priority: r.priority });
  }
  return JSON.stringify(out);
}

function describeActions(actions: { type: string; value?: string[] }[]): string {
  return actions
    .map((a) => {
      const target = a.value && a.value.length > 0 ? a.value.join(", ") : "";
      if (a.type === "forward") return `forwards to ${target}`;
      if (a.type === "worker") return `delivered to worker ${target}`;
      return target ? `${a.type} ${target}` : a.type;
    })
    .join("; ");
}

function describeRule(rule: RoutingRule): string {
  const from = rule.matchers.map((m) => (m.value ? m.value : m.type)).join(", ");
  const to = rule.actions
    .map((a) => (a.value && a.value.length > 0 ? a.value.join(", ") : a.type))
    .join("; ");
  return `${from} \u2192 ${to}`;
}

function resolveDnsName(recName: string, domain: string): string {
  const cleaned = recName.trim().replace(/\.$/, "");
  if (!cleaned || cleaned === "@") {
    return domain;
  }
  const lower = cleaned.toLowerCase();
  const domainLower = domain.toLowerCase();
  if (lower === domainLower || lower.endsWith(`.${domainLower}`)) {
    return cleaned;
  }
  return `${cleaned}.${domain}`;
}

function normalizeDnsContent(value: string): string {
  const trimmed = value.trim();
  const joined =
    trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1).replace(/"\s+"/g, "")
      : trimmed;
  return joined.replace(/\.$/, "").toLowerCase();
}

function validateSubdomainLabel(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) {
    return "Enter a subdomain label (for example: webmail)";
  }
  if (trimmed.includes(".")) {
    return "Enter a single subdomain label without dots";
  }
  if (!SUBDOMAIN_LABEL_RE.test(trimmed)) {
    return "Use 1-63 lowercase letters, digits, or hyphens (cannot start or end with a hyphen)";
  }
  return undefined;
}

async function listWorkerDomainsByHostname(
  cf: CfClient,
  hostname: string,
): Promise<WorkerDomainRecord[]> {
  return cf.request<WorkerDomainRecord[]>(
    "GET",
    `/accounts/${cf.accountId}/workers/domains`,
    { query: { hostname } },
  );
}

export async function installDomain(deps: Deps, rawDomain: string): Promise<InstallResult> {
  const sensitive: string[] = [deps.token];
  const sleep = deps.sleep ?? defaultSleep;
  const progress: InstallProgress = {
    started: false,
    d1: "pending",
    r2: "pending",
    migrations: "pending",
    worker: "pending",
    customDomain: "pending",
    routing: "pending",
    resend: "pending",
    scheduler: "pending",
    enrollLink: "pending",
  };
  let progressLabels: ProgressLabels = {
    d1: "",
    r2: "",
    worker: "",
    hostname: "",
  };

  try {
    const domain = normaliseDomain(rawDomain);
    if (!domain) {
      deps.ui.note(`"${rawDomain}" is not a valid domain name.`, "Invalid domain");
      return { status: "aborted", reason: `Invalid domain: ${rawDomain}` };
    }

    const names = resourceNames(domain);

    // 1. Find the zone.
    const zone = await findZone(deps.cf, domain);
    if (!zone) {
      deps.ui.note(
        `Add ${domain} to your Cloudflare account first: https://dash.cloudflare.com/?to=/:account/add-site`,
        "Zone not found",
      );
      return { status: "aborted", reason: `Zone not found for ${domain}` };
    }

    // 2. Check 2FA (best effort).
    try {
      const user = await deps.cf.request<{ two_factor_authentication_enabled?: boolean }>(
        "GET",
        "/user",
      );
      if (user.two_factor_authentication_enabled === false) {
        deps.ui.note(
          "Two-factor authentication is not enabled on your Cloudflare account. Enabling 2FA is strongly recommended to protect your email.",
          "2FA not enabled",
        );
        const proceed = await deps.ui.confirm("Continue without 2FA enabled?", false);
        if (deps.ui.cancelled(proceed) || !proceed) {
          deps.ui.note("Nothing changed.");
          return { status: "aborted", reason: "Nothing changed (2FA not enabled)" };
        }
      }
    } catch (err) {
      if (err instanceof CfError) {
        deps.ui.note(
          "Could not check Cloudflare 2FA status (endpoint unavailable with this token). Make sure 2FA is enabled on your account.",
          "2FA check skipped",
        );
      } else {
        throw err;
      }
    }

    // 3. Check for an existing install.
    const existingWorker = await getInstall(deps.cf, domain);
    if (existingWorker && existingWorker.version.length > 0) {
      return { status: "already-installed", install: existingWorker };
    }

    // 4. Existing mail setup (gathered read-only, before any prompt or mutation).
    // 4.1 Third-party apex MX records
    const apexMx = await listDns(deps.cf, zone.id, { type: "MX", name: domain });
    const thirdPartyMx = apexMx.filter((r) => !isCloudflareMx(r));

    // 4.2 Conflicting apex SPF records
    const apexTxt = await listDns(deps.cf, zone.id, { type: "TXT", name: domain });
    const conflictingSpf = apexTxt.filter(isConflictingSpf);

    // 4.3 Specific routing rules
    const routing = await routingStatus(deps.cf, zone.id);
    let specificRules: RoutingRule[] = [];
    try {
      specificRules = await listRules(deps.cf, zone.id);
    } catch (err) {
      if (!(err instanceof CfError && (err.status === 404 || err.status === 400))) {
        throw err;
      }
    }

    // 4.4 Catch-all that delivers somewhere
    let catchAll: RoutingRule | null = null;
    try {
      catchAll = await getCatchAll(deps.cf, zone.id);
    } catch (err) {
      if (!(err instanceof CfError && err.status === 404)) {
        throw err;
      }
    }
    let forwardingCatchAll: RoutingRule | null = null;
    if (catchAll && catchAll.enabled && catchAll.actions.some((a) => a.type !== "drop")) {
      const isOurWorker = catchAll.actions.every(
        (a) => a.type === "worker" && Boolean(a.value?.includes(names.worker)),
      );
      if (!isOurWorker) {
        forwardingCatchAll = catchAll;
      }
    }

    let mxSnapshot = existingWorker?.vars.MX_SNAPSHOT || "[]";
    let spfSnapshot = JSON.stringify(parseSpfSnapshot(existingWorker?.vars.SPF_SNAPSHOT));
    let rulesToDelete: RoutingRule[] = [];

    const foundExisting =
      thirdPartyMx.length > 0 ||
      conflictingSpf.length > 0 ||
      specificRules.length > 0 ||
      forwardingCatchAll !== null;

    if (foundExisting) {
      const lines: string[] = [];
      if (thirdPartyMx.length > 0) {
        const hosts = thirdPartyMx.map((r) => `${r.content} (priority ${r.priority ?? 10})`);
        lines.push(`Mail for ${domain} is delivered by: ${hosts.join(", ")}`);
      }
      for (const rule of specificRules) {
        lines.push(`Forwarding rule: ${describeRule(rule)}`);
      }
      if (forwardingCatchAll) {
        lines.push(`Catch-all: ${describeActions(forwardingCatchAll.actions)}`);
      }
      for (const rec of conflictingSpf) {
        lines.push(`SPF record: ${rec.content}`);
      }
      deps.ui.note(
        `${lines.join("\n")}\n\nslopmail will replace all of this. These rules and records will be deleted. MX and SPF can be restored when you remove slopmail; forwarding rules cannot.`,
        `Existing mail setup on ${domain}`,
      );
      const choice = await deps.ui.select<"quit" | "replace">(
        `What would you like to do with the existing mail setup on ${domain}?`,
        [
          { value: "quit", label: "Quit \u2014 leave my mail setup as it is" },
          { value: "replace", label: "Replace with slopmail" },
        ],
      );
      if (deps.ui.cancelled(choice) || choice !== "replace") {
        deps.ui.note("Nothing changed.");
        return { status: "aborted", reason: "Nothing changed" };
      }
      rulesToDelete = specificRules;
      if (thirdPartyMx.length > 0) {
        mxSnapshot = mergeMxSnapshot(
          existingWorker?.vars.MX_SNAPSHOT,
          thirdPartyMx.map((r) => ({ content: r.content, priority: r.priority ?? 10 })),
        );
      }
      if (conflictingSpf.length > 0) {
        const merged = parseSpfSnapshot(existingWorker?.vars.SPF_SNAPSHOT);
        for (const rec of conflictingSpf) {
          if (!merged.includes(rec.content)) merged.push(rec.content);
        }
        spfSnapshot = JSON.stringify(merged);
      }
    }

    // 4.4 Hostname
    let hostname = existingWorker?.hostname || `mail.${domain}`;
    while (true) {
      const [dnsAtHost, workerDomains] = await Promise.all([
        listDns(deps.cf, zone.id, { name: hostname }),
        listWorkerDomainsByHostname(deps.cf, hostname),
      ]);
      const attached = workerDomains.find(
        (d) => d.hostname.toLowerCase() === hostname.toLowerCase(),
      );
      const ownedByUs = Boolean(attached && attached.service === names.worker);
      const takenByOtherWorker = Boolean(attached && attached.service !== names.worker);
      const takenByDns = !ownedByUs && dnsAtHost.length > 0;

      if (!takenByOtherWorker && !takenByDns) {
        break;
      }

      const conflictLines: string[] = [];
      if (takenByOtherWorker && attached) {
        conflictLines.push(`- Worker custom domain attached to ${attached.service}`);
      }
      for (const rec of dnsAtHost) {
        conflictLines.push(`- ${rec.type} ${rec.name} -> ${rec.content}`);
      }
      deps.ui.note(
        `${hostname} is already in use:\n${conflictLines.join("\n")}`,
        "Hostname unavailable",
      );
      const label = await deps.ui.text(
        `Choose another subdomain label for ${domain} (e.g. webmail):`,
        { validate: validateSubdomainLabel },
      );
      if (deps.ui.cancelled(label)) {
        deps.ui.note("Nothing changed.");
        return { status: "aborted", reason: "Nothing changed" };
      }
      hostname = `${label.trim().toLowerCase()}.${domain}`;
    }

    // 5. Detect the plan.
    const paid = await detectWorkersPaid(deps.cf);
    let indexMaxBytes: string;
    if (paid === true) {
      indexMaxBytes = PAID_INDEX_MAX_BYTES;
    } else if (paid === false) {
      indexMaxBytes = FREE_INDEX_MAX_BYTES;
    } else {
      const isPaid = await deps.ui.confirm("Are you on the Workers Paid plan?", false);
      if (deps.ui.cancelled(isPaid)) {
        deps.ui.note("Nothing changed.");
        return { status: "aborted", reason: "Nothing changed" };
      }
      indexMaxBytes = isPaid ? PAID_INDEX_MAX_BYTES : FREE_INDEX_MAX_BYTES;
    }

    // 6. Create storage.
    progressLabels = {
      d1: names.d1,
      r2: names.r2,
      worker: names.worker,
      hostname,
    };
    progress.started = true;

    const d1 = await withSpinner(
      deps.ui,
      "Provisioning D1 database and R2 bucket…",
      "Storage ready",
      async () => {
        const db = await ensureD1(deps.cf, names.d1);
        progress.d1 = "done";
        await ensureR2(deps.cf, names.r2);
        progress.r2 = "done";
        return db;
      },
    );

    // 7. Secrets (preserve existing secrets on partial-install resume).
    let vapidPublicKey: string;
    let deploySecrets: Record<string, string> | undefined;

    if (existingWorker) {
      vapidPublicKey = existingWorker.vars.VAPID_PUBLIC_KEY ?? "";
      deploySecrets = undefined;
    } else {
      const sessionSecret = newSessionSecret();
      const vapid = await newVapidKeys();
      sensitive.push(sessionSecret, vapid.privateJwk);
      vapidPublicKey = vapid.publicKey;
      deploySecrets = {
        SESSION_SECRET: sessionSecret,
        VAPID_PRIVATE_KEY: vapid.privateJwk,
      };
    }

    // 8. Migrate and deploy (omit SLOPMAIL_VERSION until routing/Resend finish so partial installs resume).
    const initialVars: Record<string, string> = {
      DOMAIN: domain,
      HOSTNAME: hostname,
      INDEX_MAX_BYTES: indexMaxBytes,
      VAPID_PUBLIC_KEY: vapidPublicKey,
      MX_SNAPSHOT: mxSnapshot,
      SPF_SNAPSHOT: spfSnapshot,
    };

    const vars: Record<string, string> = {
      ...initialVars,
      SLOPMAIL_VERSION: CLI_VERSION,
    };

    const initialCfg = installConfig({
      domain,
      hostname,
      d1Id: d1.id,
      r2Bucket: names.r2,
      vars: initialVars,
      payloadDir: deps.payloadDir,
    });
    const finalCfg = installConfig({
      domain,
      hostname,
      d1Id: d1.id,
      r2Bucket: names.r2,
      vars,
      payloadDir: deps.payloadDir,
    });
    const wranglerCtx: WranglerCtx = {
      token: deps.token,
      accountId: deps.cf.accountId,
    };

    await withSpinner(deps.ui, "Applying D1 migrations…", "Migrations applied", async () => {
      await deps.wrangler.applyMigrations(wranglerCtx, initialCfg);
      progress.migrations = "done";
    });

    await withSpinner(deps.ui, `Deploying ${names.worker}…`, `Deployed ${hostname}`, async () => {
      await deps.wrangler.deployInstall(wranglerCtx, initialCfg, deploySecrets);
      progress.worker = "done";
      await attachDomain(deps.cf, names.worker, hostname, zone.id);
      progress.customDomain = "done";
    });

    // 9. Enable routing.
    await withSpinner(
      deps.ui,
      "Configuring Email Routing…",
      "Email Routing configured",
      async () => {
        for (const rec of thirdPartyMx) {
          await deleteDns(deps.cf, zone.id, rec.id);
        }
        for (const rec of conflictingSpf) {
          await deleteDns(deps.cf, zone.id, rec.id);
        }
        if (!routing.enabled || thirdPartyMx.length > 0 || conflictingSpf.length > 0) {
          await enableRouting(deps.cf, zone.id, domain);
        }
        for (const rule of rulesToDelete) {
          await deleteRule(deps.cf, zone.id, rule.id);
        }
        await setCatchAllWorker(deps.cf, zone.id, names.worker);
        progress.routing = "done";
      },
    );

    // 10. Resend (skippable).
    let hasResendKey = existingWorker?.hasResendKey ?? false;
    let finalizedVersion = false;
    const setupResend = await deps.ui.confirm("Set up sending with Resend?", true);
    if (deps.ui.cancelled(setupResend)) {
      throw new CancelledError();
    }
    if (setupResend) {
      const resendSetupKey = await deps.ui.password(
        "Resend API key (full access, used only for setup):",
      );
      if (deps.ui.cancelled(resendSetupKey)) {
        throw new CancelledError();
      }
      if (resendSetupKey.trim().length > 0) {
        const cleanSetupKey = resendSetupKey.trim();
        sensitive.push(cleanSetupKey);

        const resend = deps.resend ? deps.resend(cleanSetupKey) : new ResendClient(cleanSetupKey);
        const existingDomains = await resend.listDomains();
        const found = existingDomains.find(
          (d) => d.name.toLowerCase() === domain.toLowerCase(),
        );

        let resendDomain: ResendDomain;
        if (found) {
          resendDomain = await resend.getDomain(found.id);
        } else {
          resendDomain = await resend.createDomain(domain);
        }

        for (const rec of resendDomain.records) {
          const fullName = resolveDnsName(rec.name, domain);
          const existingDns = await listDns(deps.cf, zone.id, {
            type: rec.type,
            name: fullName,
          });
          const alreadyExists = existingDns.some(
            (d) =>
              d.type.toUpperCase() === rec.type.toUpperCase() &&
              d.name.toLowerCase() === fullName.toLowerCase() &&
              normalizeDnsContent(d.content) === normalizeDnsContent(rec.value),
          );
          if (!alreadyExists) {
            await createDns(deps.cf, zone.id, {
              type: rec.type,
              name: fullName,
              content: rec.value,
              ...(rec.priority !== undefined ? { priority: rec.priority } : {}),
              proxied: false,
              comment: "slopmail",
            });
          }
        }

        await resend.verifyDomain(resendDomain.id);

        let verifyStatus = resendDomain.status;
        for (let attempt = 0; attempt < RESEND_VERIFY_POLLS; attempt += 1) {
          const checked = await resend.getDomain(resendDomain.id);
          verifyStatus = checked.status;
          if (verifyStatus === "verified") {
            break;
          }
          if (attempt < RESEND_VERIFY_POLLS - 1) {
            await sleep(RESEND_VERIFY_INTERVAL_MS);
          }
        }

        if (verifyStatus === "verified") {
          deps.ui.note(`Resend domain ${domain} is verified.`, "Resend verification");
        } else {
          deps.ui.note(
            `Resend domain ${domain} status: ${verifyStatus}. Verification can take a few minutes.`,
            "Resend verification",
          );
        }

        const sendingKey = await resend.createSendingKey(
          `slopmail-${domain}`.slice(0, 50),
          resendDomain.id,
        );
        sensitive.push(sendingKey);

        await deps.wrangler.deployInstall(wranglerCtx, finalCfg, {
          RESEND_API_KEY: sendingKey,
        });
        hasResendKey = true;
        finalizedVersion = true;
        progress.resend = "done";

        deps.ui.note(
          "Resend's free plan includes up to 3 domains and 100 emails a day.",
          "Resend free plan",
        );
      } else {
        progress.resend = "skipped";
      }
    } else {
      progress.resend = "skipped";
    }

    if (!finalizedVersion) {
      await withSpinner(
        deps.ui,
        `Finalizing ${names.worker}…`,
        `Finalized ${names.worker}`,
        () => deps.wrangler.deployInstall(wranglerCtx, finalCfg),
      );
    }

    // 11. Scheduler.
    await withSpinner(deps.ui, "Deploying scheduler…", "Scheduler deployed", async () => {
      const allInstalls = await listInstalls(deps.cf);
      await deps.wrangler.deployScheduler(
        wranglerCtx,
        schedulerConfig(allInstalls, deps.payloadDir),
      );
      progress.scheduler = "done";
    });

    // 12. Passkey link.
    const currentInstall: Install = {
      domain,
      worker: names.worker,
      version: CLI_VERSION,
      hostname,
      d1Id: d1.id,
      r2Bucket: names.r2,
      hasResendKey,
      hasAi: true,
      vars,
    };
    await turnOnWebUpdates(deps, currentInstall);
    await turnOnDnsFixes(deps, currentInstall);
    const enrollUrl = await printEnrollLink(deps, currentInstall);
    progress.enrollLink = "done";
    deps.ui.note(SPAM_CHECKING_NOTE);
    deps.ui.note(
      [
        "1. Open the link above on your phone",
        "2. Add it to your Home Screen",
        "3. Turn on notifications in Settings",
      ].join("\n"),
      "Next steps",
    );

    return { status: "installed", hostname, enrollUrl };
  } catch (err) {
    if (progress.started) {
      deps.ui.note(formatProgressNote(progress, progressLabels), "Install stopped");
    }
    throw sanitizeError(err, sensitive);
  }
}
