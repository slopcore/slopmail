// Mirrors the Worker's response shapes (packages/worker/src/api/*). Keep field names identical.

export type View = "inbox" | "all" | "sent" | "archive" | "trash" | "spam" | `tag:${string}` | `address:${string}`;

/** packages/worker/src/api/threads.ts */
export interface ThreadSummary {
  threadId: string;
  latestId: string;
  latestAt: number;
  subject: string;
  participants: string[];
  snippet: string;
  count: number;
  unread: number;
  recipientLocal: string | null;
  newAddress: boolean;
  tagIds: string[];
  hasAttachments: boolean;
  spamScore: number | null;
  sender?: { name: string | null; address: string };
  /** Same-origin URL of the sender's picture (logo or Gravatar), when one may be shown. */
  avatar?: string | null;
}

/** packages/worker/src/api/threads.ts */
export interface MessageMeta {
  id: string;
  threadId: string;
  direction: "in" | "out";
  receivedAt: number;
  fromAddr: string;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  read: boolean;
  archived: boolean;
  trashedAt: number | null;
  recipientLocal: string | null;
  tagIds: string[];
  auth: { spf: string; dkim: string; dmarc: string } | null;
  hasAttachments: boolean;
  spam: boolean;
  spamScore: number | null;
  spamCheck: "allowed" | "checked" | "failed" | "off" | null;
  /** Same-origin URL of the sender's picture (logo or Gravatar), when one may be shown. */
  avatar?: string | null;
}

/** GET /api/me (api/app.ts) */
export interface Me {
  domain: string;
  hostname: string;
  version: string;
  sendingEnabled: boolean;
  vapidPublicKey: string;
  threading: boolean;
}

/** GET /api/counts (packages/worker/src/api/badge.ts, routes/push.ts) */
export interface FolderCounts {
  /** Untagged inbound mail. */
  inbox: number;
  /** All Mail: inbound mail that isn't archived, spam or trashed, tagged or not. Drives the app badge and title. */
  all: number;
  sent: number;
  archive: number;
  trash: number;
  spam: number;
  tags: Record<string, number>;
}

/** Revisions of the non-mail parts of the app another device can change (worker src/live/topics.ts). */
export type TopicRevs = Partial<Record<string, number>>;

export type CountsResponse =
  | { rev: number; changed: false; topics?: TopicRevs }
  | { rev: number; changed: true; threading: boolean; counts: FolderCounts; topics?: TopicRevs };

/** GET /api/threads */
export interface ThreadsPage {
  threads: ThreadSummary[];
  nextCursor: string | null;
}

/** PATCH /api/messages body.set */
export interface MessageSet {
  read?: boolean;
  archived?: boolean;
  trashed?: boolean;
}

export interface Tag {
  id: string;
  name: string;
  color: string | null;
}

export type AddressAction = "inbox" | "tag" | "delete";

/** packages/worker/src/ingest/rules.ts AddressRule + counters from routes/addresses.ts */
export interface AddressRow {
  localPart: string;
  action: AddressAction;
  tagId: string | null;
  skipInbox: boolean;
  reviewed: boolean;
  firstSeen: number;
  messageCount: number;
  droppedCount: number;
}

export interface AddressesPage {
  addresses: AddressRow[];
  nextCursor: string | null;
}

/** PUT /api/addresses/:local body */
export interface AddressRuleInput {
  action: AddressAction;
  applyToExisting: boolean;
  tagId?: string | null;
  skipInbox?: boolean;
}

/** GET /api/settings/passkeys rows (snake_case, as the Worker returns them) */
export interface Passkey {
  id: string;
  name: string | null;
  transports: string[];
  created_at: number;
  last_used_at: number | null;
}

/** GET /api/settings/sessions rows (snake_case, as the Worker returns them) */
export interface SessionRow {
  id_hash: string;
  passkey_id: string;
  /** Name of the passkey this session signed in with; null if it has none (or the session predates passkey ids). */
  passkey_name?: string | null;
  user_agent: string | null;
  created_at: number;
  expires_at: number;
  current: boolean;
}

/** packages/worker/src/api/routes/send.ts */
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

/** POST /api/send body (clientId is a ULID, reused on every retry of a draft) */
export interface SendRequest {
  fromLocal: string;
  fromName?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  replyToMessageId?: string;
  uploadIds?: string[];
  clientId?: string;
}

export interface SendResponse {
  id: string;
  threadId: string;
  stored: boolean;
}

/** PUT /api/uploads */
export interface UploadResult {
  id: string;
  filename: string;
  size: number;
}

/** POST /api/push/subscribe body (PushSubscription.toJSON() shape) */
export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** GET /api/notifications/latest */
export interface NotificationItem {
  id: string;
  threadId: string;
  fromName: string | null;
  fromAddr: string;
  subject: string;
  receivedAt: number;
}

/** GET /api/update, POST /api/update/check */
export interface UpdateStatus {
  current: string;
  latest: string | null;
  checkedAt: number | null;
  updateAvailable: boolean;
  canApply: boolean;
  needsCli: boolean;
  /** The install lacks a binding its version expects: redeploying `current` adds it. The app does this by itself. */
  repair?: boolean;
  cliCommand: string;
  checkError: string | null;
}

export type UpdateStep = "download" | "migrate" | "scheduler" | "deploy";

/** POST /api/update/apply */
export interface UpdateStepResult {
  ok: true;
  step: UpdateStep;
  next: UpdateStep | null;
}

/** GET/PUT /api/spam/settings (packages/worker/src/api/routes/spam.ts) */
export interface SpamSettings {
  enabled: boolean;
  threshold: number;
  available: boolean;
}

/** GET /api/spam/allow */
/** packages/worker/src/api/routes/senders.ts: new mail from `address` gets `tagId`. */
export interface SenderTag {
  address: string;
  tagId: string;
  createdAt: number;
}

export interface AllowedSender {
  address: string;
  createdAt: number;
}

/** GET /api/spam/senders: a sender you have marked, and the counts given to the spam check. */
export interface SpamSender {
  address: string;
  received: number;
  markedSpam: number;
  markedNotSpam: number;
}

/** GET /api/usage: how much of the Cloudflare free plan is used (see packages/worker/src/usage/usage.ts). */
export interface UsageItem {
  id: string;
  label: string;
  used: number;
  limit: number;
  unit: "count" | "bytes";
  period: "day" | "month" | "now";
  scope: "account" | "install";
  estimate?: boolean;
  note?: string;
}

export interface UsageReport {
  items: UsageItem[];
  account: "ok" | "no_token" | "no_permission" | "error";
  accountError: string | null;
  fetchedAt: number;
  dayResetsAt: number;
  cliCommand: string;
}

/** GET /api/domain: DNS deliverability checks for the install's domain (see packages/worker/src/domain/checks.ts). */
export type CheckStatus = "pass" | "warn" | "fail" | "info";

export interface RecordFix {
  type: "TXT" | "MX" | "CNAME";
  name: string;
  value: string;
  priority?: number;
  replaces?: string;
}

export type FixStep = string | { code: string };

export interface DomainCheck {
  id: string;
  label: string;
  about: string;
  status: CheckStatus;
  summary: string;
  found: string[];
  fix: { steps: FixStep[]; records: RecordFix[] } | null;
}

export interface DomainReport {
  domain: string;
  sendingEnabled: boolean;
  checkedAt: number;
  checks: DomainCheck[];
}

export type AgentScope = "mail.read" | "mail.organize" | "mail.send";

/** An AI agent the owner let into the mailbox. */
export interface Agent {
  id: string;
  name: string;
  /** Where it was approved from: a host name, or "this computer". */
  host: string;
  scopes: AgentScope[];
  createdAt: number;
  lastUsedAt: number | null;
}

export interface AgentsPage {
  /** The connector's address, to paste into an agent. */
  url: string;
  agents: Agent[];
}

/** An agent asking for access, for the approval screen. */
export interface AgentRequest {
  name: string;
  /** Set when the name came from this host rather than from the agent's own say-so. */
  verifiedHost: string | null;
  host: string;
  scopes: AgentScope[];
  sendingEnabled: boolean;
  declineUrl: string;
}
