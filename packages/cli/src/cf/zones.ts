import type { CfClient } from "./client.js";

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
  ttl: number;
  proxied?: boolean;
  comment?: string | null;
}

export interface CreateDnsInput {
  type: string;
  name: string;
  content: string;
  priority?: number;
  ttl?: number;
  proxied?: false;
  comment: "slopmail";
}

interface CfZone {
  id: string;
  name: string;
}

export async function findZone(
  cf: CfClient,
  domain: string,
): Promise<{ id: string; name: string } | null> {
  const zones = await cf.request<CfZone[]>("GET", "/zones", {
    query: { name: domain, "account.id": cf.accountId },
  });
  const lower = domain.toLowerCase();
  const match = zones.find((z) => z.name.toLowerCase() === lower);
  return match ? { id: match.id, name: match.name } : null;
}

export async function listDns(
  cf: CfClient,
  zoneId: string,
  q?: { type?: string; name?: string },
): Promise<DnsRecord[]> {
  const query: Record<string, string> = {};
  if (q?.type) query.type = q.type;
  if (q?.name) query.name = q.name;
  return cf.paginate<DnsRecord>(`/zones/${zoneId}/dns_records`, query);
}

export async function createDns(
  cf: CfClient,
  zoneId: string,
  r: CreateDnsInput,
): Promise<DnsRecord> {
  return cf.request<DnsRecord>("POST", `/zones/${zoneId}/dns_records`, {
    body: r,
  });
}

export async function deleteDns(cf: CfClient, zoneId: string, id: string): Promise<void> {
  await cf.request<unknown>("DELETE", `/zones/${zoneId}/dns_records/${id}`);
}
