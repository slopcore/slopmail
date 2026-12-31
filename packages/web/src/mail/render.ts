import DOMPurify from "dompurify";

const INLINE_CAP = 5 * 1024 * 1024;
const REMOTE = /^\s*https?:/i;
const SAFE_HREF = new Set(["http:", "https:", "mailto:"]);
const MOVED = ["src", "srcset", "background", "poster", "href", "xlink-href"];
const REMOTE_STRICT = /^https?:\/\//i;

/**
 * Sanitize email HTML. Remote src/srcset/background/poster are moved to data-sm-* so they
 * can be restored only on opt-in; <style> blocks survive (CSS url() loads are blocked by the
 * iframe CSP, not here).
 */
export function sanitizeEmailHtml(html: string, inline: Map<string, string>): { html: string; remoteCount: number } {
  let remoteCount = 0;
  let inlineBytes = 0;

  const onAttr = (node: Element, data: { attrName: string; attrValue: string; keepAttr?: boolean }) => {
    const name = data.attrName;
    // Email-supplied data-sm-* would be promoted on restore; only this hook may set them.
    if (name.startsWith("data-sm-")) {
      data.keepAttr = false;
      return;
    }
    const tag = node.nodeName.toLowerCase();
    if (name === "href" || name === "xlink:href") {
      if (tag === "use") {
        data.keepAttr = false;
      } else if (tag === "image") {
        const v = data.attrValue ?? "";
        if (REMOTE.test(v)) {
          remoteCount++;
          node.setAttribute(`data-sm-${name.replace(":", "-")}`, v.trim());
          data.keepAttr = false;
        } else if (!/^\s*data:image\//i.test(v)) {
          data.keepAttr = false;
        }
      }
      return;
    }
    if (!MOVED.includes(name)) return;
    const value = data.attrValue ?? "";
    if (REMOTE.test(value) || (name === "srcset" && /https?:/i.test(value))) {
      remoteCount++;
      node.setAttribute(`data-sm-${name}`, value.trim());
      data.keepAttr = false;
      return;
    }
    if (name !== "src") {
      // Non-remote srcset/background/poster: keep only inert data:image values.
      if (!/^\s*data:image\//i.test(value)) data.keepAttr = false;
      return;
    }
    const cid = /^\s*cid:(.*)$/i.exec(value);
    if (cid) {
      const key = cid[1]!.trim().replace(/^<|>$/g, "");
      const url = inline.get(key);
      if (url && inlineBytes + url.length <= INLINE_CAP) {
        inlineBytes += url.length;
        data.attrValue = url;
      } else {
        data.keepAttr = false;
      }
      return;
    }
    if (!/^\s*data:image\//i.test(value)) data.keepAttr = false;
  };

  const onAfter = (node: Element) => {
    const tag = node.nodeName.toLowerCase();
    if (tag === "a" || tag === "area") {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
      for (const attr of ["href", "xlink:href"]) {
        const href = node.getAttribute(attr);
        if (href === null) continue;
        let ok = false;
        try {
          // No base: relative, fragment and protocol-relative URLs must not resolve against the app origin.
          ok = SAFE_HREF.has(new URL(href.trim()).protocol);
        } catch { /* invalid or relative */ }
        if (!ok) node.removeAttribute(attr);
      }
    }
  };

  DOMPurify.addHook("uponSanitizeAttribute", onAttr as never);
  DOMPurify.addHook("afterSanitizeAttributes", onAfter as never);
  try {
    const out = DOMPurify.sanitize(html, {
      FORBID_TAGS: ["script", "base", "meta", "link", "form", "input", "button", "textarea", "select",
        "object", "embed", "iframe", "frame", "frameset"],
      FORBID_ATTR: ["srcdoc", "formaction"],
      ADD_ATTR: ["target"],
      FORCE_BODY: true,
      ALLOW_DATA_ATTR: true,
      RETURN_DOM_FRAGMENT: false,
      RETURN_DOM: false,
    }) as string;
    return { html: out, remoteCount };
  } finally {
    DOMPurify.removeHook("uponSanitizeAttribute", onAttr as never);
    DOMPurify.removeHook("afterSanitizeAttributes", onAfter as never);
  }
}

// Defaults for mail that styles nothing itself, instead of the browser's Times. :where() has no specificity, and a
// font set on an element beats an inherited one, so the sender's own styles always win. System fonts only: no requests.
const BASE_STYLE =
  `:where(html){background:#fff;color:#111;` +
  `font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;line-height:1.5}` +
  // The frame is sized to its content (EmailFrame), so the content must not take its height from the frame, and the
  // wheel must always reach the page. In a layer because there !important also beats the sender's own !important:
  // "html,body{height:100%!important}" is common in mail.
  `@layer{html,body{height:auto!important;min-height:0!important;max-height:none!important;overscroll-behavior:auto!important}}`;

/**
 * `safariLinks` points web links at Safari (see linksOpenInSafari). They navigate the top window because a new
 * window would be the blank sheet again and the app's frame-src stops the scheme inside the frame. It can't be a
 * click listener: WebKit doesn't run those in a sandbox without allow-scripts (bugs.webkit.org/show_bug.cgi?id=218086).
 */
export function buildSrcdoc(sanitizedHtml: string, opts: { allowRemote: boolean; safariLinks?: boolean }): string {
  let body = sanitizedHtml;
  if (opts.allowRemote || opts.safariLinks) {
    const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${sanitizedHtml}</body></html>`, "text/html");
    for (const name of opts.allowRemote ? MOVED : []) {
      for (const el of Array.from(doc.querySelectorAll(`[data-sm-${name}]`))) {
        const v = el.getAttribute(`data-sm-${name}`)!;
        el.removeAttribute(`data-sm-${name}`);
        const ok = name === "srcset" ? /^\s*https?:\/\//i.test(v) : REMOTE_STRICT.test(v.trim());
        if (ok) el.setAttribute(name === "xlink-href" ? "xlink:href" : name, v);
      }
    }
    for (const el of opts.safariLinks ? Array.from(doc.querySelectorAll("a, area")) : []) {
      for (const attr of ["href", "xlink:href"]) {
        const href = el.getAttribute(attr)?.trim();
        if (!href || !REMOTE.test(href)) continue;
        el.setAttribute(attr, `x-safari-${new URL(href).href}`);
        el.setAttribute("target", "_top");
      }
    }
    body = doc.body.innerHTML;
  }
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${opts.allowRemote ? " https:" : ""}; font-src data:`;
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<meta name="color-scheme" content="light">` +
    `<base target="_blank">` +
    `<style>${BASE_STYLE}</style></head><body>${body}</body></html>`
  );
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// Plain text has no layout of its own but its spacing: logs, stack traces and tables need a fixed-width font and their
// indentation. Long lines still wrap.
const TEXT_STYLE = "white-space:pre-wrap;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px";

export function textToHtml(text: string): string {
  const re = /https?:\/\/[^\s<>"']+/g;
  let out = "";
  let last = 0;
  for (const m of text.matchAll(re)) {
    let url = m[0];
    const trail = /[.,;:!?)\]]+$/.exec(url);
    if (trail) url = url.slice(0, -trail[0].length);
    out += esc(text.slice(last, m.index)) +
      `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    last = m.index! + url.length;
  }
  out += esc(text.slice(last));
  return `<div style="${TEXT_STYLE}">${out.replace(/\r\n?/g, "\n")}</div>`;
}
