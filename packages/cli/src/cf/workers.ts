import { resourceNames } from "../names.js";
import { CfError, type CfClient } from "./client.js";

export interface Install {
  domain: string;
  worker: string;
  version: string;
  hostname: string;
  d1Id: string;
  r2Bucket: string;
  hasResendKey: boolean;
  hasAi: boolean;
  /** The Worker holds a Cloudflare token so the web app can install updates (see flows/webUpdates.ts). */
  webUpdates?: boolean;
  /** The Worker holds a token that can only edit this zone's DNS, for Settings › Domain's Fix buttons (flows/dnsFixes.ts). */
  dnsFixes?: boolean;
  vars: Record<string, string>;
}

interface WorkerScriptSummary {
  id: string;
}

interface WorkerBinding {
  type: string;
  name: string;
  text?: string;
  database_id?: string;
  id?: string;
  bucket_name?: string;
}

interface WorkerSettingsResponse {
  bindings?: WorkerBinding[];
}

interface WorkerDomainRecord {
  id: string;
  hostname: string;
  service: string;
  zone_id?: string;
}

/** Worker secrets read by packages/worker/src/update/ota.ts. */
export const UPDATE_TOKEN_SECRET = "CF_UPDATE_TOKEN";
export const UPDATE_ACCOUNT_SECRET = "CF_ACCOUNT_ID";
/** Worker secrets read by packages/worker/src/domain/fix.ts. */
export const DNS_TOKEN_SECRET = "CF_DNS_TOKEN";
export const DNS_ZONE_SECRET = "CF_ZONE_ID";

const INSTALL_SCRIPT_RE = /^slopmail-(?!scheduler$)/;

function parseInstallFromSettings(
  worker: string,
  settings: WorkerSettingsResponse,
  fallbackDomain = "",
): Install {
  const vars: Record<string, string> = {};
  let d1Id = "";
  let r2Bucket = "";
  let hasResendKey = false;
  let hasAi = false;
  let webUpdates = false;
  let dnsFixes = false;

  for (const binding of settings.bindings ?? []) {
    switch (binding.type) {
      case "plain_text":
        vars[binding.name] = binding.text ?? "";
        break;
      case "d1":
        if (!d1Id || binding.name === "DB") {
          d1Id = binding.database_id ?? binding.id ?? "";
        }
        break;
      case "r2_bucket":
        if (!r2Bucket || binding.name === "MAIL") {
          r2Bucket = binding.bucket_name ?? "";
        }
        break;
      case "secret_text":
        if (binding.name === "RESEND_API_KEY") {
          hasResendKey = true;
        }
        if (binding.name === UPDATE_TOKEN_SECRET) {
          webUpdates = true;
        }
        if (binding.name === DNS_TOKEN_SECRET) {
          dnsFixes = true;
        }
        break;
      case "ai":
        hasAi = true;
        break;
      default:
        break;
    }
  }

  return {
    domain: vars.DOMAIN || fallbackDomain,
    worker,
    version: vars.SLOPMAIL_VERSION ?? "",
    hostname: vars.HOSTNAME ?? "",
    d1Id,
    r2Bucket,
    hasResendKey,
    hasAi,
    webUpdates,
    dnsFixes,
    vars,
  };
}

export async function listInstalls(cf: CfClient): Promise<Install[]> {
  const scripts = await cf.request<WorkerScriptSummary[]>(
    "GET",
    `/accounts/${cf.accountId}/workers/scripts`,
  );

  const matching = scripts.filter((s) => INSTALL_SCRIPT_RE.test(s.id));
  const installs: Install[] = [];

  for (const script of matching) {
    const settings = await cf.request<WorkerSettingsResponse>(
      "GET",
      `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(script.id)}/settings`,
    );
    const install = parseInstallFromSettings(script.id, settings);
    if (install.version.length > 0) {
      installs.push(install);
    }
  }

  return installs;
}

export async function getInstall(cf: CfClient, domain: string): Promise<Install | null> {
  const { worker } = resourceNames(domain);
  try {
    const settings = await cf.request<WorkerSettingsResponse>(
      "GET",
      `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(worker)}/settings`,
    );
    return parseInstallFromSettings(worker, settings, domain);
  } catch (err) {
    if (err instanceof CfError && err.status === 404) {
      return null;
    }
    throw err;
  }
}

export async function attachDomain(
  cf: CfClient,
  worker: string,
  hostname: string,
  zoneId: string,
): Promise<void> {
  const path = `/accounts/${cf.accountId}/workers/domains`;
  const existingDomains = await cf.request<WorkerDomainRecord[]>("GET", path, {
    query: { hostname },
  });
  const lowerHost = hostname.toLowerCase();
  const existing = existingDomains.find((d) => d.hostname.toLowerCase() === lowerHost);

  if (existing) {
    if (existing.service === worker) {
      return;
    }
    throw new CfError(
      `Domain ${hostname} is already attached to worker ${existing.service}`,
      409,
      [],
      path,
    );
  }

  await cf.request<unknown>("PUT", path, {
    body: {
      hostname,
      service: worker,
      zone_id: zoneId,
    },
  });
}

export async function listDomainsFor(
  cf: CfClient,
  worker: string,
): Promise<{ id: string; hostname: string }[]> {
  const domains = await cf.request<WorkerDomainRecord[]>(
    "GET",
    `/accounts/${cf.accountId}/workers/domains`,
    { query: { service: worker } },
  );
  return domains
    .filter((d) => d.service === worker)
    .map((d) => ({ id: d.id, hostname: d.hostname }));
}

export async function detachDomain(cf: CfClient, id: string): Promise<void> {
  await cf.request<unknown>(
    "DELETE",
    `/accounts/${cf.accountId}/workers/domains/${encodeURIComponent(id)}`,
  );
}

export async function deleteWorker(cf: CfClient, name: string): Promise<void> {
  await cf.request<unknown>(
    "DELETE",
    `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(name)}`,
    { query: { force: "true" } },
  );
}

/** Sets one secret on a deployed Worker (creates a new deployment with the same code). */
export async function putWorkerSecret(cf: CfClient, worker: string, name: string, text: string): Promise<void> {
  await cf.request<unknown>(
    "PUT",
    `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(worker)}/secrets`,
    { body: { name, text, type: "secret_text" } },
  );
}
