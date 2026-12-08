import { b64 } from "../util/crypto";

/** Minimal Cloudflare API client for self-updates. Errors carry Cloudflare's messages, never the token. */

export const CF_API = "https://api.cloudflare.com/client/v4";

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class CloudflareError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CloudflareError";
  }
}

interface Envelope<T> {
  success?: boolean;
  result?: T;
  errors?: { code?: number; message?: string }[];
}

export interface Binding {
  type: string;
  name: string;
  [k: string]: unknown;
}

export interface ScriptSettings {
  bindings?: Binding[];
  observability?: unknown;
}

export interface CfCtx {
  accountId: string;
  token: string;
  fetch: Fetch;
}

async function call<T>(ctx: { fetch: Fetch }, auth: string, method: string, path: string, body?: BodyInit, contentType?: string): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${auth}` };
  if (contentType) headers["Content-Type"] = contentType;
  let res: Response;
  try {
    res = await ctx.fetch(`${CF_API}${path}`, { method, headers, body });
  } catch (e) {
    throw new CloudflareError(`Cloudflare API unreachable: ${e instanceof Error ? e.message : String(e)}`, 0);
  }
  let env: Envelope<T> | null = null;
  try {
    env = (await res.json()) as Envelope<T>;
  } catch {
    // non-JSON
  }
  if (!res.ok || !env || env.success === false) {
    const msg = env?.errors?.map((e) => (e.code ? `${e.message} (${e.code})` : e.message)).filter(Boolean).join("; ");
    throw new CloudflareError(msg || `Cloudflare API ${method} ${path.split("?")[0]} failed (${res.status})`, res.status);
  }
  return env.result as T;
}

const script = (ctx: CfCtx, name: string) => `/accounts/${encodeURIComponent(ctx.accountId)}/workers/scripts/${encodeURIComponent(name)}`;

/** null when the script doesn't exist. */
export async function getScriptSettings(ctx: CfCtx, name: string): Promise<ScriptSettings | null> {
  try {
    return await call<ScriptSettings>(ctx, ctx.token, "GET", `${script(ctx, name)}/settings`);
  } catch (e) {
    if (e instanceof CloudflareError && e.status === 404) return null;
    throw e;
  }
}

export interface ScriptModule {
  name: string;
  body: Uint8Array<ArrayBuffer>;
}

/** Uploads and deploys a module Worker (the same multipart form wrangler sends). */
export async function putScript(ctx: CfCtx, name: string, metadata: Record<string, unknown>, modules: ScriptModule[]): Promise<void> {
  const form = new FormData();
  form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  for (const m of modules) form.set(m.name, new File([m.body], m.name, { type: "application/javascript+module" }));
  await call(ctx, ctx.token, "PUT", script(ctx, name), form);
}

export async function putSchedules(ctx: CfCtx, name: string, crons: string[]): Promise<void> {
  await call(ctx, ctx.token, "PUT", `${script(ctx, name)}/schedules`, JSON.stringify(crons.map((cron) => ({ cron }))), "application/json");
}

export interface AssetEntry {
  hash: string;
  size: number;
  contentType: string;
}

/** Starts an asset upload session; `buckets` lists the hashes Cloudflare doesn't have yet. */
export async function startAssetSession(
  ctx: CfCtx,
  name: string,
  manifest: Record<string, { hash: string; size: number }>,
): Promise<{ jwt: string; buckets: string[][] }> {
  const r = await call<{ jwt?: string; buckets?: string[][] }>(
    ctx,
    ctx.token,
    "POST",
    `${script(ctx, name)}/assets-upload-session`,
    JSON.stringify({ manifest }),
    "application/json",
  );
  if (!r?.jwt) throw new CloudflareError("Cloudflare returned no asset upload token", 502);
  return { jwt: r.jwt, buckets: r.buckets ?? [] };
}

function jwtClaims(jwt: string): Record<string, unknown> {
  try {
    const part = jwt.split(".")[1] ?? "";
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Uploads every bucket and returns the completion token for the script upload.
 * `read` returns an asset's bytes by hash.
 */
export async function uploadAssets(
  ctx: CfCtx,
  session: { jwt: string; buckets: string[][] },
  byHash: Map<string, AssetEntry>,
  read: (hash: string) => Promise<Uint8Array<ArrayBuffer>>,
): Promise<string> {
  const hashes = session.buckets.flat();
  if (hashes.length === 0) return session.jwt;
  const single = jwtClaims(session.jwt).wrangler_single_asset_uploads === true;
  const buckets = single ? hashes.map((h) => [h]) : session.buckets.filter((b) => b.length > 0);
  let completion = "";
  for (const bucket of buckets) {
    let r: { jwt?: string } | null;
    const base = `/accounts/${encodeURIComponent(ctx.accountId)}/workers/assets/upload`;
    if (single) {
      const hash = bucket[0]!;
      const entry = byHash.get(hash);
      if (!entry) throw new CloudflareError(`Cloudflare asked for an unknown asset ${hash}`, 502);
      r = await call<{ jwt?: string } | null>(ctx, session.jwt, "POST", `${base}/${hash}`, await read(hash), entry.contentType);
    } else {
      const form = new FormData();
      for (const hash of bucket) {
        const entry = byHash.get(hash);
        if (!entry) throw new CloudflareError(`Cloudflare asked for an unknown asset ${hash}`, 502);
        form.append(hash, new File([b64(await read(hash))], hash, { type: entry.contentType }), hash);
      }
      r = await call<{ jwt?: string } | null>(ctx, session.jwt, "POST", `${base}?base64=true`, form);
    }
    if (r?.jwt) completion = r.jwt;
  }
  if (!completion) throw new CloudflareError("Cloudflare returned no asset completion token", 502);
  return completion;
}
