import { type Page, type Route, expect, test } from "@playwright/test";

const now = Date.now();
const thread = { threadId: "a", latestId: "m1", latestAt: now, subject: "Long read", participants: ["Dana"], snippet: "", count: 1, unread: 0, recipientLocal: null, newAddress: false, tagIds: [], hasAttachments: false };
const message = { id: "m1", direction: "in", receivedAt: now, fromAddr: "dana@example.com", fromName: "Dana", to: ["me@example.test"], cc: [], subject: "Long read", read: true, archived: false, trashedAt: null, recipientLocal: null, tagIds: [], auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, hasAttachments: false };
const eml = [
  "From: Dana <dana@example.com>",
  "To: me@example.test",
  "Subject: Long read",
  "MIME-Version: 1.0",
  "Content-Type: text/html; charset=utf-8",
  "",
  '<div style="height:3000px">Top</div>',
].join("\r\n");

const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

async function openMail(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p === "/api/me") return json(route, { domain: "example.test", hostname: "mail.example.test", version: "0.1.0", sendingEnabled: true, vapidPublicKey: "" });
      if (p === "/api/threads") return json(route, { threads: [thread], nextCursor: null });
      if (p.startsWith("/api/threads/")) return json(route, { messages: [message] });
      if (p.endsWith("/raw")) return route.fulfill({ status: 200, contentType: "message/rfc822", body: eml });
      if (p === "/api/tags") return json(route, { tags: [] });
      if (p === "/api/badge") return json(route, { unread: 0 });
      if (p === "/api/notifications/latest") return json(route, { items: [] });
      return json(route, {});
    },
  );
  await page.goto("/view/inbox");
  await page.getByText("Long read").first().click();
  await expect.poll(async () => (await page.locator('iframe[title="Email content"]').boundingBox())?.height).toBeGreaterThan(3000);
}

/**
 * Chromium never showed the bug this guards against: on iPhones, sticky buttons inside the scrolling part sometimes
 * scrolled away with the mail. So also check that whatever scrolls the mail doesn't contain the buttons.
 */
async function expectButtonsOutsideScroller(page: Page) {
  const inside = await page.locator('iframe[title="Email content"]').evaluate((frame) => {
    const bar = document.querySelector('[aria-label="Conversation actions"]');
    for (let el = frame.parentElement; el; el = el.parentElement) if (el.scrollTop > 0) return el.contains(bar);
    return null;
  });
  expect(inside, "the buttons are outside the part that scrolls").toBe(false);
}

/** Scrolls with the wheel over the email, and checks the buttons sit right under the app's header and can be clicked. */
async function expectButtonsStay(page: Page) {
  const iframe = page.locator('iframe[title="Email content"]');
  const { width, height } = page.viewportSize()!;
  for (const by of [600, 1200]) {
    await page.mouse.move(width - 150, height - 200); // back over the email, after the clicks below
    const before = (await iframe.boundingBox())!.y;
    await page.mouse.wheel(0, by);
    await expect.poll(async () => (await iframe.boundingBox())!.y, "the mail scrolled").toBeCloseTo(before - by, 0);
    const header = (await page.locator("header.top").boundingBox())!;
    const bar = (await page.getByRole("toolbar", { name: "Conversation actions" }).boundingBox())!;
    expect(bar.y, "buttons stay under the header").toBeCloseTo(header.y + header.height, 0);
    for (const name of ["Reply", "Archive", "Trash"]) {
      // A trial click fails if anything, such as the email, covers the button.
      await page.locator(".thread").getByLabel(name, { exact: true }).click({ trial: true, timeout: 2000 });
    }
  }
  await expectButtonsOutsideScroller(page);
}

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the buttons of an open mail stay in view while it scrolls", async ({ page }) => {
    await openMail(page);
    await expectButtonsStay(page);
  });

  test("the buttons stay in view while a zoomed-in mail scrolls", async ({ page }) => {
    await openMail(page);
    const cdp = await page.context().newCDPSession(page);
    const fingers = (apart: number) => [{ x: 195 - apart, y: 500, id: 0 }, { x: 195 + apart, y: 500, id: 1 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(40) });
    for (let apart = 50; apart <= 100; apart += 10) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(apart) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.locator("[data-zoomed]")).toBeVisible();
    await expectButtonsStay(page);
  });
});

test.describe("desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("the buttons of an open mail stay in view while it scrolls", async ({ page }) => {
    await openMail(page);
    await expectButtonsStay(page);
  });
});
