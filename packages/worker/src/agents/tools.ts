import type { Env } from "../env";
import type { FolderCounts } from "../api/badge";
import type { MessageMeta, ThreadSummary } from "../api/threads";
import { type InputSchema, type Prop, checkInput } from "./schema";
import type { Scope } from "./store";
import { readFull } from "./text";

/** Calls one of slopmail's own API routes, so an agent's action runs exactly the code the web app's does. */
export type CallApi = (method: string, path: string, body?: unknown) => Promise<Response>;

export interface ToolCtx {
  env: Env;
  api: CallApi;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean };
  inputSchema: InputSchema;
  run: (args: any, ctx: ToolCtx) => Promise<unknown>;
}

/** A failure to tell the agent about, as opposed to a bug. */
export class ToolError extends Error {}

const MAX_TARGETS = 50;
const PAGE = 20;
const THREAD_MESSAGES = 20;
const THREAD_BODY = 3000;
const MESSAGE_TEXT = 20_000;

const input = (properties: Record<string, Prop>, required?: readonly string[]): InputSchema => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});
const READ = { readOnlyHint: true, openWorldHint: false } as const;
const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

async function ok<T>(res: Response, problems: Record<string, string> = {}): Promise<T> {
  const j = (await res.json()) as T & { error?: string; message?: string };
  if (res.ok) return j;
  throw new ToolError(problems[j.error ?? ""] ?? j.message ?? j.error ?? `failed (${res.status})`);
}

interface Tag {
  id: string;
  name: string;
}
const loadTags = async (ctx: ToolCtx) => (await ok<{ tags: Tag[] }>(await ctx.api("GET", "/api/tags"))).tags;

function tagIds(tags: Tag[], names: string[]): string[] {
  return names.map((n) => {
    const t = tags.find((x) => x.name.toLowerCase() === n.trim().toLowerCase());
    if (!t) throw new ToolError(`There is no tag called "${n}". Tags: ${tags.map((x) => x.name).join(", ") || "none yet"}. create_tag makes a new one.`);
    return t.id;
  });
}
const tagNames = (tags: Tag[], ids: string[]) => ids.flatMap((id) => tags.find((t) => t.id === id)?.name ?? []);

const iso = (ms: number) => new Date(ms).toISOString();

const row = (t: ThreadSummary, tags: Tag[]) => ({
  thread_id: t.threadId,
  latest_message_id: t.latestId,
  date: iso(t.latestAt),
  from: t.sender.name ? `${t.sender.name} <${t.sender.address}>` : t.sender.address,
  participants: t.participants,
  subject: t.subject,
  snippet: t.snippet,
  messages: t.count,
  unread: t.unread,
  tags: tagNames(tags, t.tagIds),
  has_attachments: t.hasAttachments,
});

const header = (m: MessageMeta, tags: Tag[], domain: string) => ({
  message_id: m.id,
  thread_id: m.threadId,
  date: iso(m.receivedAt),
  sent_by_owner: m.direction === "out",
  from: m.fromName ? `${m.fromName} <${m.fromAddr}>` : m.fromAddr,
  // Whether the mail really came from the From address's domain. Says nothing about whether the sender is honest.
  ...(m.direction === "in" ? { sender_domain_verified: m.auth?.dmarc === "pass" } : {}),
  to: m.to,
  ...(m.cc.length ? { cc: m.cc } : {}),
  ...(m.recipientLocal ? { received_at_address: `${m.recipientLocal}@${domain}` } : {}),
  subject: m.subject,
  unread: !m.read,
  archived: m.archived,
  in_trash: m.trashedAt !== null,
  in_spam: m.spam,
  tags: tagNames(tags, m.tagIds),
  has_attachments: m.hasAttachments,
});

async function oneMessage(ctx: ToolCtx, id: string) {
  const r = await ok<{ messages: MessageMeta[] }>(await ctx.api("GET", `/api/messages/${encodeURIComponent(id)}`), { not_found: "There is no message with that id." });
  return r.messages[0]!;
}
async function fullMessage(ctx: ToolCtx, id: string) {
  const r = await ctx.env.DB.prepare("SELECT r2_key, direction FROM messages WHERE id = ?").bind(id).first<{ r2_key: string; direction: "in" | "out" }>();
  const full = r ? await readFull(ctx.env, r.r2_key, r.direction) : null;
  if (!full) throw new ToolError("That message's content is no longer stored.");
  return full;
}

const TARGETS = {
  thread_ids: { type: "array", items: { type: "string" }, maxItems: MAX_TARGETS, description: "Conversations to act on: every message in each one." },
  message_ids: { type: "array", items: { type: "string" }, maxItems: MAX_TARGETS, description: "Single messages to act on." },
} as const satisfies Record<string, Prop>;

/** Ids of the messages an action is for. `cond` keeps a whole-thread action to the messages it makes sense for. */
async function targets(ctx: ToolCtx, a: { thread_ids?: string[]; message_ids?: string[] }, cond: string): Promise<string[]> {
  const ids = new Set(a.message_ids ?? []);
  const threads = [...new Set(a.thread_ids ?? [])];
  if (threads.length > 0) {
    const { results } = await ctx.env.DB.prepare(
      `SELECT id FROM messages WHERE thread_id IN (${threads.map(() => "?").join(",")}) AND ${cond} ORDER BY received_at DESC LIMIT 501`,
    )
      .bind(...threads)
      .all<{ id: string }>();
    for (const r of results) ids.add(r.id);
  } else if (ids.size === 0) {
    throw new ToolError("Give thread_ids or message_ids.");
  }
  if (ids.size === 0) throw new ToolError("No messages match those ids.");
  if (ids.size > 500) throw new ToolError("That is over 500 messages. Use fewer thread_ids at a time.");
  return [...ids];
}

const LIVE = "trashed_at IS NULL AND spam = 0";
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const EMAILS = (description: string): Prop => ({ type: "array", items: { type: "string" }, maxItems: 50, description });

export const TOOLS: Tool[] = [
  {
    name: "get_mailbox",
    title: "Mailbox overview",
    description: "The mailbox's domain, unread counts, tags, and the addresses mail arrives at (most recently first seen, up to 100). Any address at the domain receives mail.",
    scope: "mail.read",
    annotations: READ,
    inputSchema: input({}),
    async run(_a, ctx) {
      const { counts } = await ok<{ counts: FolderCounts }>(await ctx.api("GET", "/api/counts"));
      const tags = await loadTags(ctx);
      const addresses = await ok<{ addresses: { localPart: string; messageCount: number }[] }>(await ctx.api("GET", "/api/addresses?limit=100"));
      return {
        domain: ctx.env.DOMAIN,
        sending_enabled: Boolean(ctx.env.RESEND_API_KEY),
        unread: {
          inbox: counts.inbox,
          all: counts.all,
          spam: counts.spam,
          by_tag: Object.fromEntries(tags.flatMap((t) => (counts.tags[t.id] ? [[t.name, counts.tags[t.id]]] : []))),
        },
        tags: tags.map((t) => t.name),
        addresses: addresses.addresses.map((x) => ({ address: `${x.localPart}@${ctx.env.DOMAIN}`, messages: x.messageCount })),
      };
    },
  },
  {
    name: "list_mail",
    title: "List mail",
    description:
      "Lists conversations, newest first. The inbox holds only untagged mail; \"all\" is everything received that isn't archived, spam or trash. Use next_cursor for the next page; a page can be short or empty while next_cursor is set.",
    scope: "mail.read",
    annotations: READ,
    inputSchema: input({
      folder: { type: "string", enum: ["inbox", "all", "sent", "archive", "spam", "trash"], description: "Default: inbox. Ignored when tag or address is given." },
      tag: { type: "string", description: "List mail with this tag instead of a folder." },
      address: { type: "string", description: "List mail received at this address of the owner's instead of a folder." },
      unread_only: { type: "boolean", description: "Only conversations with unread mail." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: `Default ${PAGE}.` },
      cursor: { type: "string", description: "next_cursor from the previous page." },
    }),
    async run(a, ctx) {
      const tags = await loadTags(ctx);
      let view: string = a.folder ?? "inbox";
      if (a.tag !== undefined) view = `tag:${tagIds(tags, [a.tag])[0]}`;
      else if (a.address !== undefined) view = `address:${a.address.split("@")[0]}`;
      const q = new URLSearchParams({ view, limit: String(a.limit ?? PAGE) });
      if (a.cursor) q.set("cursor", a.cursor);
      const r = await ok<{ threads: ThreadSummary[]; nextCursor: string | null }>(await ctx.api("GET", `/api/threads?${q}`), {
        bad_request: "The cursor or address isn't valid.",
      });
      const shown = a.unread_only ? r.threads.filter((t) => t.unread > 0) : r.threads;
      return { conversations: shown.map((t) => row(t, tags)), next_cursor: r.nextCursor };
    },
  },
  {
    name: "search_mail",
    title: "Search mail",
    description: "Finds conversations containing all the given words, in the sender, recipients, subject or body. Best matches first. Words match by prefix. There are no operators like from: or before:. Spam and trash are left out.",
    scope: "mail.read",
    annotations: READ,
    inputSchema: input(
      {
        query: { type: "string", maxLength: 300, description: "Words to look for." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: `Default ${PAGE}.` },
      },
      ["query"],
    ),
    async run(a, ctx) {
      const q = new URLSearchParams({ q: a.query, limit: String(a.limit ?? PAGE) });
      const r = await ok<{ threads: ThreadSummary[] }>(await ctx.api("GET", `/api/search?${q}`));
      const tags = await loadTags(ctx);
      return { conversations: r.threads.map((t) => row(t, tags)) };
    },
  },
  {
    name: "read_thread",
    title: "Read conversation",
    description: `Reads a conversation, oldest first: its newest ${THREAD_MESSAGES} messages, each cut at ${THREAD_BODY} characters and without links or line breaks. Use read_message for one message in full. Does not mark anything as read.`,
    scope: "mail.read",
    annotations: READ,
    inputSchema: input({ thread_id: { type: "string", description: "From list_mail or search_mail." } }, ["thread_id"]),
    async run(a, ctx) {
      const path = `/api/threads/${encodeURIComponent(a.thread_id)}`;
      const gone = { not_found: "There is no conversation with that id." };
      let { messages } = await ok<{ messages: MessageMeta[] }>(await ctx.api("GET", path), gone);
      // Nothing outside spam and trash: show what is there.
      if (messages.length === 0) ({ messages } = await ok<{ messages: MessageMeta[] }>(await ctx.api("GET", `${path}?trash=1`), gone));
      const shown = messages.slice(-THREAD_MESSAGES);
      const tags = await loadTags(ctx);
      const bodies = await ctx.env.DB.prepare(
          `SELECT m.id, substr(f.body, 1, ${THREAD_BODY + 1}) AS body FROM messages m JOIN messages_fts f ON f.rowid = m.fts_rowid
           WHERE m.id IN (${shown.map(() => "?").join(",")})`,
        )
        .bind(...shown.map((m) => m.id))
        .all<{ id: string; body: string }>();
      const byId = new Map(bodies.results.map((b) => [b.id, b.body]));
      return {
        older_messages_not_shown: messages.length - shown.length,
        messages: shown.map((m) => {
          const body = byId.get(m.id) ?? "";
          return {
            ...header(m, tags, ctx.env.DOMAIN),
            body: body.slice(0, THREAD_BODY),
            // Large messages are indexed without their body, so an empty one is worth opening too.
            ...(body === "" || body.length > THREAD_BODY ? { more: "Use read_message for the full text." } : {}),
          };
        }),
      };
    },
  },
  {
    name: "read_message",
    title: "Read message",
    description: `Reads one message in full, with its links and a list of its attachments (names and sizes only). Long text comes in parts of ${MESSAGE_TEXT} characters: pass next_offset back as offset. Does not mark it as read.`,
    scope: "mail.read",
    annotations: READ,
    inputSchema: input(
      {
        message_id: { type: "string", description: "From read_thread, or latest_message_id from a list." },
        offset: { type: "integer", minimum: 0, maximum: 10_000_000, description: "Where in the text to start." },
      },
      ["message_id"],
    ),
    async run(a, ctx) {
      const m = await oneMessage(ctx, a.message_id);
      const full = await fullMessage(ctx, m.id);
      const start = a.offset ?? 0;
      const end = start + MESSAGE_TEXT;
      return {
        ...header(m, await loadTags(ctx), ctx.env.DOMAIN),
        ...(full.replyTo.length ? { reply_to: full.replyTo } : {}),
        attachments: full.attachments,
        ...(full.partial ? { note: "This is a large message: only its start was read, so some text or attachments may be missing." } : {}),
        body: full.text.slice(start, end),
        next_offset: full.text.length > end ? end : null,
      };
    },
  },
  {
    name: "organize_mail",
    title: "Organize mail",
    description:
      "Marks mail read or unread, archives it or moves it back, and adds or removes tags. Tagged mail leaves the inbox and shows under its tag. Everything here can be undone by calling it again.",
    scope: "mail.organize",
    annotations: CHANGE,
    inputSchema: input({
      ...TARGETS,
      read: { type: "boolean", description: "true marks as read, false as unread." },
      archived: { type: "boolean", description: "true archives, false takes it back out of the archive." },
      add_tags: { type: "array", items: { type: "string" }, maxItems: 10, description: "Names of existing tags to add." },
      remove_tags: { type: "array", items: { type: "string" }, maxItems: 10, description: "Names of tags to remove." },
    }),
    async run(a, ctx) {
      const set = { ...(a.read !== undefined ? { read: a.read } : {}), ...(a.archived !== undefined ? { archived: a.archived } : {}) };
      const retag = Boolean(a.add_tags?.length || a.remove_tags?.length);
      if (Object.keys(set).length === 0 && !retag) throw new ToolError("Say what to change: read, archived, add_tags or remove_tags.");
      // Names are checked before anything changes.
      const tags = retag ? await loadTags(ctx) : [];
      const change = { add: tagIds(tags, a.add_tags ?? []), remove: tagIds(tags, a.remove_tags ?? []) };
      const ids = await targets(ctx, a, LIVE);
      if (Object.keys(set).length > 0) await ok(await ctx.api("PATCH", "/api/messages", { ids, set }));
      if (retag) await ok(await ctx.api("POST", "/api/messages/tags", { ids, ...change }));
      return { messages: ids.length };
    },
  },
  {
    name: "trash_mail",
    title: "Move to trash",
    description: "Moves mail to the trash, or restores it. Mail in the trash is deleted for good after 30 days. Agents can't delete mail right away.",
    scope: "mail.organize",
    annotations: { ...CHANGE, destructiveHint: true },
    inputSchema: input({ ...TARGETS, restore: { type: "boolean", description: "true takes the mail back out of the trash." } }),
    async run(a, ctx) {
      const ids = await targets(ctx, a, a.restore ? "trashed_at IS NOT NULL" : "trashed_at IS NULL");
      const r = await ok<{ updated: number }>(await ctx.api("PATCH", "/api/messages", { ids, set: { trashed: !a.restore } }));
      return { messages: r.updated };
    },
  },
  {
    name: "mark_spam",
    title: "Mark as spam",
    description: "Moves received mail to spam, or back out with spam: false. This also teaches the spam filter about the sender. For a conversation, only its newest received message moves to spam.",
    scope: "mail.organize",
    annotations: { ...CHANGE, idempotentHint: false },
    inputSchema: input({ ...TARGETS, spam: { type: "boolean", description: "true for spam, false for not spam." } }, ["spam"]),
    async run(a, ctx) {
      const newest = `direction = 'in' AND ${LIVE} AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.thread_id = messages.thread_id AND n.direction = 'in'
        AND n.trashed_at IS NULL AND n.spam = 0 AND (n.received_at, n.id) > (messages.received_at, messages.id))`;
      const ids = await targets(ctx, a, a.spam ? newest : "direction = 'in' AND spam = 1");
      const r = await ok<{ updated: number }>(await ctx.api("POST", a.spam ? "/api/spam/mark" : "/api/spam/not-spam", { ids }));
      return { messages: r.updated };
    },
  },
  {
    name: "create_tag",
    title: "Create tag",
    description: "Creates a tag. Check the existing tags with get_mailbox first.",
    scope: "mail.organize",
    annotations: { ...CHANGE, idempotentHint: false },
    inputSchema: input({ name: { type: "string", maxLength: 64, description: "The tag's name." } }, ["name"]),
    async run(a, ctx) {
      const r = await ok<{ tag: Tag }>(await ctx.api("POST", "/api/tags", { name: a.name }), {
        conflict: "There is already a tag with that name.",
        bad_request: "The name can't be empty.",
      });
      return { created: r.tag.name };
    },
  },
  {
    name: "set_sender_rule",
    title: "Always tag a sender",
    description: "Sets up or removes a rule that tags all new mail from a sender. Tagged mail skips the inbox, so only do this when the owner wants it.",
    scope: "mail.organize",
    annotations: CHANGE,
    inputSchema: input(
      {
        sender: { type: "string", maxLength: 320, description: "The sender's email address." },
        tag: { type: "string", description: "Name of an existing tag." },
        enabled: { type: "boolean", description: "false removes the rule. Default: true." },
        include_existing: { type: "boolean", description: "Also tag mail already received from this sender. Default: false." },
      },
      ["sender", "tag"],
    ),
    async run(a, ctx) {
      if (!ADDRESS.test(a.sender)) throw new ToolError("sender must be a plain email address.");
      const path = `/api/senders/${encodeURIComponent(a.sender)}/tags/${tagIds(await loadTags(ctx), [a.tag])[0]}`;
      if (a.enabled === false) {
        await ok(await ctx.api("DELETE", path));
        return { rule: "removed" };
      }
      const r = await ok<{ affected: number }>(await ctx.api("PUT", path, { applyToExisting: a.include_existing === true }));
      return { rule: "set", existing_messages_tagged: r.affected };
    },
  },
  {
    name: "send_mail",
    title: "Send email",
    description:
      "Sends an email from the owner's domain right away. It can't be unsent and there are no drafts, so show the owner the recipients and text first unless they already said to send it. Plain text only, no attachments. To reply, give reply_to_message_id: the recipient, subject and from address then default to those of that message.",
    scope: "mail.send",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: input(
      {
        from: { type: "string", maxLength: 320, description: "An address at the owner's domain. Required unless replying. get_mailbox lists the ones in use." },
        from_name: { type: "string", maxLength: 100, description: "The name to show as the sender." },
        to: EMAILS("Recipients, as plain email addresses."),
        cc: EMAILS("Copied recipients."),
        bcc: EMAILS("Hidden recipients."),
        subject: { type: "string", maxLength: 900, description: "Required unless replying." },
        body: { type: "string", maxLength: 200_000, description: "The message, as plain text." },
        reply_to_message_id: { type: "string", description: "The message this replies to." },
      },
      ["body"],
    ),
    async run(a, ctx) {
      const domain = ctx.env.DOMAIN;
      let { from, to, subject } = a as { from?: string; to?: string[]; subject?: string };
      if (a.reply_to_message_id) {
        const m = await oneMessage(ctx, a.reply_to_message_id);
        from ??= m.direction === "out" ? m.fromAddr : m.recipientLocal ? `${m.recipientLocal}@${domain}` : undefined;
        subject ??= /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`;
        if (!to?.length) {
          const asked = m.direction === "in" ? (await fullMessage(ctx, m.id)).replyTo : m.to;
          to = asked.length ? asked : [m.fromAddr];
        }
      }
      if (!from) throw new ToolError("from is required: an address at the owner's domain.");
      if (!to?.length) throw new ToolError("to is required.");
      if (!subject?.trim()) throw new ToolError("subject is required.");
      if (!a.body.trim()) throw new ToolError("body is empty.");
      const [local, host, extra] = from.split("@");
      if (extra !== undefined || (host !== undefined && host.toLowerCase() !== domain.toLowerCase())) throw new ToolError(`from must be an address at ${domain}.`);
      const everyone = [...to, ...(a.cc ?? []), ...(a.bcc ?? [])];
      const wrong = everyone.find((x) => !ADDRESS.test(x));
      if (wrong !== undefined) throw new ToolError(`"${wrong}" isn't a plain email address.`);
      const r = await ok<{ id: string; threadId: string; stored: boolean }>(
        await ctx.api("POST", "/api/send", {
          fromLocal: local,
          ...(a.from_name ? { fromName: a.from_name } : {}),
          to,
          cc: a.cc ?? [],
          bcc: a.bcc ?? [],
          subject,
          text: a.body,
          ...(a.reply_to_message_id ? { replyToMessageId: a.reply_to_message_id } : {}),
        }),
        { bad_request: "The email was rejected as invalid. Check the addresses; at most 50 recipients.", sending_disabled: "Sending isn't set up for this domain." },
      );
      return {
        sent: true,
        from: `${local}@${domain}`,
        to,
        subject,
        message_id: r.id,
        thread_id: r.threadId,
        ...(r.stored ? {} : { note: "The email was sent but couldn't be saved to the Sent folder. Don't send it again." }),
      };
    },
  },
];

/** The tools an agent with these scopes sees. Sending is left out while it isn't set up. */
export const toolsFor = (scopes: Scope[], env: Env) =>
  TOOLS.filter((t) => scopes.includes(t.scope) && (t.scope !== "mail.send" || Boolean(env.RESEND_API_KEY)));

export async function runTool(tool: Tool, args: Record<string, unknown>, ctx: ToolCtx): Promise<{ text: string; isError: boolean }> {
  const wrong = checkInput(tool.inputSchema, args);
  if (wrong) return { text: wrong, isError: true };
  try {
    return { text: JSON.stringify(await tool.run(args, ctx)), isError: false };
  } catch (e) {
    if (e instanceof ToolError) return { text: e.message, isError: true };
    console.error("agent tool failed", tool.name, e instanceof Error ? e.message : String(e));
    return { text: "slopmail couldn't do that because of an internal error.", isError: true };
  }
}
