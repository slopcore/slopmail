// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildSrcdoc, sanitizeEmailHtml, textToHtml } from "../src/mail/render";
import { parseRawMessage } from "../src/mail/parse";

const files = import.meta.glob("./fixtures/*.eml", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const hostileHtml = async () => {
  const m = await parseRawMessage(new TextEncoder().encode(files["./fixtures/hostile.eml"]!).buffer as ArrayBuffer);
  return m.html!;
};

describe("sanitizeEmailHtml", () => {
  it("neutralises hostile HTML", async () => {
    const { html, remoteCount } = sanitizeEmailHtml(await hostileHtml(), new Map());
    for (const bad of ["<script", "onerror", "javascript:", "<meta", "<form", "<base", "<link", "<iframe", "<input"]) {
      expect(html.toLowerCase()).not.toContain(bad);
    }
    // Real attributes only: data-sm-src="https://..." is the intended parked form.
    expect(html).not.toMatch(/(?<![\w-])src="https:\/\//);
    expect(html).not.toMatch(/(?<![\w-])srcset="https:\/\//);
    expect(html).not.toMatch(/(?<![\w-])background="https:\/\//);
    expect(html).toContain('data-sm-src="https://tracker.example/p.gif"');
    expect(html).toContain("data-sm-background=");
    expect(remoteCount).toBeGreaterThanOrEqual(2);
    expect(html).toMatch(/<a [^>]*href="https:\/\/ok\.example"[^>]*>/);
    const ok = html.match(/<a [^>]*href="https:\/\/ok\.example"[^>]*>/)![0];
    expect(ok).toContain('target="_blank"');
    expect(ok).toContain('rel="noopener noreferrer"');
  });

  it("applies the link rule to <area href>", () => {
    const out = sanitizeEmailHtml('<map name="m"><area href="/x"><area href="//e"><area href="https://ok"></map>', new Map()).html;
    const doc = new DOMParser().parseFromString(out, "text/html");
    const areas = Array.from(doc.querySelectorAll("area"));
    expect(areas.map((a) => a.getAttribute("href"))).toEqual([null, null, "https://ok"]);
    expect(areas[2]!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(areas[2]!.getAttribute("target")).toBe("_blank");
  });

  it("keeps a head <style> block", async () => {
    const { html } = sanitizeEmailHtml("<html><head><style>.x{color:red}</style></head><body><p class=x>hi</p></body></html>", new Map());
    expect(html).toContain("<style>");
    expect(html).toContain(".x{color:red}");
  });

  it("removes unknown cid and non-image data src, allows data:image", () => {
    const { html } = sanitizeEmailHtml(
      '<img src="cid:nope"><img src="data:image/gif;base64,R0lGOD"><img src="ftp://x/y"><img src="data:text/html,x">', new Map());
    expect(html).not.toContain("cid:");
    expect(html).not.toContain("ftp:");
    expect(html).not.toContain("text/html");
    expect(html).toContain('src="data:image/gif;base64,R0lGOD"');
  });

  it("rewrites remote poster", () => {
    const { html, remoteCount } = sanitizeEmailHtml('<video poster="https://t/p.png"></video>', new Map());
    expect(html).not.toContain(' poster="https');
    expect(html).toContain('data-sm-poster="https://t/p.png"');
    expect(remoteCount).toBe(1);
  });

  it("does not share remoteCount across calls and strips non-http hrefs", () => {
    const a = sanitizeEmailHtml('<img src="https://a/1.png"><a href="ftp://x">f</a>', new Map());
    const b = sanitizeEmailHtml("<p>none</p>", new Map());
    expect(a.remoteCount).toBe(1);
    expect(a.html).not.toContain("ftp:");
    expect(b.remoteCount).toBe(0);
  });

  it("stops inlining cid images past the 5 MiB cap", () => {
    const big = "data:image/png;base64," + "A".repeat(3 * 1024 * 1024);
    const inline = new Map([["a", big], ["b", big]]);
    const { html } = sanitizeEmailHtml('<img src="cid:a"><img src="cid:b">', inline);
    expect(html.match(/src="data:image/g)).toHaveLength(1);
  });
});

describe("link and SVG hardening", () => {
  it("drops relative, fragment and protocol-relative hrefs; keeps https and mailto", () => {
    const { html } = sanitizeEmailHtml(
      '<a href="rel/path">1</a><a href="#frag">2</a><a href="/abs">3</a><a href="//evil.example/x">4</a><a href="https://a.example">5</a><a href="mailto:x@y.z">6</a>', new Map());
    expect(html).not.toContain("rel/path");
    expect(html).not.toContain("#frag");
    expect(html).not.toContain('"/abs"');
    expect(html).not.toContain("evil.example");
    expect(html).toContain('href="https://a.example"');
    expect(html).toContain('href="mailto:x@y.z"');
  });

  it("applies the link rules to SVG <a>", () => {
    const { html } = sanitizeEmailHtml(
      '<svg><a href="javascript:alert(1)"><text>x</text></a><a href="rel"><text>y</text></a><a href="https://ok.example"><text>z</text></a></svg>', new Map());
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain('href="rel"');
    expect(html).toMatch(/<a [^>]*href="https:\/\/ok\.example"/);
    expect(html.match(/rel="noopener noreferrer"/g)).toHaveLength(3);
  });

  it("parks remote SVG image href and drops use href", () => {
    const { html, remoteCount } = sanitizeEmailHtml(
      '<svg><image href="https://t/a.png"></image><image xlink:href="https://t/b.png"></image><image href="/rel.png"></image><use href="#x"></use><use xlink:href="https://t/c.svg"></use></svg>', new Map());
    expect(remoteCount).toBe(2);
    expect(html).toContain('data-sm-href="https://t/a.png"');
    expect(html).not.toMatch(/(?<![\w-])(xlink:)?href="https?:/);
    expect(html).not.toContain("/rel.png");
    expect(html).not.toContain("<use href");
    expect(html).not.toContain("c.svg");
    const out = buildSrcdoc(html, { allowRemote: true });
    expect(out).toContain('href="https://t/a.png"');
  });

  it("does not promote email-supplied data-sm-* attributes", () => {
    const { html } = sanitizeEmailHtml(
      '<img data-sm-src="javascript:alert(1)"><table data-sm-background="//evil"><tr><td>x</td></tr></table><img data-sm-src="https://evil/x.png">', new Map());
    expect(html).not.toContain("data-sm-");
    const out = buildSrcdoc(html, { allowRemote: true });
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("evil");
    // Defence in depth: restore itself only promotes remote http(s) values.
    const forged = buildSrcdoc('<img data-sm-src="javascript:alert(1)"><table data-sm-background="//evil"></table>', { allowRemote: true });
    expect(forged).not.toContain("javascript:");
    expect(forged).not.toContain("evil");
  });
});

describe("buildSrcdoc", () => {
  it("blocks remote by default", () => {
    const s = buildSrcdoc('<img data-sm-src="https://tracker.example/p.gif">', { allowRemote: false });
    expect(s).toContain("img-src data:;");
    expect(s).not.toContain("img-src data: https:");
    expect(s).toContain("default-src 'none'");
    expect(s).toContain('name="color-scheme" content="light"');
    expect(s).not.toContain(' src="https://');
  });

  it("restores remote on opt-in", () => {
    const s = buildSrcdoc('<img data-sm-src="https://tracker.example/p.gif" data-sm-srcset="https://t/1x.png 1x">', { allowRemote: true });
    expect(s).toContain("img-src data: https:");
    expect(s).toContain('src="https://tracker.example/p.gif"');
    expect(s).toContain('srcset="https://t/1x.png 1x"');
  });
});

describe("textToHtml", () => {
  it("escapes, linkifies and keeps line breaks", () => {
    expect(textToHtml("<b>hi</b> https://x.example")).toContain(
      '&lt;b&gt;hi&lt;/b&gt; <a href="https://x.example" target="_blank" rel="noopener noreferrer">https://x.example</a>');
    expect(textToHtml("a\r\nb")).toContain(">a\nb</div>");
  });
  it("keeps indentation, in a fixed-width font", () => {
    const html = textToHtml("Error\n  at getUser");
    expect(html).toContain("Error\n  at getUser");
    expect(html).toMatch(/^<div style="white-space:pre-wrap;[^"]*monospace[^"]*">/);
  });
});

describe("buildSrcdoc default font", () => {
  it("sets a sans-serif default that the mail's own styles override", () => {
    const doc = buildSrcdoc("<p style='font-family:Georgia'>hi</p>", { allowRemote: false });
    expect(doc).toMatch(/:where\(html\)\{[^}]*font-family:system-ui[^}]*sans-serif/);
    expect(doc).toContain("font-family:Georgia");
  });
});
