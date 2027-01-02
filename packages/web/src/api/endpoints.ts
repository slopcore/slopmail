import { ApiError, api, failure, request } from "./client";
import type { PasskeyProof } from "../auth/passkey";
import { clearSession } from "../session";
import { syncNow } from "../mail/sync";
import type {
  AgentRequest,
  AgentScope,
  AgentsPage,
  AddressRuleInput,
  DomainReport,
  AllowedSender,
  AddressesPage,
  SpamSender,
  Me,
  MessageMeta,
  MessageSet,
  NotificationItem,
  Passkey,
  PushSubscriptionInput,
  SendRequest,
  SendResponse,
  SenderTag,
  SessionRow,
  SpamSettings,
  Tag,
  ThreadSummary,
  ThreadsPage,
  UpdateStatus,
  UpdateStep,
  UpdateStepResult,
  UploadResult,
  UsageReport,
  View,
} from "./types";

const q = (params: Record<string, string | undefined>): string => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) sp.set(k, v);
  const s = sp.toString();
  return s ? `?${s}` : "";
};

/** Agents connected through the MCP connector. */
export const agents = () => api<AgentsPage>("/api/agents");
export const removeAgent = (id: string) => api<{ ok: true }>(`/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
/** `query` is the query string the agent opened /authorize with. */
export const agentRequest = (query: string) => api<AgentRequest>(`/api/agents/request?${query}`);
export const approveAgent = (query: string, scopes: AgentScope[], proof: PasskeyProof) =>
  api<{ redirect: string }>("/api/agents/approve", { method: "POST", json: { ...proof, query, scopes } });

export const me = () => api<Me>("/api/me");

export const threads = (view: View, cursor?: string) => api<ThreadsPage>(`/api/threads${q({ view, cursor })}`);
export const thread = (id: string, opts: { trash?: boolean; spam?: boolean } = {}) =>
  api<{ messages: MessageMeta[] }>(
    `/api/threads/${encodeURIComponent(id)}${q({ trash: opts.trash ? "1" : undefined, spam: opts.spam ? "1" : undefined })}`,
  );
export const message = (id: string) => api<{ messages: MessageMeta[] }>(`/api/messages/${encodeURIComponent(id)}`);
export const rawMessage = (id: string): Promise<Response> => request(`/api/messages/${encodeURIComponent(id)}/raw`, { cache: "no-store" });

const withSync = async <T>(p: Promise<T>): Promise<T> => {
  const r = await p;
  void syncNow({ force: true, notify: false });
  return r;
};

/** Read, archive and trash all change unread counts, so live sync follows every patch. */
export const patchMessages = (ids: string[], set: MessageSet) =>
  withSync(api<{ updated: number }>("/api/messages", { method: "PATCH", json: { ids, set } }));

/** Deletes forever everything in the trash now, a batch per call until the server says it's done. */
export async function emptyTrash(): Promise<number> {
  let before: number | undefined;
  let deleted = 0;
  try {
    for (;;) {
      const r: { deleted: number; more: boolean; before: number } = await api("/api/trash/empty", { method: "POST", json: { before } });
      before = r.before;
      deleted += r.deleted;
      if (!r.more) return deleted;
    }
  } finally {
    void syncNow({ force: true, notify: false });
  }
}

/** Spam actions change unread counts, so live sync follows them like a patch. */
const spamPost = <T>(path: string, json: unknown) => withSync(api<T>(path, { method: "POST", json }));
export const notSpam = (ids: string[]) => spamPost<{ updated: number }>("/api/spam/not-spam", { ids });
export const markSpam = (ids: string[]) => spamPost<{ updated: number }>("/api/spam/mark", { ids });
export const allowSenders = (ids: string[], rescueOthers: boolean) =>
  spamPost<{ updated: number; allowed: string[]; moved: string[]; added: string[] }>("/api/spam/allow", { ids, rescueOthers });
/** Reverses not-spam, and with `disallow` the allow listing that came with it. */
export const undoNotSpam = (ids: string[], disallow?: string[]) => spamPost<{ updated: number }>("/api/spam/undo-not-spam", { ids, disallow });
export const spamAllowList = () => api<{ addresses: AllowedSender[] }>("/api/spam/allow");
export const removeAllowed = (address: string) =>
  api<{ ok: true }>(`/api/spam/allow/${encodeURIComponent(address)}`, { method: "DELETE" });
export const allowAddress = (address: string) =>
  api<{ ok: true }>(`/api/spam/allow/${encodeURIComponent(address)}`, { method: "PUT" });
export const senderTagList = () => api<{ rules: SenderTag[] }>("/api/senders/tags");
const senderTagPath = (address: string, tagId: string) => `/api/senders/${encodeURIComponent(address)}/tags/${encodeURIComponent(tagId)}`;
export const addSenderTag = (address: string, tagId: string, applyToExisting = false) =>
  withSync(api<{ affected: number }>(senderTagPath(address, tagId), { method: "PUT", json: { applyToExisting } }));
export const removeSenderTag = (address: string, tagId: string) => api<{ ok: true }>(senderTagPath(address, tagId), { method: "DELETE" });
export const imageAllowList = () => api<{ addresses: AllowedSender[] }>("/api/images/allow");
export const allowImages = (address: string) =>
  api<{ ok: true }>(`/api/images/allow/${encodeURIComponent(address)}`, { method: "PUT" });
export const removeImageAllowed = (address: string) =>
  api<{ ok: true }>(`/api/images/allow/${encodeURIComponent(address)}`, { method: "DELETE" });
export const spamSenders = (after?: string) => api<{ senders: SpamSender[]; next: string | null }>(`/api/spam/senders${q({ after })}`);
export const forgetSpamSender = (address: string) =>
  api<{ ok: true }>(`/api/spam/senders/${encodeURIComponent(address)}`, { method: "DELETE" });
export const trustedRecipients = (after?: string) => api<{ addresses: string[]; next: string | null }>(`/api/spam/trusted${q({ after })}`);
export const removeTrusted = (address: string) =>
  api<{ ok: true }>(`/api/spam/trusted/${encodeURIComponent(address)}`, { method: "DELETE" });
export const spamSettings = () => api<SpamSettings>("/api/spam/settings");
export const saveSpamSettings = (s: Partial<Pick<SpamSettings, "enabled" | "threshold">>) =>
  api<SpamSettings>("/api/spam/settings", { method: "PUT", json: s });

export const tagMessages = (ids: string[], add?: string[], remove?: string[]) =>
  withSync(api<{ ok: true }>("/api/messages/tags", { method: "POST", json: { ids, add, remove } }));

export const tags = () => api<{ tags: Tag[] }>("/api/tags");
export const createTag = (name: string, color?: string | null) =>
  withSync(api<{ tag: Tag }>("/api/tags", { method: "POST", json: { name, color } }));
export const renameTag = (id: string, name: string, color?: string | null) =>
  api<{ tag: Tag }>(`/api/tags/${encodeURIComponent(id)}`, { method: "PATCH", json: { name, color } });
export const deleteTag = (id: string) => withSync(api<{ ok: true }>(`/api/tags/${encodeURIComponent(id)}`, { method: "DELETE" }));

export const addresses = (opts: { cursor?: string; unreviewed?: boolean } = {}) =>
  api<AddressesPage>(`/api/addresses${q({ cursor: opts.cursor, unreviewed: opts.unreviewed ? "1" : undefined })}`);
export const setAddressRule = (local: string, rule: AddressRuleInput) =>
  withSync(api<{ affected: number }>(`/api/addresses/${encodeURIComponent(local)}`, { method: "PUT", json: rule }));
export const reviewAddress = (local: string) =>
  api<{ ok: true }>(`/api/addresses/${encodeURIComponent(local)}/review`, { method: "POST" });

export const search = (query: string) => api<{ threads: ThreadSummary[] }>(`/api/search${q({ q: query })}`);

/** PUT /api/uploads with the raw file as the body; XHR so upload progress is reported. */
export function upload(file: File, onProgress?: (loaded: number, total: number) => void): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", "/api/uploads");
    xhr.setRequestHeader("X-Slopmail", "1");
    xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.responseType = "text";
    if (onProgress) xhr.upload.onprogress = (e) => onProgress(e.loaded, e.total);
    xhr.onerror = () => reject(new ApiError(0, "network"));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadResult);
        } catch {
          reject(new ApiError(xhr.status, `http_${xhr.status}`));
        }
        return;
      }
      void failure("/api/uploads", new Response(xhr.responseText, { status: xhr.status })).then(reject);
    };
    xhr.send(file);
  });
}

export const send = (req: SendRequest) => withSync(api<SendResponse>("/api/send", { method: "POST", json: req }));

export const savePreferences = (prefs: { threading: boolean }) =>
  withSync(api<{ threading: boolean }>("/api/settings/preferences", { method: "PUT", json: prefs }));

export const passkeys = () => api<{ passkeys: Passkey[] }>("/api/settings/passkeys");
/** The server wants a fresh passkey check (`assertPasskey`) with the delete, so a stolen session can't lock the owner out. */
export const deletePasskey = (id: string, proof: PasskeyProof) =>
  api<{ ok: true }>(`/api/settings/passkeys/${encodeURIComponent(id)}`, { method: "DELETE", json: proof });
/** A one-time passkey setup token for another device. Needs a fresh passkey check, like deletePasskey. */
export const passkeyEnrollLink = (proof: PasskeyProof) =>
  api<{ token: string; expiresAt: number }>("/api/settings/passkeys/enroll-link", { method: "POST", json: proof });
export const sessions = () => api<{ sessions: SessionRow[] }>("/api/settings/sessions");
export const revokeSession = (idHash: string) =>
  api<{ ok: true }>(`/api/settings/sessions/${encodeURIComponent(idHash)}`, { method: "DELETE" });
export async function logout(): Promise<{ ok: true }> {
  try {
    return await api<{ ok: true }>("/api/auth/logout", { method: "POST" });
  } finally {
    clearSession();
  }
}

export const pushSubscribe = (sub: PushSubscriptionInput) =>
  api<{ ok: true }>("/api/push/subscribe", { method: "POST", json: sub });
export const pushUnsubscribe = (endpoint: string) =>
  api<{ ok: true }>("/api/push/unsubscribe", { method: "POST", json: { endpoint }, signal: AbortSignal.timeout(5000) });
export const notificationsLatest = () => api<{ items: NotificationItem[] }>("/api/notifications/latest");

export const health = () => api<{ ok: true; version: string }>("/api/health", { cache: "no-store" });
export const updateStatus = () => api<UpdateStatus>("/api/update", { cache: "no-store" });
export const usage = () => api<UsageReport>("/api/usage", { cache: "no-store" });
export const domainChecks = () => api<DomainReport>("/api/domain", { cache: "no-store" });
export const refreshUsage = () => api<UsageReport>("/api/usage/refresh", { method: "POST" });
export const checkForUpdate = () => api<UpdateStatus>("/api/update/check", { method: "POST" });
export const applyUpdateStep = (version: string, step: UpdateStep) =>
  api<UpdateStepResult>("/api/update/apply", { method: "POST", json: { version, step } });
