import type { Env } from "../env";
import { CF_API, type Fetch } from "../update/cloudflare";

/**
 * How much of the Cloudflare free plan's allowance is used.
 *
 * Account-wide numbers come from Cloudflare's GraphQL Analytics API (free; it needs "Account Analytics Read" on the
 * install's CF_UPDATE_TOKEN, which the CLI adds when it creates that token). Without it, only what this install can
 * see for itself is shown: its own spam checks today (an estimate in neurons), its database size and its stored mail.
 *
 * Free plan allowances: https://developers.cloudflare.com/workers/platform/pricing/ (Workers, D1, R2, Durable
 * Objects) and https://developers.cloudflare.com/workers-ai/platform/pricing/ (10,000 neurons a day). Daily ones
 * reset at 00:00 UTC; monthly ones on the account's billing date, which we can't see, so "this month" counts from the
 * 1st (UTC).
 */

export type UsageUnit = "count" | "bytes";
export type UsagePeriod = "day" | "month" | "now";

export interface UsageItem {
  id: string;
  label: string;
  used: number;
  limit: number;
  unit: UsageUnit;
  period: UsagePeriod;
  /** account: every Worker and domain on the Cloudflare account; install: this domain only. */
  scope: "account" | "install";
  /** The number is worked out rather than measured. */
  estimate?: boolean;
  note?: string;
}

export interface UsageReport {
  items: UsageItem[];
  /** "ok": account-wide numbers loaded; "no_token": the install has no Cloudflare token; "no_permission": the token
   * can't read analytics; "error": Cloudflare didn't answer. */
  account: "ok" | "no_token" | "no_permission" | "error";
  accountError: string | null;
  fetchedAt: number;
  /** Next 00:00 UTC, when the daily allowances start again. */
  dayResetsAt: number;
  cliCommand: string;
}

export interface UsageDeps {
  fetch: Fetch;
  now: number;
}

/** Rough Workers AI neurons per Clef spam check (an estimate, not measured): only used when Cloudflare's own count can't be read. */
export const NEURONS_PER_CHECK = 9;

export const LIMITS = {
  neurons: 10_000,
  workersRequests: 100_000,
  d1RowsRead: 5_000_000,
  d1RowsWritten: 100_000,
  d1DatabaseBytes: 500 * 1e6,
  doRequests: 100_000,
  r2StorageBytes: 10 * 1e9,
  r2ClassA: 1_000_000,
  r2ClassB: 10_000_000,
} as const;

const CACHE_KEY = "usage_cache";
const CACHE_MS = 5 * 60_000;
const FORCE_MIN_MS = 30_000;

/** R2 operations that cost nothing; Class B are reads; every other operation is Class A. https://developers.cloudflare.com/r2/pricing/ */
const R2_FREE = new Set(["DeleteObject", "DeleteObjects", "DeleteBucket", "AbortMultipartUpload"]);
const R2_CLASS_B = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function nextUtcMidnight(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function monthStart(ms: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** Counts one Workers AI spam check for today in `meta` (value "YYYY-MM-DD n"); goes in the ingest batch. */
export function countAiCheckStmt(db: D1Database, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO meta (key, value) VALUES ('ai_checks_day', ?1 || ' 1')
       ON CONFLICT(key) DO UPDATE SET value = CASE WHEN substr(value, 1, 10) = ?1
         THEN ?1 || ' ' || (CAST(substr(value, 12) AS INTEGER) + 1) ELSE ?1 || ' 1' END`,
    )
    .bind(utcDay(now));
}

export function parseAiChecks(value: string | null | undefined, now: number): number {
  if (!value || value.slice(0, 10) !== utcDay(now)) return 0;
  const n = Number(value.slice(11));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

class GraphqlError extends Error {
  constructor(
    message: string,
    readonly authz: boolean,
  ) {
    super(message);
  }
}

async function graphql<T>(env: Env, deps: UsageDeps, query: string, variables: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await deps.fetch(`${CF_API}/graphql`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CF_UPDATE_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
  } catch (e) {
    throw new GraphqlError(`Cloudflare API unreachable: ${e instanceof Error ? e.message : String(e)}`, false);
  }
  const body = (await res.json().catch(() => null)) as {
    data?: { viewer?: { accounts?: T[] } } | null;
    errors?: { message?: string; extensions?: { code?: string } }[] | null;
  } | null;
  const errors = body?.errors ?? [];
  if (res.status === 401 || res.status === 403 || errors.some((e) => e.extensions?.code === "authz" || /not authorized|permission/i.test(e.message ?? ""))) {
    throw new GraphqlError(errors[0]?.message || `Cloudflare refused the request (${res.status})`, true);
  }
  const account = body?.data?.viewer?.accounts?.[0];
  if (!res.ok || errors.length || !account) {
    throw new GraphqlError(errors.map((e) => e.message).filter(Boolean).join("; ") || `Cloudflare analytics failed (${res.status})`, false);
  }
  return account;
}

type Sum<K extends string> = { sum?: Partial<Record<K, number>> | null };
const total = <K extends string>(rows: Sum<K>[] | undefined, key: K): number =>
  (rows ?? []).reduce((n, r) => n + (Number(r.sum?.[key]) || 0), 0);

const DAY_QUERY = (dataset: string, fields: string) =>
  `query($a: string!, $d: Date!) { viewer { accounts(filter: { accountTag: $a }) {
    rows: ${dataset}(limit: 10000, filter: { date_geq: $d, date_leq: $d }) { sum { ${fields} } }
  } } }`;

interface AccountNumbers {
  neurons?: number;
  workersRequests?: number;
  d1?: { rowsRead: number; rowsWritten: number };
  doRequests?: number;
  r2Ops?: { classA: number; classB: number };
  r2StorageBytes?: number;
}

/** Each product is its own query, so one Cloudflare can't answer (or a renamed field) only hides that line. */
async function accountNumbers(env: Env, deps: UsageDeps): Promise<{ numbers: AccountNumbers; errors: GraphqlError[] }> {
  const a = env.CF_ACCOUNT_ID!;
  const d = utcDay(deps.now);
  const monthFrom = monthStart(deps.now).toISOString();
  const nowIso = new Date(deps.now).toISOString();
  const numbers: AccountNumbers = {};
  type Rows<K extends string> = { rows?: Sum<K>[] };

  const jobs: Promise<void>[] = [
    graphql<Rows<"totalNeurons">>(env, deps, DAY_QUERY("aiInferenceAdaptiveGroups", "totalNeurons"), { a, d }).then((r) => {
      numbers.neurons = total(r.rows, "totalNeurons");
    }),
    graphql<Rows<"requests">>(env, deps, DAY_QUERY("workersInvocationsAdaptive", "requests"), { a, d }).then((r) => {
      numbers.workersRequests = total(r.rows, "requests");
    }),
    graphql<Rows<"rowsRead" | "rowsWritten">>(env, deps, DAY_QUERY("d1AnalyticsAdaptiveGroups", "rowsRead rowsWritten"), { a, d }).then((r) => {
      numbers.d1 = { rowsRead: total(r.rows, "rowsRead"), rowsWritten: total(r.rows, "rowsWritten") };
    }),
    graphql<Rows<"requests">>(env, deps, DAY_QUERY("durableObjectsInvocationsAdaptiveGroups", "requests"), { a, d }).then((r) => {
      numbers.doRequests = total(r.rows, "requests");
    }),
    graphql<{ rows?: (Sum<"requests"> & { dimensions?: { actionType?: string } })[] }>(
      env,
      deps,
      `query($a: string!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $a }) {
        rows: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $from, datetime_leq: $to }) {
          sum { requests } dimensions { actionType }
        }
      } } }`,
      { a, from: monthFrom, to: nowIso },
    ).then((r) => {
      let classA = 0;
      let classB = 0;
      for (const row of r.rows ?? []) {
        const op = row.dimensions?.actionType ?? "";
        const n = Number(row.sum?.requests) || 0;
        if (R2_FREE.has(op)) continue;
        if (R2_CLASS_B.has(op)) classB += n;
        else classA += n;
      }
      numbers.r2Ops = { classA, classB };
    }),
    graphql<{ rows?: { max?: { payloadSize?: number; metadataSize?: number }; dimensions?: { bucketName?: string } }[] }>(
      env,
      deps,
      // The newest sample per bucket: rows come newest first, so the first row seen for a bucket wins.
      `query($a: string!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $a }) {
        rows: r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $from, datetime_leq: $to }, orderBy: [datetime_DESC]) {
          max { payloadSize metadataSize } dimensions { bucketName datetime }
        }
      } } }`,
      { a, from: new Date(deps.now - 2 * 86_400_000).toISOString(), to: nowIso },
    ).then((r) => {
      const seen = new Set<string>();
      let bytes = 0;
      for (const row of r.rows ?? []) {
        const bucket = row.dimensions?.bucketName ?? "";
        if (seen.has(bucket)) continue;
        seen.add(bucket);
        bytes += (Number(row.max?.payloadSize) || 0) + (Number(row.max?.metadataSize) || 0);
      }
      numbers.r2StorageBytes = bytes;
    }),
  ];
  const errors: GraphqlError[] = [];
  const settled = await Promise.allSettled(jobs);
  for (const s of settled) {
    if (s.status === "rejected") errors.push(s.reason instanceof GraphqlError ? s.reason : new GraphqlError(String(s.reason), false));
  }
  return { numbers, errors };
}

interface InstallNumbers {
  aiChecksToday: number;
  databaseBytes: number | null;
  mailBytes: number;
}

async function installNumbers(env: Env, now: number): Promise<InstallNumbers> {
  const [checks, mail] = await env.DB.batch([
    env.DB.prepare("SELECT value FROM meta WHERE key = 'ai_checks_day'"),
    env.DB.prepare(
      "SELECT (SELECT COALESCE(SUM(size), 0) FROM messages) + (SELECT COALESCE(SUM(size), 0) FROM uploads) AS bytes",
    ),
  ]);
  const size = (mail!.meta as { size_after?: number } | undefined)?.size_after;
  return {
    aiChecksToday: parseAiChecks((checks!.results[0] as { value?: string } | undefined)?.value, now),
    databaseBytes: typeof size === "number" && size > 0 ? size : null,
    mailBytes: Number((mail!.results[0] as { bytes?: number } | undefined)?.bytes) || 0,
  };
}

export function buildItems(local: InstallNumbers, acct: AccountNumbers | null): UsageItem[] {
  const items: UsageItem[] = [];
  const estNeurons = local.aiChecksToday * NEURONS_PER_CHECK;
  if (acct?.neurons !== undefined) {
    items.push({ id: "ai_neurons", label: "Workers AI", used: acct.neurons, limit: LIMITS.neurons, unit: "count", period: "day", scope: "account", note: "neurons" });
  } else {
    items.push({
      id: "ai_neurons",
      label: "Workers AI",
      used: estNeurons,
      limit: LIMITS.neurons,
      unit: "count",
      period: "day",
      scope: "install",
      estimate: true,
      note: "neurons",
    });
  }
  items.push({
    id: "spam_checks",
    label: "Spam checks",
    used: local.aiChecksToday,
    limit: Math.floor(LIMITS.neurons / NEURONS_PER_CHECK),
    unit: "count",
    period: "day",
    scope: "install",
    estimate: true,
    note: `about ${NEURONS_PER_CHECK} neurons each`,
  });
  if (acct?.workersRequests !== undefined)
    items.push({ id: "workers_requests", label: "Workers requests", used: acct.workersRequests, limit: LIMITS.workersRequests, unit: "count", period: "day", scope: "account" });
  if (acct?.d1) {
    items.push({ id: "d1_rows_read", label: "D1 rows read", used: acct.d1.rowsRead, limit: LIMITS.d1RowsRead, unit: "count", period: "day", scope: "account" });
    items.push({ id: "d1_rows_written", label: "D1 rows written", used: acct.d1.rowsWritten, limit: LIMITS.d1RowsWritten, unit: "count", period: "day", scope: "account" });
  }
  if (local.databaseBytes !== null)
    items.push({ id: "d1_size", label: "Database size", used: local.databaseBytes, limit: LIMITS.d1DatabaseBytes, unit: "bytes", period: "now", scope: "install" });
  if (acct?.doRequests !== undefined)
    items.push({ id: "do_requests", label: "Durable Objects requests", used: acct.doRequests, limit: LIMITS.doRequests, unit: "count", period: "day", scope: "account" });
  if (acct?.r2StorageBytes !== undefined) {
    items.push({ id: "r2_storage", label: "R2 storage", used: acct.r2StorageBytes, limit: LIMITS.r2StorageBytes, unit: "bytes", period: "now", scope: "account" });
  } else {
    items.push({ id: "r2_storage", label: "Mail storage", used: local.mailBytes, limit: LIMITS.r2StorageBytes, unit: "bytes", period: "now", scope: "install", note: "R2" });
  }
  if (acct?.r2Ops) {
    items.push({ id: "r2_class_a", label: "R2 writes and lists (Class A)", used: acct.r2Ops.classA, limit: LIMITS.r2ClassA, unit: "count", period: "month", scope: "account" });
    items.push({ id: "r2_class_b", label: "R2 reads (Class B)", used: acct.r2Ops.classB, limit: LIMITS.r2ClassB, unit: "count", period: "month", scope: "account" });
  }
  return items;
}

async function compute(env: Env, deps: UsageDeps): Promise<UsageReport> {
  const localP = installNumbers(env, deps.now);
  let account: UsageReport["account"] = "no_token";
  let accountError: string | null = null;
  let acct: AccountNumbers | null = null;
  if (env.CF_ACCOUNT_ID && env.CF_UPDATE_TOKEN) {
    const { numbers, errors } = await accountNumbers(env, deps);
    const got = Object.keys(numbers).length > 0;
    if (got) {
      acct = numbers;
      account = "ok";
      // Some lines may be missing; say why, but keep the rest.
      if (errors.length) accountError = errors[0]!.message;
    } else if (errors.some((e) => e.authz)) {
      account = "no_permission";
      accountError = errors.find((e) => e.authz)!.message;
    } else {
      account = "error";
      accountError = errors[0]?.message ?? "Cloudflare analytics returned nothing";
    }
  }
  return {
    items: buildItems(await localP, acct),
    account,
    accountError,
    fetchedAt: deps.now,
    dayResetsAt: nextUtcMidnight(deps.now),
    cliCommand: `npx slopmail@latest ${env.DOMAIN}`,
  };
}

/** Cached in `meta` for five minutes (Cloudflare's analytics lag a few minutes anyway); `force` at most every 30 s. */
export async function usageReport(env: Env, deps: UsageDeps, opts: { force?: boolean } = {}): Promise<UsageReport> {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(CACHE_KEY).first<{ value: string }>();
  let cached: UsageReport | null = null;
  try {
    cached = row ? (JSON.parse(row.value) as UsageReport) : null;
  } catch {
    cached = null;
  }
  if (cached && utcDay(cached.fetchedAt) === utcDay(deps.now)) {
    const age = deps.now - cached.fetchedAt;
    if (age >= 0 && age < (opts.force ? FORCE_MIN_MS : CACHE_MS)) return cached;
  }
  const report = await compute(env, deps);
  await env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").bind(CACHE_KEY, JSON.stringify(report)).run();
  return report;
}
