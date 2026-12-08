import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import PostalMime from "postal-mime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CfClient } from "../src/cf/client.js";
import type { Install } from "../src/cf/workers.js";
import { exportInstall } from "../src/flows/export.js";
import type { Deps } from "../src/flows/install.js";
import type { Ui, UiSpinner } from "../src/ui.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "slopmail-export-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

interface FakeD1Data {
  messages?: Record<string, unknown>[];
  tags?: Record<string, unknown>[];
  message_tags?: Record<string, unknown>[];
  addresses?: Record<string, unknown>[];
}

interface FakeStorage {
  r2: Map<string, Uint8Array>;
  d1: FakeD1Data;
}

function createFakeCf(storage: FakeStorage) {
  const d1Queries: { sql: string; params?: (string | number | null)[] }[] = [];

  const cf: CfClient = {
    accountId: "acc-1",
    async request<T>(
      method: string,
      apiPath: string,
      opts?: { query?: Record<string, string | number | undefined>; body?: unknown; raw?: boolean },
    ): Promise<T> {
      if (method === "POST" && /\/d1\/database\/[^/]+\/query$/.test(apiPath)) {
        const body = opts?.body as { sql: string; params?: (string | number | null)[] };
        d1Queries.push({ sql: body.sql, params: body.params });

        const sqlLower = body.sql.toLowerCase();
        let rows: Record<string, unknown>[] = [];
        if (sqlLower.includes("from messages")) {
          rows = storage.d1.messages ?? [];
        } else if (sqlLower.includes("from message_tags")) {
          rows = storage.d1.message_tags ?? [];
        } else if (sqlLower.includes("from tags")) {
          rows = storage.d1.tags ?? [];
        } else if (sqlLower.includes("from addresses")) {
          rows = storage.d1.addresses ?? [];
        }

        const limit = typeof body.params?.[0] === "number" ? body.params[0] : rows.length;
        const offset = typeof body.params?.[1] === "number" ? body.params[1] : 0;
        const sliced = rows.slice(offset, offset + limit);
        return [{ results: sliced, success: true }] as unknown as T;
      }

      if (method === "GET" && opts?.raw) {
        const prefix = "/accounts/acc-1/r2/buckets/";
        const idx = apiPath.indexOf("/objects/");
        if (apiPath.startsWith(prefix) && idx !== -1) {
          const encodedKey = apiPath.slice(idx + "/objects/".length);
          const key = encodedKey.split("/").map(decodeURIComponent).join("/");
          const data = storage.r2.get(key);
          if (!data) {
            throw new Error(`Missing R2 object: ${key}`);
          }
          return new Response(Buffer.from(data)) as unknown as T;
        }
      }

      throw new Error(`Unhandled CF request: ${method} ${apiPath}`);
    },

    async paginate<T>(
      apiPath: string,
      query?: Record<string, string | number | undefined>,
    ): Promise<T[]> {
      if (/\/r2\/buckets\/[^/]+\/objects$/.test(apiPath)) {
        const prefix = typeof query?.prefix === "string" ? query.prefix : "";
        const items: { key: string; size: number }[] = [];
        for (const [key, bytes] of storage.r2.entries()) {
          if (key.startsWith(prefix)) {
            items.push({ key, size: bytes.byteLength });
          }
        }
        return items as unknown as T[];
      }
      return [];
    },
  };

  return { cf, d1Queries };
}

function createFakeUi(answers?: { confirm?: boolean[]; text?: string[] }) {
  const confirmQueue = [...(answers?.confirm ?? [])];
  const textQueue = [...(answers?.text ?? [])];
  const notes: { title?: string; msg: string }[] = [];
  const spinnerLogs: string[] = [];

  const ui: Ui = {
    note(msg: string, title?: string): void {
      notes.push({ title, msg });
    },
    async confirm(msg: string): Promise<boolean> {
      if (confirmQueue.length === 0) {
        throw new Error(`Unexpected confirm: ${msg}`);
      }
      return confirmQueue.shift()!;
    },
    async text(msg: string): Promise<string> {
      if (textQueue.length === 0) {
        throw new Error(`Unexpected text: ${msg}`);
      }
      return textQueue.shift()!;
    },
    async password(msg: string): Promise<string> {
      throw new Error(`Unexpected password: ${msg}`);
    },
    async select<T>(msg: string): Promise<T> {
      throw new Error(`Unexpected select: ${msg}`);
    },
    spinner(): UiSpinner {
      return {
        start(m: string): void {
          spinnerLogs.push(`start:${m}`);
        },
        stop(m: string): void {
          spinnerLogs.push(`stop:${m}`);
        },
      };
    },
    cancelled(): boolean {
      return false;
    },
  };

  return { ui, notes, spinnerLogs };
}

function makeInstall(): Install {
  return {
    domain: "example.com",
    worker: "slopmail-example-com",
    version: "0.1.0",
    hostname: "mail.example.com",
    d1Id: "d1-example",
    r2Bucket: "slopmail-example-com",
    hasResendKey: true,
    hasAi: false,
    vars: {
      DOMAIN: "example.com",
      HOSTNAME: "mail.example.com",
      SLOPMAIL_VERSION: "0.1.0",
    },
  };
}

function makeDeps(cf: CfClient, ui: Ui): Deps {
  return {
    cf,
    ui,
    wrangler: {
      deployInstall: vi.fn(),
      applyMigrations: vi.fn(),
      deployScheduler: vi.fn(),
    },
    payloadDir: "/tmp/payload",
    now: () => Date.UTC(2026, 11, 6, 19, 30, 0),
    token: "secret-cf-token",
  };
}

describe("exportInstall", () => {
  it("writes byte-identical inbound .eml files, builds RFC 822 sent .eml with attachments, and writes metadata.json with tags", async () => {
    const raw1 = new Uint8Array(
      Buffer.from(
        "From: Alice <alice@other.test>\r\nTo: bob@example.com\r\nSubject: Hello raw 1\r\n\r\nBody with binary \x00\xff bytes.\r\n",
        "latin1",
      ),
    );
    const raw2 = new Uint8Array(
      Buffer.from(
        "From: Carol <carol@other.test>\r\nTo: bob@example.com\r\nSubject: Hello raw 2\r\n\r\nSecond message.\r\n",
        "utf8",
      ),
    );

    const attachmentBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x42, 0xff]);
    const sentManifest = {
      v: 1,
      id: "01SENT00000000000000000001",
      messageId: "01SENT00000000000000000001@example.com",
      date: Date.UTC(2026, 11, 5, 12, 0, 0),
      from: "Roger <roger@example.com>",
      to: ["alice@other.test", "dan@other.test"],
      cc: ["cc@other.test"],
      bcc: [],
      subject: "Quarterly report — Q4",
      text: "Please find the attachment.\nThanks!",
      html: null,
      inReplyTo: "orig-msg@other.test",
      references: ["root-msg@other.test", "orig-msg@other.test"],
      attachments: [
        {
          uploadId: "01UPL000000000000000000001",
          filename: "chart.png",
          contentType: "image/png",
          size: attachmentBytes.byteLength,
        },
      ],
    };

    const r2 = new Map<string, Uint8Array>([
      ["raw/msg-1.eml", raw1],
      ["raw/msg-2.eml", raw2],
      ["sent/01SENT00000000000000000001.json", new TextEncoder().encode(JSON.stringify(sentManifest))],
      ["uploads/01UPL000000000000000000001", attachmentBytes],
    ]);

    const { cf } = createFakeCf({
      r2,
      d1: {
        messages: [
          {
            id: "msg-1",
            direction: "in",
            thread_id: "thr-1",
            read: 1,
            archived: 0,
            trashed_at: null,
            recipient_local: "bob",
          },
          {
            id: "msg-2",
            direction: "in",
            thread_id: "thr-2",
            read: 0,
            archived: 1,
            trashed_at: 1700000000000,
            recipient_local: "sales",
          },
          {
            id: "01SENT00000000000000000001",
            direction: "out",
            thread_id: "thr-1",
            read: 1,
            archived: 0,
            trashed_at: null,
            recipient_local: null,
          },
        ],
        tags: [
          { id: "tag-work", name: "Work", color: "#3b82f6" },
          { id: "tag-vip", name: "VIP", color: null },
        ],
        message_tags: [
          { message_id: "msg-1", tag_id: "tag-work" },
          { message_id: "msg-1", tag_id: "tag-vip" },
        ],
        addresses: [
          {
            local_part: "bob",
            first_seen: 1700000000000,
            reviewed: 1,
            action: "inbox",
            tag_id: null,
            skip_inbox: 0,
            dropped_count: 0,
            message_count: 1,
          },
        ],
      },
    });

    const { ui, spinnerLogs } = createFakeUi();
    const outDir = await makeTempDir();

    const result = await exportInstall(makeDeps(cf, ui), makeInstall(), outDir);

    expect(result.messages).toBe(3);
    expect(result.bytes).toBeGreaterThan(raw1.byteLength + raw2.byteLength);
    expect(spinnerLogs.some((s) => s.startsWith("stop:") && s.includes("3"))).toBe(true);

    // Byte-identical inbound .eml files
    const exportedRaw1 = new Uint8Array(await readFile(path.join(outDir, "raw", "msg-1.eml")));
    const exportedRaw2 = new Uint8Array(await readFile(path.join(outDir, "raw", "msg-2.eml")));
    expect(Buffer.compare(exportedRaw1, raw1)).toBe(0);
    expect(Buffer.compare(exportedRaw2, raw2)).toBe(0);

    // Sent .eml parses cleanly with postal-mime
    const sentEml = await readFile(path.join(outDir, "sent", "01SENT00000000000000000001.eml"));
    const parsed = await PostalMime.parse(sentEml);

    expect(parsed.subject).toBe("Quarterly report — Q4");
    expect(parsed.from?.address).toBe("roger@example.com");
    expect(parsed.to?.map((a) => a.address)).toEqual(["alice@other.test", "dan@other.test"]);
    expect(parsed.cc?.map((a) => a.address)).toEqual(["cc@other.test"]);
    expect(parsed.messageId).toBe("<01SENT00000000000000000001@example.com>");
    expect(parsed.inReplyTo).toBe("<orig-msg@other.test>");
    expect(parsed.references).toContain("<root-msg@other.test>");
    expect(parsed.references).toContain("<orig-msg@other.test>");
    expect(parsed.text?.trim()).toBe("Please find the attachment.\nThanks!");

    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].filename).toBe("chart.png");
    expect(parsed.attachments[0].mimeType).toBe("image/png");
    const parsedAttBytes = new Uint8Array(parsed.attachments[0].content as ArrayBuffer);
    expect(Buffer.compare(parsedAttBytes, attachmentBytes)).toBe(0);

    // metadata.json
    const metaRaw = await readFile(path.join(outDir, "metadata.json"), "utf8");
    const meta = JSON.parse(metaRaw);
    expect(meta.exportedAt).toBe("2026-12-06T19:30:00.000Z");
    expect(meta.domain).toBe("example.com");
    expect(meta.version).toBe("0.1.0");
    expect(meta.tags).toEqual([
      { id: "tag-work", name: "Work", color: "#3b82f6" },
      { id: "tag-vip", name: "VIP", color: null },
    ]);
    expect(meta.messages).toHaveLength(3);
    const msg1Meta = meta.messages.find((m: { id: string }) => m.id === "msg-1");
    expect(msg1Meta).toEqual({
      id: "msg-1",
      direction: "in",
      threadId: "thr-1",
      read: true,
      archived: false,
      trashedAt: null,
      tags: ["tag-work", "tag-vip"],
      recipientLocal: "bob",
    });
    expect(meta.addresses).toHaveLength(1);
    expect(metaRaw).not.toContain("secret-cf-token");
  });

  it("pages D1 queries in 500-row batches to cover 1,200 rows", async () => {
    const messages = Array.from({ length: 1200 }, (_, i) => ({
      id: `msg-${String(i).padStart(4, "0")}`,
      direction: "in",
      thread_id: `thr-${i}`,
      read: i % 2,
      archived: 0,
      trashed_at: null,
      recipient_local: "inbox",
    }));

    const { cf, d1Queries } = createFakeCf({
      r2: new Map(),
      d1: { messages, tags: [], message_tags: [], addresses: [] },
    });
    const { ui } = createFakeUi();
    const outDir = await makeTempDir();

    await exportInstall(makeDeps(cf, ui), makeInstall(), outDir);

    const meta = JSON.parse(await readFile(path.join(outDir, "metadata.json"), "utf8"));
    expect(meta.messages).toHaveLength(1200);
    expect(meta.messages[0].id).toBe("msg-0000");
    expect(meta.messages[1199].id).toBe("msg-1199");

    const messageQueries = d1Queries.filter((q) => q.sql.toLowerCase().includes("from messages"));
    expect(messageQueries.map((q) => q.params)).toEqual([
      [500, 0],
      [500, 500],
      [500, 1000],
    ]);
  });

  it("refuses a non-empty directory unless confirmed", async () => {
    const outDir = await makeTempDir();
    await writeFile(path.join(outDir, "existing.txt"), "keep me", "utf8");

    const { cf } = createFakeCf({
      r2: new Map([["raw/m1.eml", new TextEncoder().encode("From: a@b\r\n\r\nhi")]]),
      d1: { messages: [], tags: [], message_tags: [], addresses: [] },
    });

    // Declined -> nothing exported
    const { ui: declineUi } = createFakeUi({ confirm: [false] });
    const declined = await exportInstall(makeDeps(cf, declineUi), makeInstall(), outDir);
    expect(declined).toEqual({ messages: 0, bytes: 0 });
    await expect(readFile(path.join(outDir, "metadata.json"), "utf8")).rejects.toThrow();

    // Confirmed -> exports into the directory
    const { ui: acceptUi } = createFakeUi({ confirm: [true] });
    const accepted = await exportInstall(makeDeps(cf, acceptUi), makeInstall(), outDir);
    expect(accepted.messages).toBe(1);
    const meta = JSON.parse(await readFile(path.join(outDir, "metadata.json"), "utf8"));
    expect(meta.domain).toBe("example.com");
  });
});
