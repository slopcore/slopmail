import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { getOrCreateRule, normaliseLocal } from "../src/ingest/rules";

describe("normaliseLocal", () => {
  it("lowercases and strips domain", () => {
    expect(normaliseLocal("Amazon@EXAMPLE.COM")).toBe("amazon");
    expect(normaliseLocal("amazon+x@example.com")).toBe("amazon+x");
  });
  it("handles brackets, whitespace, and no @", () => {
    expect(normaliseLocal(" <Foo@x.com> ")).toBe("foo");
    expect(normaliseLocal("FOO")).toBe("foo");
    expect(normaliseLocal("a@b@c.com")).toBe("a@b");
  });
});

describe("getOrCreateRule", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM addresses");
  });
  it("inserts unreviewed inbox rule and keeps first_seen", async () => {
    const r = await getOrCreateRule(env.DB, "amazon", 1000);
    expect(r).toEqual({ localPart: "amazon", action: "inbox", tagId: null, skipInbox: false, reviewed: false, created: true });
    expect((await getOrCreateRule(env.DB, "amazon", 1500)).created).toBe(false);
    await getOrCreateRule(env.DB, "amazon", 2000);
    const row = await env.DB.prepare("SELECT first_seen FROM addresses WHERE local_part='amazon'").first<{ first_seen: number }>();
    expect(row!.first_seen).toBe(1000);
  });
  it("normalised variants share one row", async () => {
    await getOrCreateRule(env.DB, normaliseLocal("AMAZON@x"), 1);
    await getOrCreateRule(env.DB, "amazon", 2);
    const c = await env.DB.prepare("SELECT count(*) AS c FROM addresses").first<{ c: number }>();
    expect(c!.c).toBe(1);
  });
});
