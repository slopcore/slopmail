// DNS lookups over DNS-over-HTTPS (Workers have no DNS API), memoised for one report.

export interface Answer {
  name: string;
  type: number;
  data: string;
}

export interface DnsResult {
  /** DNS rcode: 0 NOERROR, 3 NXDOMAIN, 2 SERVFAIL. */
  status: number;
  /** The resolver validated the answer with DNSSEC. */
  ad: boolean;
  answers: Answer[];
}

export const TYPE = { A: 1, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28 } as const;
export type RrType = keyof typeof TYPE;

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const DOH = "https://cloudflare-dns.com/dns-query";
const TIMEOUT_MS = 4000;

export class DnsError extends Error {}

export class Resolver {
  private cache = new Map<string, Promise<DnsResult>>();
  queries = 0;

  constructor(private readonly fetchImpl: Fetch) {}

  query(name: string, type: RrType): Promise<DnsResult> {
    const key = `${name.toLowerCase()} ${type}`;
    let p = this.cache.get(key);
    if (!p) {
      p = this.run(name, type);
      this.cache.set(key, p);
    }
    return p;
  }

  private async run(name: string, type: RrType): Promise<DnsResult> {
    this.queries++;
    const url = `${DOH}?name=${encodeURIComponent(name)}&type=${type}&do=1`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new DnsError(`DNS lookup for ${name} failed`);
    }
    if (!res.ok) throw new DnsError(`DNS lookup for ${name} failed (HTTP ${res.status})`);
    const json = (await res.json().catch(() => null)) as { Status?: number; AD?: boolean; Answer?: Answer[] } | null;
    if (!json || typeof json.Status !== "number") throw new DnsError(`DNS lookup for ${name} gave no answer`);
    // Only records of the asked type: a TXT lookup can also return the CNAMEs it followed.
    const answers = (json.Answer ?? []).filter((a) => a.type === TYPE[type]);
    return { status: json.Status, ad: json.AD === true, answers };
  }

  /** TXT strings, each record's quoted pieces joined. */
  async txt(name: string): Promise<string[]> {
    const r = await this.query(name, "TXT");
    return r.answers.map((a) => joinTxt(a.data));
  }

  async mx(name: string): Promise<{ priority: number; host: string }[]> {
    const r = await this.query(name, "MX");
    return r.answers
      .map((a) => {
        const [p, h] = a.data.trim().split(/\s+/);
        return { priority: Number(p), host: (h ?? "").replace(/\.$/, "").toLowerCase() };
      })
      .sort((a, b) => a.priority - b.priority);
  }
}

/** `"v=spf1 a" " -all"` → `v=spf1 a -all`. Unquoted data is returned as is. */
export function joinTxt(data: string): string {
  const parts = data.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!parts) return data.trim();
  return parts.map((p) => p.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

/** `k=v; k2=v2` tag lists (DMARC, DKIM, BIMI, MTA-STS, TLS-RPT), keys lower-cased. */
export function tags(record: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of record.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim().toLowerCase();
    if (k && !out.has(k)) out.set(k, part.slice(i + 1).trim());
  }
  return out;
}
