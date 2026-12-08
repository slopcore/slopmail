import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageMeta } from "../src/api/types";
import { ApiError } from "../src/api/client";

const ep = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);

import { createDraft, replyDraft, sendDraft, validateDraft } from "../src/mail/compose";

const meta = (over: Partial<MessageMeta & { text: string | null }> = {}) => ({
  id: "m1", threadId: "t1", direction: "in" as const, receivedAt: 1700000000000, fromAddr: "alice@x.test", fromName: "Alice",
  to: ["shop@example.test", "bob@y.test"], cc: ["me@example.test", "carol@z.test"], subject: "Hello", read: true,
  archived: false, trashedAt: null, recipientLocal: "shop", tagIds: [],
  auth: null, hasAttachments: false, spam: false, spamScore: null, spamCheck: null, text: "line1\nline2", ...over,
});

beforeEach(() => vi.clearAllMocks());

describe("createDraft", () => {
  it("generates a 26 char ULID clientId once", () => {
    const d = createDraft({});
    expect(d.clientId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(createDraft({}).clientId).not.toBe(d.clientId);
  });
});

describe("sendDraft", () => {
  it("reuses the clientId across a retry after a network TypeError", async () => {
    ep.send.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce({ id: "i", threadId: "t", stored: true });
    const d = createDraft({ fromLocal: "me", to: ["a@b.test"] });
    const first = await sendDraft(d);
    expect(first).toMatchObject({ kind: "error", retryable: true });
    expect(await sendDraft(d)).toEqual({ kind: "sent", id: "i", threadId: "t", stored: true });
    expect(ep.send.mock.calls[0]![0].clientId).toBe(d.clientId);
    expect(ep.send.mock.calls[1]![0].clientId).toBe(d.clientId);
  });

  it("classifies errors", async () => {
    for (const [status, retryable] of [[502, true], [500, true], [400, false], [404, false], [409, false], [413, false]] as const) {
      ep.send.mockRejectedValueOnce(new ApiError(status, "x"));
      expect(await sendDraft(createDraft({}))).toMatchObject({ kind: "error", retryable });
    }
  });
});

describe("validateDraft", () => {
  const ok = () => createDraft({ fromLocal: "me", to: ["a@b.test"] });
  it("accepts a valid draft", () => expect(validateDraft(ok())).toBeNull());
  it("rejects 51 recipients", () => {
    const d = ok();
    d.to = Array.from({ length: 51 }, (_, i) => `u${i}@b.test`);
    expect(validateDraft(d)).not.toBeNull();
  });
  it("rejects 20 uploads", () => {
    const d = ok();
    d.uploads = Array.from({ length: 20 }, (_, i) => ({ id: `${i}`, filename: "f", size: 1 }));
    expect(validateDraft(d)).not.toBeNull();
  });
  it("rejects zero recipients and a bad fromLocal", () => {
    expect(validateDraft(createDraft({ fromLocal: "me" }))).not.toBeNull();
    expect(validateDraft({ ...ok(), fromLocal: "a b" })).not.toBeNull();
  });
});

describe("replyDraft", () => {
  it("reply-all excludes own addresses and keeps subject prefix single", () => {
    const d = replyDraft(meta({ subject: "Re: Hello" }), "replyAll", "example.test");
    expect(d.to).toEqual(["alice@x.test"]);
    expect(d.cc).toEqual(["bob@y.test", "carol@z.test"]);
    expect(d.subject).toBe("Re: Hello");
    expect(replyDraft(meta(), "replyAll", "example.test").subject).toBe("Re: Hello");
    expect(d.fromLocal).toBe("shop");
    expect(d.replyToMessageId).toBe("m1");
    expect(d.text).toContain("> line1\n> line2");
    expect(d.text).toContain("wrote:");
  });
  it("forward starts a new thread with Fwd:", () => {
    const d = replyDraft(meta(), "forward", "example.test");
    expect(d.subject).toBe("Fwd: Hello");
    expect(d.replyToMessageId).toBeUndefined();
    expect(d.to).toEqual([]);
  });
});

describe("header-injection hygiene", () => {
  it("replyDraft/createDraft collapse CR/LF in subject and fromName", () => {
    expect(replyDraft(meta({ subject: "Hel\r\nlo\n\nthere" }), "reply", "example.test").subject).toBe("Re: Hel lo there");
    const d = createDraft({ subject: "a\nb", fromName: "x\r\ny" });
    expect(d.subject).toBe("a b");
    expect(d.fromName).toBe("x y");
  });
  it("validateDraft rejects remaining CR/LF", () => {
    const d = createDraft({ fromLocal: "me", to: ["a@b.test"] });
    expect(validateDraft({ ...d, subject: "a\nb" })).not.toBeNull();
    expect(validateDraft({ ...d, fromName: "a\rb" })).not.toBeNull();
  });
});

describe("replyDraft targeting", () => {
  it("reply to an outbound message goes to its recipients from its sender local", () => {
    const d = replyDraft(meta({ direction: "out", fromAddr: "shop@example.test", to: ["bob@y.test"], cc: ["c@z.test"] }), "reply", "example.test");
    expect(d.to).toEqual(["bob@y.test"]);
    expect(d.cc).toEqual([]);
    expect(d.fromLocal).toBe("shop");
  });
  it("reply-all on outbound removes own addresses from to and cc, case-insensitively", () => {
    const d = replyDraft(
      meta({ direction: "out", fromAddr: "shop@example.test", to: ["Me@Example.TEST", "bob@y.test"], cc: ["SHOP@example.test", "c@z.test"] }),
      "replyAll",
      "Example.Test",
    );
    expect(d.to).toEqual(["bob@y.test"]);
    expect(d.cc).toEqual(["c@z.test"]);
  });
  it("reply-all on inbound excludes mixed-case own addresses", () => {
    const d = replyDraft(meta({ to: ["SHOP@Example.test", "bob@y.test"], cc: ["Me@EXAMPLE.test"] }), "replyAll", "example.test");
    expect(d.cc).toEqual(["bob@y.test"]);
  });
});
