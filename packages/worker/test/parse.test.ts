/// <reference types="vite/client" />

import PostalMime from "postal-mime";
import { describe, expect, it, vi } from "vitest";
import { parseForIndex } from "../src/ingest/parse";

// Fixtures are loaded with Vite's ?raw glob; CRLF line endings are preserved.
const files = import.meta.glob("./fixtures/*.eml", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const fx = (name: string): ArrayBuffer => {
  const s = files[`./fixtures/${name}`];
  if (s === undefined) throw new Error(`missing fixture ${name}`);
  return new TextEncoder().encode(s).buffer as ArrayBuffer;
};
const BIG = 1 << 20;
const parse = (name: string) => parseForIndex(fx(name), BIG);

describe("parseForIndex", () => {
  it("reads subject", async () => expect((await parse("plain.eml")).subject).toBe("Hello plain"));
  it("reads from name and address", async () => {
    const p = await parse("plain.eml");
    expect(p.fromName).toBe("Alice Example");
    expect(p.fromAddr).toBe("alice@example.com");
  });
  it("reads to and cc", async () => {
    const p = await parse("plain.eml");
    expect(p.to).toEqual(["bob@example.test", "carol@example.test"]);
    expect(p.cc).toEqual(["dave@example.test"]);
  });
  it("reads date as unix ms", async () => expect((await parse("plain.eml")).date).toBe(Date.parse("2025-12-02T10:00:00Z")));
  it("reads message id, in-reply-to and references without brackets", async () => {
    const p = await parse("plain.eml");
    expect(p.messageId).toBe("plain-1@example.com");
    expect(p.inReplyTo).toBe("prev@example.com");
    expect(p.references).toEqual(["first@example.com", "prev@example.com"]);
  });
  it("snippet starts with the first body line", async () => {
    const p = await parse("plain.eml");
    expect(p.snippet.startsWith("First body line here.")).toBe(true);
    expect(p.headersOnly).toBe(false);
  });
  it("detects attachments and excludes their base64", async () => {
    const p = await parse("multipart-attach.eml");
    expect(p.hasAttachments).toBe(true);
    expect(p.bodyText).toContain("See attached.");
    expect(p.bodyText).not.toContain("JVBERi0x");
  });
  it("strips html tags", async () => {
    const p = await parse("html-only.eml");
    expect(p.bodyText).toBe("Hello there");
    expect(p.bodyText).not.toContain("<");
  });
  it("decodes iso-8859-1", async () => expect((await parse("iso-8859-1.eml")).bodyText).toBe("café"));
  it("decodes rfc2047 subject", async () => expect((await parse("rfc2047-subject.eml")).subject).toBe("👋hi"));
  it("handles missing Message-ID", async () => expect((await parse("malformed.eml")).messageId).toMatch(/@slopmail\.invalid$/));
  it("handles missing Date", async () => expect((await parse("malformed.eml")).date).toBeNull());
  it("handles missing From", async () => expect((await parse("malformed.eml")).fromAddr).toBe("(unknown sender)"));
  it("auth defaults to none", async () => expect((await parse("malformed.eml")).auth).toEqual({ spf: "none", dkim: "none", dmarc: "none" }));
  it("parses Authentication-Results", async () =>
    expect((await parse("auth-fail.eml")).auth).toEqual({ spf: "fail", dkim: "none", dmarc: "fail" }));
  it("falls back to ARC-Authentication-Results", async () =>
    expect((await parse("arc-only.eml")).auth).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" }));
  it("header-only path when over maxBytes", async () => {
    const p = await parseForIndex(fx("plain.eml"), 10);
    expect(p.headersOnly).toBe(true);
    expect(p.bodyText).toBe("");
    expect(p.snippet).toBe("");
    expect(p.subject).toBe("Hello plain");
  });
  it("header-only keeps hasAttachments true for multipart/mixed", async () =>
    expect((await parseForIndex(fx("multipart-attach.eml"), 10)).hasAttachments).toBe(true));
  it("header-only keeps hasAttachments false for plain", async () =>
    expect((await parseForIndex(fx("plain.eml"), 10)).hasAttachments).toBe(false));
  it("truncates body to 64 KiB", async () => {
    const body = "word ".repeat(200 * 1024 / 5);
    const eml = `Message-ID: <big@x>\r\nFrom: a@x.test\r\nSubject: big\r\nContent-Type: text/plain\r\n\r\n${body}`;
    const p = await parseForIndex(new TextEncoder().encode(eml).buffer as ArrayBuffer, 1 << 30);
    expect(p.bodyText.length).toBeLessThanOrEqual(65536);
    expect(p.bodyText.length).toBeGreaterThan(60000);
  });

  const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
  it("hostile HTML (repeated < and <style>) parses fast", async () => {
    for (const unit of ["<", "<style>", "<p "]) {
      const html = unit.repeat(Math.ceil((256 * 1024) / unit.length));
      const eml = `Message-ID: <h@x>\r\nFrom: a@x.test\r\nSubject: s\r\nContent-Type: text/html\r\n\r\n${html}`;
      const t = performance.now();
      const p = await parseForIndex(enc(eml), 1 << 30);
      expect(performance.now() - t).toBeLessThan(50);
      expect(p.bodyText).not.toContain("<");
    }
  });
  it("header-only handles LF-only terminator", async () => {
    const p = await parseForIndex(enc("Subject: lf\nFrom: a@x.test\n\nbody text\n"), 5);
    expect(p).toMatchObject({ headersOnly: true, subject: "lf", bodyText: "" });
  });
  it("header-only handles mixed LF-CRLF terminator", async () => {
    const p = await parseForIndex(enc("Subject: mixed\nFrom: a@x.test\n\r\nbody text\n"), 5);
    expect(p).toMatchObject({ headersOnly: true, subject: "mixed", bodyText: "" });
  });
  it("oversize input with no terminator is capped, not fully parsed", async () => {
    const eml = "Subject: nt\r\n" + "X-Pad: " + "a".repeat(300 * 1024);
    const spy = vi.spyOn(PostalMime, "parse");
    const p = await parseForIndex(enc(eml), 1024);
    const arg = spy.mock.calls[0][0] as Uint8Array;
    spy.mockRestore();
    expect(arg.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(p.headersOnly).toBe(true);
    expect(p.subject).toBe("nt");
  });
  it("falls back to headers-only when full parse throws", async () => {
    const spy = vi.spyOn(PostalMime, "parse").mockRejectedValueOnce(new Error("boom"));
    const p = await parse("plain.eml");
    spy.mockRestore();
    expect(p.headersOnly).toBe(true);
    expect(p.subject).toBe("Hello plain");
  });
  it("returns minimal result when every parse throws", async () => {
    const spy = vi.spyOn(PostalMime, "parse").mockRejectedValue(new Error("boom"));
    const p = await parse("plain.eml");
    spy.mockRestore();
    expect(p).toMatchObject({ fromAddr: "(unknown sender)", date: null, subject: "", headersOnly: true });
    expect(p.messageId).toMatch(/@slopmail\.invalid$/);
  });
});

describe("empty header values", () => {
  it("drops empty In-Reply-To/References entries and falls back from empty text to html", async () => {
    const raw = "Message-ID: < >\r\nIn-Reply-To: <>\r\nReferences: <> <a@x> < >\r\nFrom: a@example.com\r\nSubject: s\r\nContent-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>html body</p>\r\n--b--\r\n";
    const p = await parseForIndex(new TextEncoder().encode(raw).buffer as ArrayBuffer, BIG);
    expect(p.messageId).toMatch(/@slopmail\.invalid$/);
    expect(p.inReplyTo).toBeNull();
    expect(p.references).toEqual(["a@x"]);
    expect(p.bodyText).toBe("html body");
  });
});
