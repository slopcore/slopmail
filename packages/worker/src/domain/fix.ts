// The Fix buttons in Settings › Domain: writes the records the checks suggest, through the Cloudflare API, with the
// token the CLI gave this install (DNS · Edit on this zone only). The client only names checks; every record written
// is worked out here from a fresh lookup, so a stolen session can't write records of its own choosing.
import { domainReport, type DomainDeps, type DomainEnv, type RecordFix } from "./checks";
import { joinTxt } from "./dns";

const API = "https://api.cloudflare.com/client/v4";

export interface FixResult {
  /** What changed, per check id, in plain words. */
  applied: { id: string; changes: string[] }[];
  errors: { id: string; error: string }[];
}

interface CfRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
}

class CfApiError extends Error {}

const norm = (type: string, content: string) => {
  const c = type === "TXT" ? joinTxt(content) : content;
  return c.trim().replace(/\.$/, "").replace(/\s+/g, " ").toLowerCase();
};

async function cf<T>(deps: DomainDeps, token: string, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await deps.fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new CfApiError("Couldn't reach Cloudflare.");
  }
  const json = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { message?: string }[] } | null;
  if (!res.ok || !json?.success) {
    if (res.status === 401 || res.status === 403) throw new CfApiError("Cloudflare refused the DNS token. Run npx slopmail@latest again to make a new one.");
    throw new CfApiError(`Cloudflare said: ${json?.errors?.[0]?.message ?? `HTTP ${res.status}`}`);
  }
  return json.result as T;
}

async function applyRecord(deps: DomainDeps, token: string, zone: string, r: RecordFix): Promise<string[]> {
  const q = new URLSearchParams({ type: r.type, name: r.name, per_page: "100" });
  const existing = await cf<CfRecord[]>(deps, token, "GET", `/zones/${zone}/dns_records?${q}`);
  const same = (rec: CfRecord, content: string) => norm(r.type, rec.content) === norm(r.type, content);
  const changes: string[] = [];
  if (r.replaces) {
    const target = existing.find((rec) => same(rec, r.replaces!));
    if (!target) throw new CfApiError(`The ${r.type} record for ${r.name} changed since the check. Check again and retry.`);
    if (!same(target, r.value)) {
      await cf(deps, token, "PATCH", `/zones/${zone}/dns_records/${target.id}`, { content: r.value });
      changes.push(`Changed ${r.type} ${r.name} to ${r.value}`);
    }
  } else if (!existing.some((rec) => same(rec, r.value))) {
    await cf(deps, token, "POST", `/zones/${zone}/dns_records`, {
      type: r.type,
      name: r.name,
      content: r.value,
      ttl: 1,
      ...(r.priority !== undefined ? { priority: r.priority } : {}),
      comment: "slopmail",
    });
    changes.push(`Added ${r.type} ${r.name} ${r.priority !== undefined ? `${r.priority} ` : ""}${r.value}`);
  }
  for (const gone of r.removes ?? []) {
    for (const rec of existing.filter((x) => same(x, gone))) {
      await cf(deps, token, "DELETE", `/zones/${zone}/dns_records/${rec.id}`);
      changes.push(`Removed ${r.type} ${r.name} ${gone}`);
    }
  }
  return changes;
}

export async function applyFixes(env: DomainEnv, deps: DomainDeps, ids: string[]): Promise<FixResult> {
  const token = env.CF_DNS_TOKEN;
  const zone = env.CF_ZONE_ID;
  if (!token || !zone) return { applied: [], errors: ids.map((id) => ({ id, error: "not_configured" })) };
  const report = await domainReport(env, deps);
  const out: FixResult = { applied: [], errors: [] };
  // One at a time: two checks can touch the same name (never today, but cheap to be safe).
  for (const id of new Set(ids)) {
    const check = report.checks.find((c) => c.id === id);
    if (!check || !check.autoFix || !check.fix) {
      out.errors.push({ id, error: check?.status === "pass" ? "Already passing." : "This can't be fixed automatically." });
      continue;
    }
    const changes: string[] = [];
    try {
      for (const r of check.fix.records) changes.push(...(await applyRecord(deps, token, zone, r)));
      out.applied.push({ id, changes });
    } catch (e) {
      if (changes.length) out.applied.push({ id, changes });
      out.errors.push({ id, error: e instanceof CfApiError ? e.message : "Couldn't change the record." });
    }
  }
  return out;
}
