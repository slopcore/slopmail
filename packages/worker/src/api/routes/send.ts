import { Hono } from "hono";
import type { AppEnv } from "../app";
import type { Env } from "../../env";
import { hmacSign, hmacVerify } from "../../util/crypto";
import { newId } from "../../util/ids";
import { bumpMailboxRevStmt } from "../rev";
import { getExecutionCtx, notifyHub } from "../../live/hub";

export const sendRoutes = new Hono<AppEnv>();

const MAX_UPLOAD = 40 * 1024 * 1024;
const MAX_TOTAL = Math.floor(MAX_UPLOAD / 1.37);
const URL_TTL_S = 15 * 60;
const MAX_REFS = 20;
const FTS_BODY_MAX = 64 * 1024;
const MAX_UPLOAD_IDS = 19; // 19 attachments + the signed-URL fetches stay inside the Free plan's 50-subrequest limit
const MAX_RECIPIENTS = 50;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export interface SentManifest {
  v: 1;
  id: string;
  messageId: string;
  date: number;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  html: string | null;
  inReplyTo: string | null;
  references: string[];
  attachments: { uploadId: string; filename: string; contentType: string; size: number }[];
}

/** Signed, 15-minute, multi-use fetch URL that Resend downloads an attachment from. */
export async function signUploadUrl(env: Env, uploadId: string, now: number): Promise<string> {
  const exp = Math.floor(now / 1000) + URL_TTL_S;
  const sig = await hmacSign(env.SESSION_SECRET, `${uploadId}.${exp}`);
  return `https://${env.HOSTNAME}/api/uploads/${uploadId}/${exp}/${sig}`;
}

const bad = (c: { json: (b: unknown, s: 400) => Response }) => c.json({ error: "bad_request" }, 400);

sendRoutes.put("/uploads", async (c) => {
  const rawName = c.req.header("X-Filename");
  let filename = "";
  try {
    filename = rawName ? decodeURIComponent(rawName) : "";
  } catch {
    return bad(c);
  }
  if (!filename.trim() || /[\r\n]/.test(filename)) return bad(c);
  const lenH = c.req.header("Content-Length");
  if (lenH === undefined || !/^\d+$/.test(lenH)) return c.json({ error: "length_required" }, 411);
  const size = Number(lenH);
  if (size > MAX_UPLOAD) return c.json({ error: "too_large" }, 413);
  const body = c.req.raw.body;
  if (!body) return bad(c);

  const id = newId();
  const contentType = c.req.header("Content-Type") ?? "application/octet-stream";
  // R2 needs a known length for a stream; FixedLengthStream supplies it without buffering.
  const fixed = new FixedLengthStream(size);
  void body.pipeTo(fixed.writable).catch(() => {});
  await c.env.MAIL.put(`uploads/${id}`, fixed.readable, { httpMetadata: { contentType } });
  await c.env.DB.prepare("INSERT INTO uploads (id, filename, content_type, size, created_at, message_id) VALUES (?, ?, ?, ?, ?, NULL)")
    .bind(id, filename, contentType, size, Date.now())
    .run();
  return c.json({ id, filename, size });
});

/** RFC 5987 percent-encoding: encodeURIComponent leaves '()* alone, which are not attr-chars. */
const rfc5987 = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

async function streamUpload(env: Env, id: string): Promise<Response | null> {
  const row = await env.DB.prepare("SELECT filename, content_type FROM uploads WHERE id = ?")
    .bind(id)
    .first<{ filename: string; content_type: string }>();
  if (!row) return null;
  const obj = await env.MAIL.get(`uploads/${id}`);
  if (!obj) return null;
  return new Response(obj.body, {
    headers: {
      "Content-Type": row.content_type,
      "Content-Length": String(obj.size),
      "Content-Disposition": `attachment; filename*=UTF-8''${rfc5987(row.filename)}`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// Session-authenticated download (single path segment, so requireSession covers it) for the owner to fetch a sent message's attachments.
sendRoutes.get("/uploads/:id", async (c) => (await streamUpload(c.env, c.req.param("id"))) ?? c.json({ error: "not_found" }, 404));

// Public, HMAC-signed, expiring: this is the URL Resend downloads attachments from.
sendRoutes.get("/uploads/:id/:exp/:sig", async (c) => {
  const { id, exp, sig } = c.req.param();
  const forbidden = () => c.json({ error: "forbidden" }, 403);
  if (!/^\d+$/.test(exp) || Number(exp) < Math.floor(Date.now() / 1000)) return forbidden();
  if (!(await hmacVerify(c.env.SESSION_SECRET, `${id}.${exp}`, sig))) return forbidden();
  return (await streamUpload(c.env, id)) ?? forbidden();
});

const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const validAddr = (s: string) => s.includes("@") && !/[\r\n]/.test(s);

sendRoutes.post("/send", async (c) => {
  const env = c.env;
  if (!env.RESEND_API_KEY) return c.json({ error: "sending_disabled" }, 409);
  let b: Record<string, unknown>;
  try {
    const j = await c.req.json();
    if (!j || typeof j !== "object" || Array.isArray(j)) return bad(c);
    b = j as Record<string, unknown>;
  } catch {
    return bad(c);
  }
  const to = b.to ?? [];
  const cc = b.cc ?? [];
  const bcc = b.bcc ?? [];
  const uploadIds = b.uploadIds ?? [];
  if (
    typeof b.fromLocal !== "string" || !/^[a-z0-9._+-]{1,64}$/i.test(b.fromLocal) ||
    typeof b.subject !== "string" || typeof b.text !== "string" ||
    (b.fromName !== undefined && typeof b.fromName !== "string") ||
    (b.html !== undefined && typeof b.html !== "string") ||
    (b.replyToMessageId !== undefined && typeof b.replyToMessageId !== "string") ||
    (b.clientId !== undefined && (typeof b.clientId !== "string" || !ULID_RE.test(b.clientId))) ||
    !isStrList(to) || !isStrList(cc) || !isStrList(bcc) || !isStrList(uploadIds)
  ) {
    return bad(c);
  }
  const fromName = b.fromName?.toString() || "";
  if (/[\r\n]/.test(b.subject) || /[\r\n]/.test(fromName)) return bad(c);
  if (to.length + cc.length + bcc.length === 0 || to.length + cc.length + bcc.length > MAX_RECIPIENTS) return bad(c);
  if (![...to, ...cc, ...bcc].every(validAddr)) return bad(c);
  if (new Set(uploadIds).size > MAX_UPLOAD_IDS) return bad(c);

  // Client retry: a message with this id is already stored, so Resend has it too. Answer without sending again.
  const clientId = b.clientId as string | undefined;
  if (clientId) {
    const existing = await env.DB.prepare("SELECT thread_id FROM messages WHERE id = ?").bind(clientId).first<{ thread_id: string }>();
    if (existing) return c.json({ id: clientId, threadId: existing.thread_id, stored: true });
  }

  const ids = [...new Set(uploadIds)];
  let uploads: { id: string; filename: string; content_type: string; size: number; message_id: string | null }[] = [];
  if (ids.length > 0) {
    uploads = (
      await env.DB.prepare(`SELECT id, filename, content_type, size, message_id FROM uploads WHERE id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids)
        .all<(typeof uploads)[number]>()
    ).results;
    if (uploads.length !== ids.length || uploads.some((u) => u.message_id !== null)) return bad(c);
    if (uploads.reduce((n, u) => n + u.size, 0) > MAX_TOTAL) return bad(c);
  }

  let inReplyTo: string | null = null;
  let references: string[] = [];
  let threadId: string | null = null;
  if (b.replyToMessageId) {
    const orig = await env.DB.prepare("SELECT message_id, in_reply_to, thread_id FROM messages WHERE id = ?")
      .bind(b.replyToMessageId)
      .first<{ message_id: string | null; in_reply_to: string | null; thread_id: string }>();
    if (!orig) return c.json({ error: "not_found" }, 404);
    inReplyTo = orig.message_id;
    references = [...new Set([orig.in_reply_to, orig.message_id].filter((x): x is string => !!x))].slice(0, MAX_REFS);
    threadId = orig.thread_id;
  }

  const now = Date.now();
  const id = clientId ?? newId();
  const messageId = `${id}@${env.DOMAIN}`;
  const local = b.fromLocal.toLowerCase();
  const fromAddr = `${local}@${env.DOMAIN}`;
  const from = fromName ? `${fromName} <${fromAddr}>` : fromAddr;

  const headers: Record<string, string> = { "Message-ID": `<${messageId}>` };
  if (inReplyTo) headers["In-Reply-To"] = `<${inReplyTo}>`;
  if (references.length > 0) headers["References"] = references.map((r) => `<${r}>`).join(" ");
  const payload: Record<string, unknown> = { from, to, subject: b.subject, text: b.text, headers };
  if (cc.length) payload.cc = cc;
  if (bcc.length) payload.bcc = bcc;
  if (b.html) payload.html = b.html;
  if (uploads.length) {
    payload.attachments = await Promise.all(uploads.map(async (u) => ({ filename: u.filename, path: await signUploadUrl(env, u.id, now) })));
  }

  if (!threadId) threadId = newId();
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": id },
    body: JSON.stringify(payload),
  });
  if (!r.ok) {
    let message = "";
    let raw = "";
    try {
      raw = await r.text();
      const j = JSON.parse(raw) as { message?: unknown };
      if (typeof j.message === "string") message = j.message;
    } catch {
      // non-JSON error body
    }
    // A retry that replays our Idempotency-Key may be answered with 409 (e.g. the payload differs because the signed
    // attachment URLs were re-signed). Resend already has the mail, so that is success: store it.
    const replay = r.status === 409 && /idempoten/i.test(`${raw} ${message}`);
    if (!replay) return c.json({ error: "resend", status: r.status, message }, 502);
  }

  // Resend has accepted the mail from here on. Never report failure for a send that happened: if recording it fails,
  // answer 200 with stored:false so the client does not blindly resend (a retry with the same clientId is idempotent upstream).
  try {
  const manifest: SentManifest = {
    v: 1, id, messageId, date: now, from, to, cc, bcc, subject: b.subject, text: b.text,
    html: typeof b.html === "string" ? b.html : null,
    inReplyTo, references,
    attachments: uploads.map((u) => ({ uploadId: u.id, filename: u.filename, contentType: u.content_type, size: u.size })),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  const key = `sent/${id}.json`;
  await env.MAIL.put(key, bytes, { httpMetadata: { contentType: "application/vnd.slopmail.sent+json" } });

  const stmts = [
    env.DB.prepare(
      `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, from_name, to_addrs, cc_addrs, subject, snippet,
        message_id, in_reply_to, thread_id, recipient_local, read, in_inbox, archived, has_attachments, auth_results)
       VALUES (?, (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages), ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0, 0, ?, NULL)`,
    ).bind(
      id, key, now, bytes.byteLength, fromAddr, fromName || null, JSON.stringify(to), JSON.stringify(cc),
      b.subject, b.text.slice(0, 200), messageId, inReplyTo, threadId, uploads.length ? 1 : 0,
    ),
    env.DB.prepare(
      "INSERT INTO messages_fts (rowid, message_id, from_text, to_text, subject, body) VALUES ((SELECT fts_rowid FROM messages WHERE id = ?1), ?1, ?2, ?3, ?4, ?5)",
    ).bind(
      id, `${fromName} ${fromAddr}`.trim(), [...to, ...cc].join(" "), b.subject, b.text.slice(0, FTS_BODY_MAX),
    ),
  ];
  // Everyone we have written to (to, cc, bcc) is a known correspondent for the spam filter. At most MAX_RECIPIENTS
  // single-parameter statements, so D1's 100-parameter limit never applies.
  for (const addr of new Set([...to, ...cc, ...bcc].map((a) => a.toLowerCase()))) {
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO sent_recipients (address) VALUES (?)").bind(addr));
  }
  if (uploads.length) {
    stmts.push(
      env.DB.prepare(`UPDATE uploads SET message_id = ? WHERE id IN (${uploads.map(() => "?").join(",")})`).bind(id, ...uploads.map((u) => u.id)),
    );
  }
  stmts.push(bumpMailboxRevStmt(env.DB));
  await env.DB.batch(stmts);
  notifyHub(env, getExecutionCtx(c));
  } catch (e) {
    console.error("send: mail accepted by Resend but not stored", e instanceof Error ? e.message : String(e));
    return c.json({ id, threadId, stored: false });
  }
  return c.json({ id, threadId, stored: true });
});
