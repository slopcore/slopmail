import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Page, type Route, expect, test } from "@playwright/test";

const SHOTS = process.env.SHOTS ?? resolve(import.meta.dirname, "test-results/screens");
const now = Date.now();
const LONG = "Re: Fwd: " + "Supercalifragilisticexpialidocious".repeat(4);

const tags = [
  { id: "t1", name: "receipts", color: null },
  { id: "t2", name: "family-and-friends-from-the-old-neighbourhood", color: null },
];
const threads = [
  { threadId: "a", latestId: "m1", latestAt: now - 6e5, subject: "Saturday plans?", participants: ["Dana Whitfield"], snippet: "Are we still on for the market? I can bring the folding table if you bring coffee.", count: 1, unread: 1, recipientLocal: null, newAddress: false, tagIds: [], hasAttachments: false },
  { threadId: "b", latestId: "m2", latestAt: now - 3.6e6, subject: "Your invoice is ready", participants: ["Cloudflare"], snippet: "Invoice #4471 for December", count: 1, unread: 1, recipientLocal: "billing", newAddress: true, tagIds: ["t1"], hasAttachments: true },
  { threadId: "c", latestId: "m3", latestAt: now - 9e7, subject: LONG, participants: ["averyveryverylongsendername@an-extremely-long-domain-name.example"], snippet: "x".repeat(200), count: 3, unread: 0, recipientLocal: null, newAddress: false, tagIds: ["t2"], hasAttachments: false },
  { threadId: "d", latestId: "m4", latestAt: now - 2e8, subject: "[slopcore/slopmail] CI passed", participants: ["GitHub"], snippet: "All checks have passed on main", count: 1, unread: 0, recipientLocal: null, newAddress: false, tagIds: [], hasAttachments: false },
];
const message = { id: "m1", direction: "in", receivedAt: now - 6e5, fromAddr: "dana@example.com", fromName: "Dana Whitfield", to: ["me@example.test"], cc: [], subject: "Saturday plans?", read: true, archived: false, trashedAt: null, recipientLocal: null, tagIds: ["t1"], auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, hasAttachments: false };
const eml = [
  "From: Dana Whitfield <dana@example.com>",
  "To: me@example.test",
  "Subject: Saturday plans?",
  "Date: Tue, 08 Dec 2026 09:41:00 +0000",
  "MIME-Version: 1.0",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>Hi! Are we still on for the market on Saturday? I can bring the folding table if you bring coffee.</p><p>&mdash; D</p>",
].join("\r\n");

// Made by the Worker's checks against a half-set-up fake zone, so every status shows.
const domainReport = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/domain-report.json"), "utf8")) as unknown;

const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

async function mockApi(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p === "/api/me") return json(route, { domain: "example.test", hostname: "mail.example.test", version: "0.1.2", sendingEnabled: true, vapidPublicKey: "" });
      if (p === "/api/threads") return json(route, { threads, nextCursor: null });
      if (p.startsWith("/api/threads/")) return json(route, { messages: [message] });
      if (p.endsWith("/raw")) return route.fulfill({ status: 200, contentType: "message/rfc822", body: eml });
      if (p === "/api/spam/settings") return json(route, { enabled: true, threshold: 0.8, available: true });
      if (p === "/api/spam/allow") return json(route, { addresses: [{ address: "dana@example.com", createdAt: now }] });
      if (p === "/api/search") return json(route, { threads, nextCursor: null });
      if (p === "/api/spam/senders") return json(route, { senders: [{ address: "deals@shop.example", received: 14, markedSpam: 3, markedNotSpam: 0 }, { address: "averyveryverylongsendername@an-extremely-long-domain-name.example", received: 2, markedSpam: 0, markedNotSpam: 1 }], next: null });
      if (p === "/api/spam/trusted") return json(route, { addresses: ["dana@example.com", "sam@example.com"], next: null });
      if (p === "/api/tags") return json(route, { tags });
      if (p === "/api/addresses") return json(route, { addresses: [{ localPart: "billing", action: "inbox", tagId: null, skipInbox: false, reviewed: false, firstSeen: now, messageCount: 3, droppedCount: 0 }, { localPart: "newsletters", action: "tag", tagId: "t1", skipInbox: true, reviewed: true, firstSeen: now, messageCount: 41, droppedCount: 0 }], nextCursor: null });
      if (p === "/api/settings/passkeys") return json(route, { passkeys: [{ id: "k1", name: "Laptop", transports: [], created_at: now, last_used_at: now }] });
      if (p === "/api/settings/sessions") return json(route, { sessions: [{ id_hash: "s1", passkey_id: "k1", user_agent: "Chrome on macOS", created_at: now, expires_at: now + 9e8, current: true }] });
      if (p === "/api/update") return json(route, { current: "0.1.2", latest: "0.2.0", checkedAt: now, updateAvailable: true, canApply: true, needsCli: false, cliCommand: "npx slopmail example.test", checkError: null });
      if (p === "/api/domain") return json(route, domainReport);
      if (p === "/api/badge") return json(route, { unread: 2 });
      if (p === "/api/notifications/latest") return json(route, { items: [] });
      return json(route, {});
    },
  );
}

const SCREENS = ["/login", "/view/inbox", "/view/inbox/thread/a", "/compose", "/settings", "/settings#tags", "/settings#addresses", "/settings#domain"];
const SIZES = [
  { name: "desktop", width: 1280, height: 800, zoom: false },
  { name: "phone", width: 390, height: 844, zoom: false },
  { name: "phone200", width: 390, height: 844, zoom: true },
];

for (const theme of ["light", "dark"] as const)
  for (const size of SIZES)
    test(`${theme} ${size.name}`, async ({ page }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.addInitScript((t) => localStorage.setItem("slopmail.theme", t), theme);
      await mockApi(page);
      for (const path of SCREENS) {
        if (size.zoom && path !== "/view/inbox" && path !== "/compose") continue;
        await page.goto(path);
        await page.waitForLoadState("networkidle");
        if (size.zoom) await page.addStyleTag({ content: "html { font-size: 200% }" });
        await page.waitForTimeout(250);
        const name = `${theme}-${size.name}-${path.replace(/[\/#]/g, "_").replace(/^_/, "")}.png`;
        await page.screenshot({ path: resolve(SHOTS, name) });
      }
      if (size.name === "phone") {
        await page.goto("/view/inbox");
        await page.waitForLoadState("networkidle");
        await page.getByRole("button", { name: "Menu" }).click();
        await page.waitForTimeout(400);
        await page.screenshot({ path: resolve(SHOTS, `${theme}-phone-nav.png`) });
      }
    });

test("search stays usable in the top bar at 200% text on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page);
  await page.goto("/view/inbox");
  await page.waitForLoadState("networkidle");
  await page.addStyleTag({ content: "html { font-size: 200% }" });
  const box = await page.getByRole("searchbox", { name: "Search mail" }).boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(160);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
});

test("a short folder doesn't scroll on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page);
  await page.goto("/view/inbox");
  await page.waitForLoadState("networkidle");
  const sizes = await page.evaluate(() => {
    const doc = document.scrollingElement!;
    const main = document.querySelector(".main")!;
    return { doc: doc.scrollHeight - doc.clientHeight, main: main.scrollHeight - main.clientHeight };
  });
  expect(sizes).toEqual({ doc: 0, main: 0 });
});

test("wordmark shows beside the logo on wide screens only", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/view/inbox");
  await expect(page.locator(".top .wordmark")).toHaveText("slopmail");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".top .wordmark")).toHaveCount(0);
  await expect(page.locator(".top img.logo")).toBeVisible();
});

// iPhone 13 (390×844) with Larger Text: <meta name="text-scale"> makes rem follow the iOS text size, so a bigger
// root font size stands in for it. 135% is the largest standard size, 200% and 310% are Accessibility sizes.
for (const theme of ["light", "dark"] as const)
  test(`settings fits an iPhone 13 with Larger Text (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((t) => localStorage.setItem("slopmail.theme", t), theme);
    await mockApi(page);
    for (const scale of [100, 135, 200, 310])
      for (const path of ["/settings", "/settings#general", "/settings#account"]) {
        await page.goto(path);
        await page.waitForLoadState("networkidle");
        await page.addStyleTag({ content: `html { font-size: ${scale}% }` });
        await page.waitForTimeout(250);
        const overflow = await page.evaluate(() => {
          const main = document.querySelector(".main")!;
          return Math.max(document.scrollingElement!.scrollWidth - innerWidth, main.scrollWidth - main.clientWidth);
        });
        expect(overflow, `${path} at ${scale}%`).toBeLessThanOrEqual(0);
        if (path === "/settings") await expect(page.getByRole("link", { name: /Updates/ })).toBeVisible();
        else await expect(page.getByRole("link", { name: "Settings", exact: true }).first()).toBeVisible();
        await page.screenshot({ path: resolve(SHOTS, `${theme}-iphone13-${scale}-${path.replace(/[\/#]/g, "_").replace(/^_/, "")}.png`) });
      }
  });
