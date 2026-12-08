import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CfClient } from "../cf/client.js";
import { d1Query, r2Get, r2List } from "../cf/storage.js";
import type { Install } from "../cf/workers.js";
import type { Deps } from "./install.js";
import { sanitizeError } from "./shared.js";

const D1_PAGE_SIZE = 500;

interface SentAttachmentMeta {
  uploadId: string;
  filename: string;
  contentType: string;
  size: number;
}

interface SentManifest {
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
  attachments: SentAttachmentMeta[];
}

interface MessageRow {
  id: string;
  direction: string;
  thread_id: string;
  read: number;
  archived: number;
  trashed_at: number | null;
  recipient_local: string | null;
}

interface TagRow {
  id: string;
  name: string;
  color: string | null;
}

interface MessageTagRow {
  message_id: string;
  tag_id: string;
}

interface AddressRow {
  local_part: string;
  first_seen: number;
  reviewed: number;
  action: string;
  tag_id: string | null;
  skip_inbox: number;
  dropped_count: number;
  message_count: number;
}

export function defaultExportDir(domain: string, nowMs: number): string {
  const date = new Date(nowMs).toISOString().slice(0, 10);
  return `./slopmail-export-${domain}-${date}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeHeaderWord(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/[^\x20-\x7e]/.test(clean)) {
    return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
  }
  return clean;
}

function formatMessageId(id: string): string {
  const clean = sanitizeHeaderValue(id);
  if (clean.startsWith("<") && clean.endsWith(">")) {
    return clean;
  }
  return `<${clean}>`;
}

function wrapBase64(bytes: Uint8Array): string {
  const b64 = Buffer.from(bytes).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

function escapeParam(value: string): string {
  return sanitizeHeaderValue(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildSentEml(
  manifest: SentManifest,
  attachments: { meta: SentAttachmentMeta; bytes: Uint8Array }[],
): Uint8Array {
  const headers: string[] = [
    `From: ${sanitizeHeaderValue(manifest.from)}`,
  ];

  if (Array.isArray(manifest.to) && manifest.to.length > 0) {
    headers.push(`To: ${manifest.to.map(sanitizeHeaderValue).join(", ")}`);
  }
  if (Array.isArray(manifest.cc) && manifest.cc.length > 0) {
    headers.push(`Cc: ${manifest.cc.map(sanitizeHeaderValue).join(", ")}`);
  }
  headers.push(`Subject: ${encodeHeaderWord(manifest.subject ?? "")}`);
  headers.push(`Date: ${new Date(manifest.date).toUTCString()}`);
  if (manifest.messageId) {
    headers.push(`Message-ID: ${formatMessageId(manifest.messageId)}`);
  }
  if (manifest.inReplyTo) {
    headers.push(`In-Reply-To: ${formatMessageId(manifest.inReplyTo)}`);
  }
  if (Array.isArray(manifest.references) && manifest.references.length > 0) {
    headers.push(`References: ${manifest.references.map(formatMessageId).join(" ")}`);
  }
  headers.push("MIME-Version: 1.0");

  const textBody = wrapBase64(Buffer.from(manifest.text ?? "", "utf8"));

  if (attachments.length === 0) {
    headers.push("Content-Type: text/plain; charset=utf-8");
    headers.push("Content-Transfer-Encoding: base64");
    const raw = `${headers.join("\r\n")}\r\n\r\n${textBody}\r\n`;
    return new TextEncoder().encode(raw);
  }

  const safeId = (manifest.id || "part").replace(/[^a-zA-Z0-9_-]/g, "");
  const boundary = `slopmail-${safeId}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const parts: string[] = [
    [
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      textBody,
    ].join("\r\n"),
  ];

  for (const { meta, bytes } of attachments) {
    const contentType = sanitizeHeaderValue(meta.contentType || "application/octet-stream");
    const filename = escapeParam(meta.filename || "attachment");
    parts.push(
      [
        `--${boundary}`,
        `Content-Type: ${contentType}; name="${filename}"`,
        `Content-Disposition: attachment; filename="${filename}"`,
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(bytes),
      ].join("\r\n"),
    );
  }

  const raw = `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n--${boundary}--\r\n`;
  return new TextEncoder().encode(raw);
}

async function queryAllPaged<T>(
  cf: CfClient,
  dbId: string,
  baseSql: string,
): Promise<T[]> {
  const rows: T[] = [];
  let offset = 0;

  while (true) {
    const page = await d1Query<T>(cf, dbId, `${baseSql} LIMIT ? OFFSET ?`, [
      D1_PAGE_SIZE,
      offset,
    ]);
    rows.push(...page);
    if (page.length < D1_PAGE_SIZE) {
      break;
    }
    offset += D1_PAGE_SIZE;
  }

  return rows;
}

async function isDirNonEmpty(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir);
    return entries.length > 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

export async function exportInstall(
  deps: Deps,
  install: Install,
  dir?: string,
): Promise<{ messages: number; bytes: number }> {
  let targetDir = dir;
  if (!targetDir) {
    const fallback = defaultExportDir(install.domain, deps.now());
    const entered = await deps.ui.text("Export directory:", { initial: fallback });
    if (deps.ui.cancelled(entered)) {
      return { messages: 0, bytes: 0 };
    }
    targetDir = entered.trim() || fallback;
  }

  if (await isDirNonEmpty(targetDir)) {
    const proceed = await deps.ui.confirm(
      `Directory "${targetDir}" is not empty. Export into it anyway?`,
      false,
    );
    if (deps.ui.cancelled(proceed) || !proceed) {
      deps.ui.note(`Export cancelled — "${targetDir}" is not empty.`, "Export cancelled");
      return { messages: 0, bytes: 0 };
    }
  }

  const spin = deps.ui.spinner();
  spin.start(`Exporting ${install.domain}…`);

  let messages = 0;
  let bytes = 0;

  try {
    await mkdir(targetDir, { recursive: true });
    const rawDir = path.join(targetDir, "raw");
    const sentDir = path.join(targetDir, "sent");

    // 1. Export inbound raw/<id>.eml objects byte-for-byte
    let createdRawDir = false;
    for await (const obj of r2List(deps.cf, install.r2Bucket, "raw/")) {
      if (!obj.key.startsWith("raw/") || !obj.key.endsWith(".eml")) {
        continue;
      }
      if (!createdRawDir) {
        await mkdir(rawDir, { recursive: true });
        createdRawDir = true;
      }
      const data = await r2Get(deps.cf, install.r2Bucket, obj.key);
      const filename = path.basename(obj.key);
      await writeFile(path.join(rawDir, filename), data);
      messages += 1;
      bytes += data.byteLength;
    }

    // 2. Export outbound sent/<id>.json manifests as RFC 822 sent/<id>.eml
    let createdSentDir = false;
    for await (const obj of r2List(deps.cf, install.r2Bucket, "sent/")) {
      if (!obj.key.startsWith("sent/") || !obj.key.endsWith(".json")) {
        continue;
      }
      if (!createdSentDir) {
        await mkdir(sentDir, { recursive: true });
        createdSentDir = true;
      }
      const manifestBytes = await r2Get(deps.cf, install.r2Bucket, obj.key);
      const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as SentManifest;

      const fetchedAttachments: { meta: SentAttachmentMeta; bytes: Uint8Array }[] = [];
      for (const att of manifest.attachments ?? []) {
        const attBytes = await r2Get(deps.cf, install.r2Bucket, `uploads/${att.uploadId}`);
        fetchedAttachments.push({ meta: att, bytes: attBytes });
      }

      const emlBytes = buildSentEml(manifest, fetchedAttachments);
      const id = path.basename(obj.key, ".json");
      await writeFile(path.join(sentDir, `${id}.eml`), emlBytes);
      messages += 1;
      bytes += emlBytes.byteLength;
    }

    // 3. Export D1 metadata with 500-row LIMIT/OFFSET paging
    let messageRows: MessageRow[] = [];
    let tagRows: TagRow[] = [];
    let messageTagRows: MessageTagRow[] = [];
    let addressRows: AddressRow[] = [];

    if (install.d1Id) {
      messageRows = await queryAllPaged<MessageRow>(
        deps.cf,
        install.d1Id,
        "SELECT id, direction, thread_id, read, archived, trashed_at, recipient_local FROM messages ORDER BY id",
      );
      tagRows = await queryAllPaged<TagRow>(
        deps.cf,
        install.d1Id,
        "SELECT id, name, color FROM tags ORDER BY id",
      );
      messageTagRows = await queryAllPaged<MessageTagRow>(
        deps.cf,
        install.d1Id,
        "SELECT message_id, tag_id FROM message_tags ORDER BY message_id, tag_id",
      );
      addressRows = await queryAllPaged<AddressRow>(
        deps.cf,
        install.d1Id,
        "SELECT local_part, first_seen, reviewed, action, tag_id, skip_inbox, dropped_count, message_count FROM addresses ORDER BY local_part",
      );
    }

    const tagsByMessage = new Map<string, string[]>();
    for (const mt of messageTagRows) {
      const list = tagsByMessage.get(mt.message_id);
      if (list) {
        list.push(mt.tag_id);
      } else {
        tagsByMessage.set(mt.message_id, [mt.tag_id]);
      }
    }

    const metadata = {
      exportedAt: new Date(deps.now()).toISOString(),
      domain: install.domain,
      version: install.version,
      messages: messageRows.map((m) => ({
        id: m.id,
        direction: m.direction,
        threadId: m.thread_id,
        read: Boolean(m.read),
        archived: Boolean(m.archived),
        trashedAt: m.trashed_at ?? null,
        tags: tagsByMessage.get(m.id) ?? [],
        recipientLocal: m.recipient_local ?? null,
      })),
      tags: tagRows.map((t) => ({
        id: t.id,
        name: t.name,
        color: t.color ?? null,
      })),
      addresses: addressRows.map((a) => ({
        localPart: a.local_part,
        firstSeen: a.first_seen,
        reviewed: Boolean(a.reviewed),
        action: a.action,
        tagId: a.tag_id ?? null,
        skipInbox: Boolean(a.skip_inbox),
        droppedCount: a.dropped_count,
        messageCount: a.message_count,
      })),
    };

    const metaBytes = new TextEncoder().encode(JSON.stringify(metadata, null, 2));
    await writeFile(path.join(targetDir, "metadata.json"), metaBytes);
    bytes += metaBytes.byteLength;

    spin.stop(`Exported ${messages} messages (${formatBytes(bytes)}) to ${targetDir}`);
    return { messages, bytes };
  } catch (err) {
    spin.stop(`Export of ${install.domain} failed`);
    throw sanitizeError(err, [deps.token]);
  }
}
