const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export class CfError extends Error {
  status: number;
  codes: number[];
  path: string;

  constructor(message: string, status: number, codes: number[], path: string) {
    super(message);
    this.name = "CfError";
    this.status = status;
    this.codes = codes;
    this.path = path;
  }
}

export interface CfRequestOptions {
  query?: Record<string, string | number>;
  body?: unknown;
  raw?: boolean;
  headers?: Record<string, string>;
}

export interface CfPaginateOptions {
  cursorOnly?: boolean;
}

export interface CfClient {
  accountId: string;
  request<T>(method: string, path: string, opts?: CfRequestOptions): Promise<T>;
  paginate<T>(
    path: string,
    query?: Record<string, string | number>,
    opts?: CfPaginateOptions,
  ): Promise<T[]>;
}

export interface CreateClientOptions {
  accountId?: string;
  fetchImpl?: typeof fetch;
}

interface CfResultInfo {
  page?: number;
  per_page?: number;
  total_pages?: number;
  count?: number;
  total_count?: number;
  cursor?: string;
  is_truncated?: boolean;
}

interface CfApiErrorEntry {
  code?: number;
  message?: string;
}

interface CfEnvelope<T> {
  success?: boolean;
  result: T;
  errors?: CfApiErrorEntry[];
  result_info?: CfResultInfo;
}

function sanitizeSecret(text: string, token: string): string {
  let out = text;
  if (token) {
    out = out.split(token).join("[REDACTED]");
  }
  out = out.replace(/Authorization\s*:\s*[^\r\n,;]+/gi, "[REDACTED]");
  out = out.replace(/Bearer\s+\S+/gi, "[REDACTED]");
  return out;
}

function buildUrl(path: string, query?: Record<string, string | number>): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${CF_API_BASE}${normalizedPath}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function isRawBody(body: unknown): body is BodyInit {
  return (
    typeof body === "string" ||
    body instanceof FormData ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof Blob ||
    body instanceof URLSearchParams
  );
}

function createTransport(token: string, fetchImpl: typeof fetch) {
  async function send(method: string, path: string, opts?: CfRequestOptions): Promise<Response> {
    const url = buildUrl(path, opts?.query);
    const headers = new Headers();
    for (const [k, v] of Object.entries(opts?.headers ?? {})) headers.set(k, v);
    headers.set("Authorization", `Bearer ${token}`);

    let body: BodyInit | undefined;
    if (opts?.body !== undefined) {
      if (isRawBody(opts.body)) {
        body = opts.body;
      } else {
        headers.set("Content-Type", "application/json");
        body = JSON.stringify(opts.body);
      }
    }

    return fetchImpl(url, {
      method,
      headers,
      body,
    });
  }

  async function parseError(res: Response, path: string, parsed?: CfEnvelope<unknown>): Promise<CfError> {
    const codes: number[] = [];
    const messages: string[] = [];

    if (parsed && Array.isArray(parsed.errors)) {
      for (const entry of parsed.errors) {
        if (typeof entry.code === "number") {
          codes.push(entry.code);
        }
        if (typeof entry.message === "string" && entry.message.length > 0) {
          messages.push(entry.message);
        }
      }
    }

    const detail =
      messages.length > 0
        ? messages.join("; ")
        : res.statusText || `HTTP ${res.status}`;

    const safeMessage = sanitizeSecret(`Cloudflare API error (${res.status}) on ${path}: ${detail}`, token);
    return new CfError(safeMessage, res.status, codes, path);
  }

  async function requestEnvelope<T>(
    method: string,
    path: string,
    opts?: Omit<CfRequestOptions, "raw">,
  ): Promise<CfEnvelope<T>> {
    const res = await send(method, path, opts);
    const text = await res.text();

    let parsed: CfEnvelope<T> | undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as CfEnvelope<T>;
      } catch {
        // Non-JSON response (e.g. gateway error HTML)
      }
    }

    if (!res.ok || !parsed || parsed.success === false) {
      throw await parseError(res, path, parsed);
    }

    return parsed;
  }

  async function request<T>(method: string, path: string, opts?: CfRequestOptions): Promise<T> {
    if (opts?.raw) {
      const res = await send(method, path, opts);
      if (!res.ok) {
        let parsed: CfEnvelope<unknown> | undefined;
        try {
          parsed = (await res.clone().json()) as CfEnvelope<unknown>;
        } catch {
          // ignore non-JSON error body
        }
        throw await parseError(res, path, parsed);
      }
      return res as unknown as T;
    }

    const envelope = await requestEnvelope<T>(method, path, opts);
    return envelope.result;
  }

  async function paginate<T>(
    path: string,
    query?: Record<string, string | number>,
    opts?: CfPaginateOptions,
  ): Promise<T[]> {
    const perPage = Number(query?.per_page ?? 50);
    const cursorOnly = opts?.cursorOnly === true;
    const items: T[] = [];
    let page = 1;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    while (true) {
      const pageQuery: Record<string, string | number> = {
        ...query,
        per_page: perPage,
      };
      if (cursorOnly) {
        delete pageQuery.page;
        if (cursor !== undefined) {
          pageQuery.cursor = cursor;
        }
      } else if (cursor !== undefined) {
        pageQuery.cursor = cursor;
        delete pageQuery.page;
      } else {
        pageQuery.page = page;
      }

      const envelope = await requestEnvelope<T[]>("GET", path, { query: pageQuery });
      const pageItems = Array.isArray(envelope.result) ? envelope.result : [];
      items.push(...pageItems);

      const info = envelope.result_info;
      if (info?.is_truncated === false) {
        break;
      }

      if (typeof info?.cursor === "string" && info.cursor.length > 0) {
        if (seenCursors.has(info.cursor)) {
          break;
        }
        seenCursors.add(info.cursor);
        cursor = info.cursor;
        continue;
      }

      if (cursorOnly || cursor !== undefined) {
        break;
      }

      if (pageItems.length === 0) {
        break;
      }

      const effectivePerPage =
        typeof info?.per_page === "number" && info.per_page > 0 ? info.per_page : perPage;
      const totalPages =
        typeof info?.total_pages === "number"
          ? info.total_pages
          : typeof info?.total_count === "number"
            ? Math.ceil(info.total_count / effectivePerPage)
            : undefined;

      if (totalPages !== undefined && page < totalPages) {
        page += 1;
        continue;
      }

      break;
    }

    return items;
  }

  return { request, paginate };
}

export async function listAccounts(
  token: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ id: string; name: string }[]> {
  const { paginate } = createTransport(token, fetchImpl);
  const accounts = await paginate<{ id: string; name: string }>("/accounts");
  return accounts.map((a) => ({ id: a.id, name: a.name }));
}

export async function createClient(token: string, opts?: CreateClientOptions): Promise<CfClient> {
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  let accountId = opts?.accountId;

  if (!accountId) {
    const accounts = await listAccounts(token, fetchImpl);
    if (accounts.length === 0) {
      throw new Error("No Cloudflare accounts found for this API token.");
    }
    if (accounts.length > 1) {
      const names = accounts.map((a) => a.name).join(", ");
      throw new Error(`Multiple Cloudflare accounts found (${names}); specify accountId explicitly.`);
    }
    accountId = accounts[0].id;
  }

  const { request, paginate } = createTransport(token, fetchImpl);
  return {
    accountId,
    request,
    paginate,
  };
}
