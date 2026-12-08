import { beforeEach, describe, expect, it, vi } from "vitest";

const ep = vi.hoisted(() => ({ rawMessage: vi.fn(), me: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);
const parse = vi.hoisted(() => ({
  parseRawMessage: vi.fn(),
  parseSentManifest: vi.fn(),
  buildInlineMap: vi.fn(async () => new Map()),
}));
vi.mock("../src/mail/parse", () => parse);

import { MAX_BYTES, MAX_ENTRIES, cacheStats, clearRawCache, loadMessage } from "../src/mail/rawCache";
import { clearSession } from "../src/session";

const msg = (ok = true, size = 0) => ({
  ok, subject: "", from: null, to: [], cc: [], date: null, html: null, text: "t",
  attachments: size ? [{ filename: "a", mimeType: "x/y", size, contentId: null, inline: false, blob: () => new Blob() }] : [],
});
const m = (id: string) => ({ id, direction: "in" as const });

beforeEach(() => {
  clearRawCache();
  vi.clearAllMocks();
  ep.rawMessage.mockImplementation(async () => new Response(new ArrayBuffer(8)));
  parse.parseRawMessage.mockResolvedValue(msg());
});

describe("rawCache", () => {
  it("is cleared by clearSession", async () => {
    await loadMessage(m("a"));
    expect(cacheStats().entries).toBe(1);
    clearSession();
    expect(cacheStats().entries).toBe(0);
    await loadMessage(m("a"));
    expect(ep.rawMessage).toHaveBeenCalledTimes(2);
  });

  it("evicts oldest beyond the entry cap, keeping recently used", async () => {
    for (let i = 0; i < MAX_ENTRIES; i++) await loadMessage(m(`m${i}`));
    await loadMessage(m("m0")); // refresh recency
    await loadMessage(m("extra"));
    expect(cacheStats().entries).toBe(MAX_ENTRIES);
    ep.rawMessage.mockClear();
    await loadMessage(m("m0"));
    expect(ep.rawMessage).not.toHaveBeenCalled();
    await loadMessage(m("m1")); // evicted
    expect(ep.rawMessage).toHaveBeenCalledTimes(1);
  });

  it("evicts by approximate bytes", async () => {
    parse.parseRawMessage.mockResolvedValue(msg(true, MAX_BYTES / 2 + 1));
    await loadMessage(m("a"));
    await loadMessage(m("b"));
    expect(cacheStats().entries).toBe(1);
  });

  it("drops raw bytes once a message parses ok but keeps them for the fallback", async () => {
    expect((await loadMessage(m("ok"))).raw).toBeNull();
    parse.parseRawMessage.mockResolvedValue({ ...msg(false), rawText: "x" });
    expect((await loadMessage(m("bad"))).raw).toBeInstanceOf(ArrayBuffer);
  });
});
