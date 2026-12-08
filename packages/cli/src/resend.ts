const RESEND_API_BASE = "https://api.resend.com";

export class ResendError extends Error {
  status: number;
  name_: string;

  constructor(message: string, status: number, name_: string) {
    super(message);
    this.name = "ResendError";
    this.status = status;
    this.name_ = name_;
  }
}

export interface ResendDomain {
  id: string;
  name: string;
  status: string;
  records: {
    record: string;
    name: string;
    type: string;
    value: string;
    priority?: number;
    ttl?: string;
  }[];
}

interface ResendErrorBody {
  statusCode?: number;
  name?: string;
  message?: string;
}

interface ResendRawDomain {
  id: string;
  name: string;
  status: string;
  records?: ResendDomain["records"];
}

interface ResendListDomainsResponse {
  object?: string;
  has_more?: boolean;
  data?: ResendRawDomain[];
}

interface ResendCreateApiKeyResponse {
  id: string;
  token: string;
}

function sanitizeSecret(text: string, key: string): string {
  let out = text;
  if (key.length > 0) {
    out = out.split(key).join("[REDACTED]");
  }
  out = out.replace(/Authorization\s*:\s*[^\r\n,;]+/gi, "[REDACTED]");
  out = out.replace(/Bearer\s+\S+/gi, "[REDACTED]");
  return out;
}

function normalizeDomain(raw: ResendRawDomain): ResendDomain {
  return {
    id: raw.id,
    name: raw.name,
    status: raw.status,
    records: Array.isArray(raw.records) ? raw.records : [],
  };
}

export class ResendClient {
  private readonly key: string;
  private readonly fetchImpl: typeof fetch;

  constructor(key: string, fetchImpl: typeof fetch = globalThis.fetch) {
    this.key = key;
    this.fetchImpl = fetchImpl;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${RESEND_API_BASE}${path}`;
    const headers = new Headers();
    headers.set("Authorization", `Bearer ${this.key}`);

    let encodedBody: string | undefined;
    if (body !== undefined) {
      headers.set("Content-Type", "application/json");
      encodedBody = JSON.stringify(body);
    }

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: encodedBody,
    });

    const text = await res.text();
    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // Non-JSON response (e.g. proxy/gateway error)
      }
    }

    if (!res.ok) {
      const errBody =
        parsed && typeof parsed === "object" ? (parsed as ResendErrorBody) : undefined;
      const rawName =
        typeof errBody?.name === "string" && errBody.name.length > 0
          ? errBody.name
          : "api_error";
      const detail =
        typeof errBody?.message === "string" && errBody.message.length > 0
          ? errBody.message
          : text.trim() || res.statusText || `HTTP ${res.status}`;
      const safeName = sanitizeSecret(rawName, this.key);
      const safeMessage = sanitizeSecret(
        `Resend API error (${res.status} ${safeName}) on ${path}: ${detail}`,
        this.key,
      );
      throw new ResendError(safeMessage, res.status, safeName);
    }

    return parsed as T;
  }

  async listDomains(): Promise<ResendDomain[]> {
    const domains: ResendDomain[] = [];
    let after: string | undefined;
    const seenCursors = new Set<string>();

    while (true) {
      const path = after ? `/domains?after=${encodeURIComponent(after)}` : "/domains";
      const page = await this.request<ResendListDomainsResponse>("GET", path);
      const items = Array.isArray(page?.data) ? page.data : [];
      for (const item of items) {
        domains.push(normalizeDomain(item));
      }

      if (page?.has_more && items.length > 0) {
        const lastId = items[items.length - 1].id;
        if (!lastId || seenCursors.has(lastId)) {
          break;
        }
        seenCursors.add(lastId);
        after = lastId;
        continue;
      }

      break;
    }

    return domains;
  }

  async createDomain(name: string): Promise<ResendDomain> {
    const raw = await this.request<ResendRawDomain>("POST", "/domains", { name });
    return normalizeDomain(raw);
  }

  async getDomain(id: string): Promise<ResendDomain> {
    const raw = await this.request<ResendRawDomain>("GET", `/domains/${encodeURIComponent(id)}`);
    return normalizeDomain(raw);
  }

  async verifyDomain(id: string): Promise<void> {
    await this.request<unknown>("POST", `/domains/${encodeURIComponent(id)}/verify`);
  }

  async createSendingKey(name: string, domainId: string): Promise<string> {
    const res = await this.request<ResendCreateApiKeyResponse>("POST", "/api-keys", {
      name,
      permission: "sending_access",
      domain_id: domainId,
    });
    if (typeof res?.token !== "string" || res.token.length === 0) {
      throw new ResendError("Resend API did not return an API key token", 500, "invalid_response");
    }
    return res.token;
  }

  async deleteDomain(id: string): Promise<void> {
    await this.request<unknown>("DELETE", `/domains/${encodeURIComponent(id)}`);
  }
}
