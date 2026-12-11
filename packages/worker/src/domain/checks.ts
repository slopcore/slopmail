// Checks the install's mail domain for the DNS records that decide whether its mail is delivered and trusted:
// MX, SPF, DKIM, DMARC, Resend's return path, DNSSEC, MTA-STS, TLS-RPT and BIMI. Each check says what it found and,
// when something is missing or weak, exactly which record to add or change.
import { DnsError, Resolver, tags, type Fetch } from "./dns";

export type CheckStatus = "pass" | "warn" | "fail" | "info";

export interface RecordFix {
  type: "TXT" | "MX" | "CNAME";
  /** Full name, e.g. `_dmarc.example.com`: Cloudflare's DNS page accepts it as is. */
  name: string;
  value: string;
  priority?: number;
  /** Replace a record that is there now (rather than add one). */
  replaces?: string;
  /** Records with this content (same type and name) to delete, e.g. duplicate SPF records merged into this one. */
  removes?: string[];
  /** Safe for the Fix button to write by itself (src/domain/fix.ts). */
  auto?: boolean;
}

/** A line of guidance, or a block of text to copy (a file or code). */
export type Step = string | { code: string };

export interface DomainCheck {
  id: "mx" | "spf" | "dkim" | "dmarc" | "return_path" | "dnssec" | "mta_sts" | "tls_rpt" | "bimi";
  label: string;
  /** One line on what it is for. */
  about: string;
  status: CheckStatus;
  summary: string;
  /** The records that are there now, as text. */
  found: string[];
  fix: { steps: Step[]; records: RecordFix[] } | null;
  /** The Fix button can apply this check's records (the install has a DNS token, and they're safe to write). */
  autoFix: boolean;
}

export interface DomainReport {
  domain: string;
  sendingEnabled: boolean;
  /** The install holds a token that can edit this zone's DNS (set up by the CLI). */
  canFix: boolean;
  checkedAt: number;
  checks: DomainCheck[];
}

export interface DomainDeps {
  fetch: Fetch;
  now: number;
}

export const CF_MX = ["route1.mx.cloudflare.net", "route2.mx.cloudflare.net", "route3.mx.cloudflare.net"];
const CF_MX_RE = /^route\d+\.mx\.cloudflare\.net$/;
export const CF_SPF_INCLUDE = "include:_spf.mx.cloudflare.net";
const DNS_PAGE = "In the Cloudflare dashboard, open your domain, then DNS › Records.";
const ADD = "Choose Add record and enter:";

interface Ctx {
  r: Resolver;
  domain: string;
  sending: boolean;
  fetch: Fetch;
}

type Partial_ = Omit<DomainCheck, "id" | "label" | "about" | "autoFix">;
const auto = (r: RecordFix): RecordFix => ({ ...r, auto: true });

// ---------- MX ----------

async function checkMx({ r, domain }: Ctx): Promise<Partial_> {
  const mx = await r.mx(domain);
  const found = mx.map((m) => `MX ${m.priority} ${m.host || "."}`);
  const cfRecords = CF_MX.map((host, i) => ({ type: "MX" as const, name: domain, value: host, priority: [10, 20, 30][i] }));
  const enableSteps = [
    "In the Cloudflare dashboard, open your domain, then Email › Email Routing.",
    "If it says DNS records are missing, choose Add records and enable (or Enable Email Routing). Cloudflare adds the MX records itself.",
    "Or add them by hand on the DNS › Records page:",
  ];
  if (!mx.length || mx.every((m) => !m.host)) {
    return {
      status: "fail",
      summary: mx.length ? "The domain says it accepts no mail (a null MX record), so nothing reaches you." : "No MX records, so mail sent to you has nowhere to go.",
      found,
      fix: { steps: mx.length ? ["Delete the MX record whose value is “.”.", ...enableSteps] : enableSteps, records: mx.length ? cfRecords : cfRecords.map(auto) },
    };
  }
  const others = mx.filter((m) => !CF_MX_RE.test(m.host));
  const cf = mx.filter((m) => CF_MX_RE.test(m.host));
  if (!cf.length) {
    return {
      status: "fail",
      summary: "Mail for this domain goes to another provider, not to Cloudflare Email Routing, so slopmail never sees it.",
      found,
      fix: {
        steps: [DNS_PAGE, `Delete the MX records for ${others.map((m) => m.host).join(", ")}.`, ...enableSteps.slice(0, 2)],
        records: cfRecords,
      },
    };
  }
  if (others.length) {
    const lowest = mx[0]!;
    const firstIsOther = !CF_MX_RE.test(lowest.host);
    return {
      status: firstIsOther ? "fail" : "warn",
      summary: firstIsOther
        ? `Most mail goes to ${lowest.host} (it has the lowest priority number), not to Cloudflare.`
        : `Some senders may deliver to ${others.map((m) => m.host).join(", ")} instead of Cloudflare, and that mail won't reach slopmail.`,
      found,
      fix: { steps: [DNS_PAGE, `Delete the MX records for ${others.map((m) => m.host).join(", ")}. Keep the route*.mx.cloudflare.net ones.`], records: [] },
    };
  }
  const missing = CF_MX.filter((h) => !cf.some((m) => m.host === h));
  if (missing.length) {
    return {
      status: "warn",
      summary: `Mail goes to Cloudflare, but ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} missing, so there's less of a fallback if one server is down.`,
      found,
      fix: { steps: [DNS_PAGE, ADD], records: cfRecords.filter((c) => missing.includes(c.value)).map(auto) },
    };
  }
  return { status: "pass", summary: "Mail for this domain is delivered to Cloudflare Email Routing.", found, fix: null };
}

// ---------- SPF ----------

const isSpf = (t: string) => /^v=spf1(\s|$)/i.test(t.trim());
const spfTerms = (t: string) => t.trim().split(/\s+/).slice(1).filter(Boolean);
const allTerm = (t: string) => /^[+\-~?]?all$/i.test(t);

/** Counts the DNS lookups SPF needs (the limit is 10), following include: and redirect=. */
export async function spfLookups(r: Resolver, record: string, depth = 0, seen = new Set<string>()): Promise<{ count: number; broken: string[] }> {
  let count = 0;
  const broken: string[] = [];
  for (const raw of spfTerms(record)) {
    const t = raw.replace(/^[+\-~?]/, "").toLowerCase();
    const target = /^include:(.+)$/.exec(t)?.[1] ?? /^redirect=(.+)$/.exec(t)?.[1];
    if (target) {
      count++;
      if (depth >= 10 || seen.has(target) || r.queries > 40) continue;
      seen.add(target);
      let inner: string | undefined;
      try {
        inner = (await r.txt(target)).find(isSpf);
      } catch {
        continue; // can't tell; don't call it broken
      }
      if (!inner) {
        broken.push(target);
        continue;
      }
      const sub = await spfLookups(r, inner, depth + 1, seen);
      count += sub.count;
      broken.push(...sub.broken);
    } else if (/^(a|mx|ptr|exists)([:/]|$)/.test(t)) {
      count++;
    }
  }
  return { count, broken };
}

/** The record with Cloudflare's include and a sensible `all` (keeps the rest). */
export function suggestSpf(records: string[]): string {
  const terms: string[] = [];
  let all = "~all";
  for (const rec of records) {
    for (const t of spfTerms(rec)) {
      if (allTerm(t)) {
        if (t.toLowerCase() === "-all") all = "-all";
        continue;
      }
      if (/^redirect=/i.test(t) && records.length > 1) continue;
      if (!terms.some((x) => x.toLowerCase() === t.toLowerCase())) terms.push(t);
    }
  }
  if (!terms.some((t) => t.toLowerCase() === CF_SPF_INCLUDE)) terms.unshift(CF_SPF_INCLUDE);
  if (terms.some((t) => /^redirect=/i.test(t))) return ["v=spf1", ...terms].join(" ");
  return ["v=spf1", ...terms, all].join(" ");
}

async function checkSpf({ r, domain }: Ctx): Promise<Partial_> {
  const spf = (await r.txt(domain)).filter(isSpf);
  const found = spf.map((s) => `TXT ${s}`);
  if (!spf.length) {
    return {
      status: "fail",
      summary: "No SPF record. Receivers can't tell which servers may send as your domain, and Cloudflare Email Routing expects one.",
      found,
      fix: { steps: [DNS_PAGE, ADD], records: [auto({ type: "TXT", name: domain, value: suggestSpf([]) })] },
    };
  }
  if (spf.length > 1) {
    return {
      status: "fail",
      summary: `There are ${spf.length} SPF records. Receivers treat that as an error, so SPF fails for all your mail.`,
      found,
      fix: {
        steps: [DNS_PAGE, "Delete every TXT record that starts with v=spf1 except one, then edit that one to read:"],
        records: [auto({ type: "TXT", name: domain, value: suggestSpf(spf), replaces: spf[0], removes: spf.slice(1) })],
      },
    };
  }
  const rec = spf[0]!;
  const terms = spfTerms(rec).map((t) => t.toLowerCase());
  const all = terms.find(allTerm);
  const problems: { level: "fail" | "warn"; text: string }[] = [];
  if (all === "all" || all === "+all") problems.push({ level: "fail", text: "It ends in +all, which lets any server in the world send as you." });
  else if (all === "?all") problems.push({ level: "warn", text: "It ends in ?all, which tells receivers to ignore SPF failures." });
  else if (!all && !terms.some((t) => t.startsWith("redirect="))) problems.push({ level: "warn", text: "It has no ~all or -all at the end, so mail from other servers isn't flagged." });
  if (!terms.includes(CF_SPF_INCLUDE)) problems.push({ level: "warn", text: "It doesn't include Cloudflare Email Routing (_spf.mx.cloudflare.net), which Email Routing expects." });
  if (terms.some((t) => /^[+\-~?]?ptr/.test(t))) problems.push({ level: "warn", text: "It uses ptr, which is slow and deprecated; some receivers ignore it." });
  const { count, broken } = await spfLookups(r, rec);
  if (count > 10) problems.push({ level: "fail", text: `It needs ${count} DNS lookups; the limit is 10, so SPF fails. Remove includes for services you no longer use.` });
  for (const b of broken) problems.push({ level: "fail", text: `It includes ${b}, which has no SPF record, so SPF fails. Remove include:${b}.` });

  if (!problems.length) return { status: "pass", summary: `One valid SPF record (${count} of 10 DNS lookups).`, found, fix: null };
  const status = problems.some((p) => p.level === "fail") ? "fail" : "warn";
  const suggested = suggestSpf([rec]);
  const fixable = suggested.toLowerCase() !== rec.trim().replace(/\s+/g, " ").toLowerCase();
  return {
    status,
    summary: problems.map((p) => p.text).join(" "),
    found,
    fix: {
      steps: [DNS_PAGE, fixable ? "Edit the TXT record that starts with v=spf1 so it reads:" : "Edit the TXT record that starts with v=spf1 as described above."],
      records: fixable ? [auto({ type: "TXT", name: domain, value: suggested, replaces: rec })] : [],
    },
  };
}

// ---------- DKIM ----------

const RESEND_DKIM = "resend._domainkey";
const rerunCli = (domain: string) => `On a computer with Node.js 20 or later, run npx slopmail@latest ${domain} and choose to set up sending with Resend. It adds Resend's records to Cloudflare for you.`;
const resendDash = "Or copy the records from the Resend dashboard (Domains › your domain) into Cloudflare's DNS › Records page.";

/** RSA key size in bits from a DKIM p= value, or null if it isn't an RSA key we can read. */
export async function rsaBits(p: string): Promise<number | null> {
  try {
    const der = Uint8Array.from(atob(p.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("spki", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, true, ["verify"]);
    return (key.algorithm as RsaHashedKeyAlgorithm).modulusLength ?? null;
  } catch {
    return null;
  }
}

async function checkDkim({ r, domain, sending }: Ctx): Promise<Partial_> {
  const name = `${RESEND_DKIM}.${domain}`;
  const recs = (await r.txt(name)).filter((t) => /(^|;)\s*p=/i.test(t) || /^v=DKIM1/i.test(t));
  const found = recs.map((t) => `TXT ${name} ${t.length > 60 ? `${t.slice(0, 60)}…` : t}`);
  if (!recs.length) {
    if (!sending) {
      return {
        status: "info",
        summary: "Sending isn't set up, so there's no DKIM key yet. You'll need one once you send mail.",
        found,
        fix: { steps: [rerunCli(domain)], records: [] },
      };
    }
    return {
      status: "fail",
      summary: "Resend's DKIM key is missing, so mail you send isn't signed and is likely to land in spam or be rejected.",
      found,
      fix: { steps: [rerunCli(domain), resendDash], records: [] },
    };
  }
  const t = tags(recs[0]!);
  const p = t.get("p") ?? "";
  if (!p) {
    return {
      status: "fail",
      summary: "The DKIM record has an empty key (p=), which means the key was revoked. Signatures will fail.",
      found,
      fix: { steps: [rerunCli(domain), resendDash], records: [] },
    };
  }
  const k = (t.get("k") ?? "rsa").toLowerCase();
  if (k === "rsa") {
    const bits = await rsaBits(p);
    if (bits === null) {
      return {
        status: "fail",
        summary: "The DKIM key can't be read (the p= value is damaged), so signatures will fail. A long key is often cut when pasted.",
        found,
        fix: { steps: [resendDash, rerunCli(domain)], records: [] },
      };
    }
    if (bits < 1024) {
      return {
        status: "fail",
        summary: `The DKIM key is only ${bits} bits. Gmail and others ignore keys under 1024 bits.`,
        found,
        fix: { steps: [resendDash], records: [] },
      };
    }
    return { status: "pass", summary: `Resend's DKIM key is published (${bits}-bit RSA), so mail you send is signed for ${domain}.`, found, fix: null };
  }
  return { status: "pass", summary: `Resend's DKIM key is published (${k}).`, found, fix: null };
}

// ---------- DMARC ----------

export interface Dmarc {
  record: string | null;
  policy: string | null;
  pct: number;
  count: number;
}

async function readDmarc(r: Resolver, domain: string): Promise<Dmarc> {
  const recs = (await r.txt(`_dmarc.${domain}`)).filter((t) => /^v=DMARC1\s*(;|$)/i.test(t.trim()));
  const record = recs[0] ?? null;
  const t = record ? tags(record) : new Map<string, string>();
  const pct = Number(t.get("pct") ?? "100");
  return { record, policy: t.get("p")?.toLowerCase() ?? null, pct: Number.isFinite(pct) ? pct : 100, count: recs.length };
}

/** The record with `p=` (and `pct=100`) set, keeping the other tags. */
export function withPolicy(record: string, policy: string): string {
  const parts = record.split(";").map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  let hasP = false;
  for (const part of parts) {
    const k = part.split("=")[0]!.trim().toLowerCase();
    if (k === "p") {
      out.push(`p=${policy}`);
      hasP = true;
    } else if (k === "pct") continue;
    else out.push(part);
  }
  if (!hasP) out.splice(1, 0, `p=${policy}`);
  return out.join("; ");
}

async function checkDmarc(ctx: Ctx, dkimOk: boolean): Promise<Partial_> {
  const { r, domain } = ctx;
  const d = await readDmarc(r, domain);
  const name = `_dmarc.${domain}`;
  const found = (await r.txt(name)).map((t) => `TXT ${name} ${t}`);
  const rua = `rua=mailto:dmarc-reports@${domain}`;
  if (!d.record) {
    const policy = dkimOk ? "quarantine" : "none";
    return {
      status: "fail",
      summary: "No DMARC record. Gmail and Yahoo require one from bulk senders and treat mail without it with suspicion; it also lets anyone spoof your domain.",
      found,
      fix: {
        steps: [
          DNS_PAGE,
          ADD,
          dkimOk
            ? "p=quarantine tells receivers to send mail that fails checks to spam. The reports go to dmarc-reports@ at your domain, so they arrive in slopmail."
            : "Start with p=none (monitor only) until DKIM passes above, then change it to p=quarantine. Reports go to dmarc-reports@ at your domain, so they arrive in slopmail.",
        ],
        records: [auto({ type: "TXT", name, value: `v=DMARC1; p=${policy}; ${rua}` })],
      },
    };
  }
  if (d.count > 1) {
    return {
      status: "fail",
      summary: `There are ${d.count} DMARC records. Receivers ignore DMARC when there's more than one.`,
      found,
      fix: { steps: [DNS_PAGE, `Delete all but one TXT record named ${name}.`], records: [] },
    };
  }
  if (!d.policy || !["none", "quarantine", "reject"].includes(d.policy)) {
    return {
      status: "fail",
      summary: "The DMARC record has no valid policy (p=none, quarantine or reject), so receivers ignore it.",
      found,
      fix: { steps: [DNS_PAGE, "Edit the record so it reads:"], records: [auto({ type: "TXT", name, value: withPolicy(d.record, dkimOk ? "quarantine" : "none"), replaces: d.record })] },
    };
  }
  if (d.policy === "none") {
    return {
      status: "warn",
      summary: "DMARC is in monitor-only mode (p=none): mail that fakes your domain is still delivered, and BIMI logos won't show.",
      found,
      fix: {
        steps: [
          ...(dkimOk ? [] : ["First make sure the DKIM check above passes, or your own mail could go to spam."]),
          DNS_PAGE,
          "Edit the TXT record so it reads:",
          "Once you're happy nothing legitimate is caught, you can go further with p=reject.",
        ],
        records: [auto({ type: "TXT", name, value: withPolicy(d.record, "quarantine"), replaces: d.record })],
      },
    };
  }
  if (d.pct < 100) {
    return {
      status: "warn",
      summary: `The policy only applies to ${d.pct}% of failing mail (pct=${d.pct}).`,
      found,
      fix: { steps: [DNS_PAGE, "Edit the record to remove pct= so it applies to all mail:"], records: [auto({ type: "TXT", name, value: withPolicy(d.record, d.policy), replaces: d.record })] },
    };
  }
  return { status: "pass", summary: `DMARC is enforced (p=${d.policy}): mail that fakes your domain is ${d.policy === "reject" ? "rejected" : "sent to spam"}.`, found, fix: null };
}

// ---------- Resend return path (send.<domain>) ----------

async function checkReturnPath({ r, domain, sending }: Ctx): Promise<Partial_> {
  const name = `send.${domain}`;
  const [mx, txt] = await Promise.all([r.mx(name), r.txt(name)]);
  const found = [...mx.map((m) => `MX ${name} ${m.priority} ${m.host}`), ...txt.filter(isSpf).map((t) => `TXT ${name} ${t}`)];
  const sesMx = mx.find((m) => /^feedback-smtp\.[a-z0-9-]+\.amazonses\.com$/.test(m.host));
  const spfOk = txt.filter(isSpf).some((t) => /include:amazonses\.com/i.test(t));
  if (!sending && !sesMx && !spfOk) {
    return { status: "info", summary: "Sending isn't set up, so there's no return path yet.", found, fix: { steps: [rerunCli(domain)], records: [] } };
  }
  if (sesMx && spfOk) return { status: "pass", summary: `Bounces come back through ${name}, and SPF passes for mail Resend sends.`, found, fix: null };
  const region = /^feedback-smtp\.([a-z0-9-]+)\.amazonses/.exec(sesMx?.host ?? "")?.[1] ?? "us-east-1";
  const records: RecordFix[] = [];
  if (!sesMx) records.push({ type: "MX", name, value: `feedback-smtp.${region}.amazonses.com`, priority: 10, auto: true });
  // A different SPF record there would make two; the button only adds one where there is none.
  if (!spfOk) records.push({ type: "TXT", name, value: "v=spf1 include:amazonses.com ~all", auto: !txt.some(isSpf) });
  return {
    status: "fail",
    summary: `Resend's ${[!sesMx && "MX", !spfOk && "SPF"].filter(Boolean).join(" and ")} record${!sesMx && !spfOk ? "s are" : " is"} missing on ${name}, so SPF won't pass for mail you send and bounces are lost.`,
    found,
    fix: {
      steps: [
        rerunCli(domain),
        `Or add ${records.length > 1 ? "these" : "this"} on Cloudflare's DNS › Records page${sesMx ? "" : ` (the region in the MX value must match the one the Resend dashboard shows; ${region} is the default)`}:`,
      ],
      records,
    },
  };
}

// ---------- DNSSEC ----------

async function checkDnssec({ r, domain }: Ctx): Promise<Partial_> {
  const res = await r.query(domain, "SOA");
  if (res.ad) return { status: "pass", summary: "DNS answers for your domain are signed, so they can't be forged on the way.", found: [], fix: null };
  return {
    status: "info",
    summary: "DNSSEC is off. It's optional, but it stops attackers forging your MX and other records.",
    found: [],
    fix: {
      steps: [
        "In the Cloudflare dashboard, open your domain, then DNS › Settings, and choose Enable DNSSEC.",
        "If your domain is registered with Cloudflare, that's all. Otherwise Cloudflare shows a DS record: add it at your registrar.",
      ],
      records: [],
    },
  };
}

// ---------- MTA-STS ----------

const POLICY_TIMEOUT_MS = 4000;

export function mtaStsPolicy(): string {
  return ["version: STSv1", "mode: enforce", ...CF_MX.map((h) => `mx: ${h}`), "max_age: 604800"].join("\n");
}

function mtaStsWorker(): string {
  return `export default {
  fetch: () => new Response(\`${mtaStsPolicy()}\\n\`, { headers: { "content-type": "text/plain" } }),
};`;
}

function mtaStsSteps(domain: string): Step[] {
  return [
    `MTA-STS needs a small web page at https://mta-sts.${domain}/.well-known/mta-sts.txt. The simplest home for it is a Cloudflare Worker.`,
    "In the Cloudflare dashboard, go to Compute (Workers) › Create › Start with Hello World, name it mta-sts, then Edit code and replace it with:",
    { code: mtaStsWorker() },
    `Deploy, then in the Worker's Settings › Domains & Routes, add the custom domain mta-sts.${domain}.`,
    "Then add this TXT record on the DNS › Records page. Change the id (any letters and digits) whenever you change the policy:",
  ];
}

async function fetchPolicy(fetchImpl: Fetch, domain: string): Promise<string | null> {
  try {
    const res = await fetchImpl(`https://mta-sts.${domain}/.well-known/mta-sts.txt`, { signal: AbortSignal.timeout(POLICY_TIMEOUT_MS), redirect: "manual" });
    if (!res.ok) return null;
    return (await res.text()).slice(0, 10_000);
  } catch {
    return null;
  }
}

export function policyCovers(policy: string, hosts: string[]): string[] {
  const patterns = [...policy.matchAll(/^\s*mx:\s*(\S+)\s*$/gim)].map((m) => m[1]!.toLowerCase().replace(/\.$/, ""));
  const match = (h: string) => patterns.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && !h.slice(0, -p.length + 1).includes(".") : h === p));
  return hosts.filter((h) => !match(h));
}

async function checkMtaSts({ r, domain, fetch: f }: Ctx): Promise<Partial_> {
  const name = `_mta-sts.${domain}`;
  const recs = (await r.txt(name)).filter((t) => /^v=STSv1/i.test(t.trim()));
  const found = recs.map((t) => `TXT ${name} ${t}`);
  const id = new Date().toISOString().slice(0, 10).replace(/-/g, "") + "01";
  const txt: RecordFix = { type: "TXT", name, value: `v=STSv1; id=${id}` };
  if (!recs.length) {
    return {
      status: "info",
      summary: "MTA-STS isn't set up. It's optional: it makes other servers use an encrypted, verified connection when they deliver to you.",
      found,
      fix: { steps: mtaStsSteps(domain), records: [txt] },
    };
  }
  if (recs.length > 1 || !tags(recs[0]!).get("id")) {
    return {
      status: "fail",
      summary: recs.length > 1 ? "There's more than one MTA-STS record, so senders ignore it." : "The MTA-STS record has no id=, so senders ignore it.",
      found,
      fix: { steps: [DNS_PAGE, `Keep one TXT record named ${name}, reading:`], records: [{ ...txt, replaces: recs[0] }] },
    };
  }
  const policy = await fetchPolicy(f, domain);
  if (!policy || !/^\s*version:\s*STSv1\s*$/im.test(policy)) {
    return {
      status: "fail",
      summary: `The MTA-STS record is there, but the policy at https://mta-sts.${domain}/.well-known/mta-sts.txt ${policy ? "isn't valid" : "can't be loaded"}.`,
      found,
      fix: { steps: mtaStsSteps(domain).slice(0, 4), records: [] },
    };
  }
  found.push(...policy.trim().split(/\r?\n/).map((l) => `policy: ${l.trim()}`));
  const mode = /^\s*mode:\s*(\S+)/im.exec(policy)?.[1]?.toLowerCase();
  const hosts = (await r.mx(domain)).map((m) => m.host).filter(Boolean);
  const uncovered = policyCovers(policy, hosts);
  if (uncovered.length && mode === "enforce") {
    return {
      status: "fail",
      summary: `The policy is enforced but doesn't list ${uncovered.join(", ")}, so senders that honour it will refuse to deliver there.`,
      found,
      fix: { steps: ["Change the policy file to:", { code: mtaStsPolicy() }, "Then change the id= in the TXT record so senders reload it."], records: [] },
    };
  }
  if (mode !== "enforce") {
    return {
      status: "warn",
      summary: mode === "testing" ? "MTA-STS is in testing mode: failures are only reported, not prevented." : "MTA-STS is turned off (mode: none).",
      found,
      fix: { steps: ["Once TLS reports show no problems, change the policy file to:", { code: mtaStsPolicy() }, "Then change the id= in the TXT record so senders reload it."], records: [] },
    };
  }
  return { status: "pass", summary: "MTA-STS is enforced: other servers must use verified encryption to deliver to you.", found, fix: null };
}

// ---------- TLS-RPT ----------

async function checkTlsRpt({ r, domain }: Ctx, mtaSts: boolean): Promise<Partial_> {
  const name = `_smtp._tls.${domain}`;
  const recs = (await r.txt(name)).filter((t) => /^v=TLSRPTv1/i.test(t.trim()));
  const found = recs.map((t) => `TXT ${name} ${t}`);
  const rec: RecordFix = { type: "TXT", name, value: `v=TLSRPTv1; rua=mailto:tls-reports@${domain}`, auto: true };
  const steps = [DNS_PAGE, ADD, "Reports go to tls-reports@ at your domain, so they arrive in slopmail."];
  if (!recs.length) {
    return {
      status: mtaSts ? "warn" : "info",
      summary: mtaSts
        ? "MTA-STS is on but TLS reporting isn't, so you won't hear about servers that fail to deliver securely."
        : "TLS reporting isn't set up. It's optional: senders email you a daily report of encryption problems delivering to you.",
      found,
      fix: { steps, records: [rec] },
    };
  }
  const rua = tags(recs[0]!).get("rua") ?? "";
  if (recs.length > 1 || !/^(mailto:|https:)/i.test(rua)) {
    return {
      status: "warn",
      summary: recs.length > 1 ? "There's more than one TLS-RPT record, so senders ignore it." : "The TLS-RPT record has no valid rua= address, so no reports are sent.",
      found,
      fix: { steps: [DNS_PAGE, `Keep one TXT record named ${name}, reading:`], records: [{ ...rec, replaces: recs[0] }] },
    };
  }
  return { status: "pass", summary: `TLS reports are sent to ${rua.replace(/^mailto:/i, "")}.`, found, fix: null };
}

// ---------- BIMI ----------

async function checkBimi({ r, domain, fetch: f }: Ctx, dmarc: Dmarc): Promise<Partial_> {
  const name = `default._bimi.${domain}`;
  const recs = (await r.txt(name)).filter((t) => /^v=BIMI1/i.test(t.trim()));
  const found = recs.map((t) => `TXT ${name} ${t}`);
  const enforced = (dmarc.policy === "quarantine" || dmarc.policy === "reject") && dmarc.pct >= 100;
  const steps = [
    "Make a square SVG of your logo in the SVG Tiny PS format (most design tools can export it; search “BIMI SVG converter”) and host it on an https URL.",
    DNS_PAGE,
    ADD,
    "Gmail and Apple Mail only show the logo with a mark certificate (VMC or CMC) from a certificate authority, added as a=; other providers such as Yahoo and Fastmail show it without one.",
  ];
  if (!recs.length) {
    return {
      status: "info",
      summary: enforced
        ? "BIMI isn't set up. It's optional: it shows your logo next to your mail in inboxes that support it."
        : "BIMI isn't set up. It's optional, and needs DMARC enforced (p=quarantine or reject) first.",
      found,
      fix: { steps, records: [{ type: "TXT", name, value: `v=BIMI1; l=https://${domain}/logo.svg` }] },
    };
  }
  const t = tags(recs[0]!);
  const l = t.get("l") ?? "";
  const problems: string[] = [];
  if (!enforced) problems.push("DMARC isn't enforced (it must be p=quarantine or reject, at 100%), so inboxes won't show the logo.");
  if (!/^https:\/\//i.test(l)) problems.push("The logo (l=) must be an https URL.");
  else {
    let ok = false;
    try {
      const res = await f(l, { signal: AbortSignal.timeout(POLICY_TIMEOUT_MS) });
      const head = res.ok ? (await res.text()).slice(0, 2048).trimStart().toLowerCase() : "";
      ok = head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
    } catch {
      ok = false;
    }
    if (!ok) problems.push(`The logo at ${l} can't be loaded or isn't an SVG.`);
  }
  if (problems.length) return { status: "warn", summary: problems.join(" "), found, fix: { steps: enforced ? steps : ["Fix DMARC above first.", ...steps], records: [] } };
  return {
    status: "pass",
    summary: t.get("a") ? "Your logo is published with a mark certificate." : "Your logo is published. Gmail and Apple Mail also need a mark certificate (a=) to show it.",
    found,
    fix: null,
  };
}

// ---------- report ----------

const META: Record<DomainCheck["id"], { label: string; about: string }> = {
  mx: { label: "MX", about: "Where other servers deliver mail for your domain." },
  spf: { label: "SPF", about: "Which servers may send mail as your domain." },
  dkim: { label: "DKIM", about: "A signature on mail you send, proving it came from you and wasn't changed." },
  dmarc: { label: "DMARC", about: "What receivers should do with mail that fails SPF and DKIM." },
  return_path: { label: "Return path", about: "Resend's bounce address (send.your domain), so SPF passes for mail you send." },
  dnssec: { label: "DNSSEC", about: "Signs your DNS so records can't be forged." },
  mta_sts: { label: "MTA-STS", about: "Makes servers use verified encryption when delivering to you." },
  tls_rpt: { label: "TLS-RPT", about: "Daily reports of encryption problems delivering to you." },
  bimi: { label: "BIMI", about: "Shows your logo next to your mail in supporting inboxes." },
};

async function guardCheck(id: DomainCheck["id"], run: () => Promise<Partial_>, canFix: boolean): Promise<DomainCheck> {
  let result: Partial_;
  try {
    result = await run();
  } catch (e) {
    result = {
      status: "warn",
      summary: e instanceof DnsError ? `Couldn't check: ${e.message}. Try again in a moment.` : "Couldn't check this right now. Try again in a moment.",
      found: [],
      fix: null,
    };
  }
  const autoFix = canFix && result.status !== "pass" && Boolean(result.fix?.records.length) && result.fix!.records.every((r) => r.auto);
  return { id, ...META[id], ...result, autoFix };
}

export interface DomainEnv {
  DOMAIN: string;
  RESEND_API_KEY?: string;
  CF_DNS_TOKEN?: string;
  CF_ZONE_ID?: string;
}

export async function domainReport(env: DomainEnv, deps: DomainDeps): Promise<DomainReport> {
  const domain = env.DOMAIN.toLowerCase().replace(/\.$/, "");
  const canFix = Boolean(env.CF_DNS_TOKEN && env.CF_ZONE_ID);
  const guard = (id: DomainCheck["id"], run: () => Promise<Partial_>) => guardCheck(id, run, canFix);
  const ctx: Ctx = { r: new Resolver(deps.fetch), domain, sending: Boolean(env.RESEND_API_KEY), fetch: deps.fetch };
  const [mx, spf, dkim, returnPath, dnssec, mtaSts] = await Promise.all([
    guard("mx", () => checkMx(ctx)),
    guard("spf", () => checkSpf(ctx)),
    guard("dkim", () => checkDkim(ctx)),
    guard("return_path", () => checkReturnPath(ctx)),
    guard("dnssec", () => checkDnssec(ctx)),
    guard("mta_sts", () => checkMtaSts(ctx)),
  ]);
  let dmarcInfo: Dmarc = { record: null, policy: null, pct: 100, count: 0 };
  const [dmarc, tlsRpt] = await Promise.all([
    guard("dmarc", async () => {
      dmarcInfo = await readDmarc(ctx.r, domain);
      return checkDmarc(ctx, dkim.status === "pass");
    }),
    guard("tls_rpt", () => checkTlsRpt(ctx, mtaSts.status !== "info")),
  ]);
  const bimi = await guard("bimi", () => checkBimi(ctx, dmarcInfo));
  return { domain, sendingEnabled: ctx.sending, canFix, checkedAt: deps.now, checks: [mx, spf, dkim, dmarc, returnPath, dnssec, mtaSts, tlsRpt, bimi] };
}
