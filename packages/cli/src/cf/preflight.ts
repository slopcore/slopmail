import { CfError, type CfClient } from "./client.js";

export interface PermissionCheck {
  name: string;
  why: string;
  ok: boolean;
  optional?: boolean;
  /** The token is fine, but the product isn't switched on for the account (e.g. R2 error 10042). */
  notEnabled?: boolean;
}

export const R2_ENABLE_URL = "https://dash.cloudflare.com/?to=/:account/r2/overview";

/** Cloudflare error codes meaning "this product isn't enabled on the account", with what to tell the user. */
const NOT_ENABLED: Record<number, string> = {
  10042: `R2 isn't enabled on your Cloudflare account yet. Open ${R2_ENABLE_URL} and enable R2 (the free tier covers slopmail; Cloudflare may ask for a payment method first), then run this again.`,
};

interface ProbeSpec {
  path: string;
  name: string;
  why: string;
  optional?: boolean;
}

const PERMISSION_GROUP_KEYS = [
  { key: "workers_scripts", type: "edit" },
  { key: "d1", type: "edit" },
  { key: "workers_r2", type: "edit" },
  { key: "workers_routes", type: "edit" },
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
  { key: "zone_settings", type: "edit" },
  { key: "email_routing_rule", type: "edit" },
  { key: "billing", type: "read" },
  // The account-token template docs list this key; user-token links may drop account-scoped groups
  // silently (unverified). Without it the CLI asks for a pasted update token instead.
  { key: "account_api_tokens", type: "edit" },
  { key: "user_details", type: "read" },
] as const;

export async function checkToken(cf: CfClient, zoneId?: string): Promise<PermissionCheck[]> {
  const probes: ProbeSpec[] = [
    {
      path: `/accounts/${cf.accountId}/workers/scripts`,
      name: "Account · Workers Scripts · Edit",
      why: "Deploy and manage the Slopmail Worker",
    },
    {
      path: `/accounts/${cf.accountId}/d1/database`,
      name: "Account · D1 · Edit",
      why: "Create and migrate the D1 database",
    },
    {
      path: `/accounts/${cf.accountId}/r2/buckets`,
      name: "Account · Workers R2 Storage · Edit",
      why: "Create the R2 bucket for email storage",
    },
    {
      path: `/accounts/${cf.accountId}/workers/domains`,
      name: "Account · Workers Routes · Edit",
      why: "Bind custom domains to the Worker",
    },
    {
      path: "/zones?per_page=1",
      name: "Zone · Zone · Read",
      why: "Look up your domain's Cloudflare zone",
    },
  ];

  if (zoneId) {
    probes.push(
      {
        path: `/zones/${zoneId}/dns_records?per_page=1`,
        name: "Zone · DNS · Edit",
        why: "Configure DNS records for your domain",
      },
      {
        path: `/zones/${zoneId}/email/routing`,
        name: "Zone · Zone Settings · Edit",
        why: "Enable and configure Email Routing on your zone",
      },
      {
        path: `/zones/${zoneId}/email/routing/rules`,
        name: "Zone · Email Routing Rules · Edit",
        why: "Route incoming mail to the Slopmail Worker",
      },
    );
  }

  probes.push(
    {
      path: `/accounts/${cf.accountId}/subscriptions`,
      name: "Account · Billing · Read",
      why: "Detect your Cloudflare plan",
      optional: true,
    },
    {
      path: `/accounts/${cf.accountId}/tokens/permission_groups`,
      name: "Account · Account API Tokens · Edit",
      why: "Give each install its own update token, so it can update itself from the web app",
      optional: true,
    },
    {
      path: "/user",
      name: "User · User Details · Read",
      why: "Check whether 2FA is enabled on your account",
      optional: true,
    },
  );

  return Promise.all(
    probes.map(async (probe): Promise<PermissionCheck> => {
      try {
        await cf.request("GET", probe.path);
        return probe.optional
          ? { name: probe.name, why: probe.why, ok: true, optional: true }
          : { name: probe.name, why: probe.why, ok: true };
      } catch (err) {
        const notEnabled = err instanceof CfError ? err.codes.find((c) => c in NOT_ENABLED) : undefined;
        if (notEnabled !== undefined) {
          return { name: probe.name, why: NOT_ENABLED[notEnabled], ok: false, notEnabled: true, ...(probe.optional ? { optional: true } : {}) };
        }
        if (err instanceof CfError && err.status === 403) {
          return probe.optional
            ? { name: probe.name, why: probe.why, ok: false, optional: true }
            : { name: probe.name, why: probe.why, ok: false };
        }
        throw err;
      }
    }),
  );
}

export function tokenTemplateUrl(): string {
  const encodedKeys = encodeURIComponent(JSON.stringify(PERMISSION_GROUP_KEYS));
  return `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodedKeys}&accountId=*&zoneId=all&name=slopmail`;
}

/** A token that can only edit Workers scripts on one account: all an install needs to update itself. */
export function updateTokenTemplateUrl(accountId: string): string {
  const keys = encodeURIComponent(JSON.stringify([{ key: "workers_scripts", type: "edit" }]));
  return `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${keys}&accountId=${encodeURIComponent(accountId)}&name=slopmail-updates`;
}
