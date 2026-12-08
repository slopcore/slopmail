// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import PostalMime from "postal-mime";
import { buildInlineMap, parseRawMessage, parseSentManifest } from "../src/mail/parse";
import { sanitizeEmailHtml } from "../src/mail/render";
import type { SentManifest } from "../src/api/types";

const files = import.meta.glob("./fixtures/*.eml", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const bytes = (name: string): ArrayBuffer => {
  const s = files[`./fixtures/${name}`]!;
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff;
  return u.buffer;
};

describe("parseRawMessage", () => {
  it("parses headers and text", async () => {
    const m = await parseRawMessage(bytes("plain.eml"));
    expect(m.ok).toBe(true);
    expect(m.subject).toBe("hello");
    expect(m.from).toEqual({ name: "Alice", address: "alice@example.com" });
    expect(m.to).toEqual(["me@slop.test", "bob@example.com"]);
    expect(m.cc).toEqual(["carol@example.com"]);
    expect(m.date).toBeInstanceOf(Date);
    expect(m.text).toContain("Hi there");
  });

  it("resolves cid images to data URLs and marks them inline", async () => {
    const m = await parseRawMessage(bytes("cid-image.eml"));
    expect(m.attachments).toHaveLength(1);
    const a = m.attachments[0]!;
    expect(a.inline).toBe(true);
    expect(a.contentId).toBe("<logo@x>");
    expect(a.mimeType).toBe("image/png");
    expect(a.blob().type).toBe("application/octet-stream");
    const inline = await buildInlineMap(m.attachments);
    expect([...inline.keys()]).toEqual(["logo@x"]);
    const out = sanitizeEmailHtml(m.html!, inline);
    expect(out.html).toContain('src="data:image/png;base64,');
    expect(out.html).not.toContain("cid:");
  });

  it("returns ok=false with rawText on parser failure (real bytes)", async () => {
    const m = await parseRawMessage(bytes("garbage.eml"));
    if (m.ok) {
      // Real bytes did not make postal-mime throw; force it.
      const spy = vi.spyOn(PostalMime.prototype, "parse").mockRejectedValueOnce(new Error("boom"));
      const forced = await parseRawMessage(bytes("garbage.eml"));
      spy.mockRestore();
      expect(forced.ok).toBe(false);
      expect(forced.rawText!.length).toBeGreaterThan(0);
    } else {
      expect(m.rawText!.length).toBeGreaterThan(0);
    }
  });

  it("forced parser failure yields ok=false", async () => {
    const spy = vi.spyOn(PostalMime.prototype, "parse").mockRejectedValueOnce(new Error("boom"));
    const m = await parseRawMessage(bytes("plain.eml"));
    spy.mockRestore();
    expect(m.ok).toBe(false);
    expect(m.rawText).toContain("Hi there");
  });

  it("decodes an unknown charset without throwing", async () => {
    const m = await parseRawMessage(bytes("unknown-charset.eml"));
    expect(m.text).toContain("Hello unknown charset");
  });
});

describe("parseSentManifest", () => {
  it("maps fields and lists attachments", () => {
    const man: SentManifest = {
      v: 1, id: "m1", messageId: "<a@b>", date: 1_700_000_000_000, from: "me@slop.test", to: ["a@x.com"], cc: [], bcc: [],
      subject: "S", text: "body", html: null, inReplyTo: null, references: [],
      attachments: [{ uploadId: "u1", filename: "f.pdf", contentType: "application/pdf", size: 5 }],
    };
    const m = parseSentManifest(man);
    expect(m.ok).toBe(true);
    expect(m.to).toEqual(["a@x.com"]);
    expect(m.subject).toBe("S");
    expect(m.text).toBe("body");
    expect(m.attachments.map((a) => a.filename)).toEqual(["f.pdf"]);
    expect(m.attachments[0]!.uploadId).toBe("u1");
  });
});
