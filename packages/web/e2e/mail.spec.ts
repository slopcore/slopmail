import { devices, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");
const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

async function deliver(file: string) {
  // Wrangler's local email handler endpoint (wrangler 4.x): /cdn-cgi/local/email
  const r = await fetch("http://localhost:8787/cdn-cgi/local/email?from=a%40b.example&to=me%40example.test", {
    method: "POST",
    body: readFileSync(resolve(fixtures, file)),
  });
  expect(r.status, await r.clone().text()).toBeLessThan(300);
}

async function addPasskeyAuthenticator(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
}

test.describe.serial("slopmail in a real browser", () => {
  let context: BrowserContext;
  let page: Page;
  const requests: string[] = [];
  const dialogs: string[] = [];
  const failures: string[] = [];
  const networkHits: string[] = [];

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    page.on("request", (r) => requests.push(r.url()));
    page.on("requestfailed", (r) => failures.push(`${r.url()} ${r.failure()?.errorText}`));
    page.on("dialog", async (d) => {
      dialogs.push(d.message());
      await d.dismiss();
    });
    await addPasskeyAuthenticator(context, page);
  });
  test.afterEach(() => {
    expect(dialogs, "no dialog may ever appear").toEqual([]);
  });
  test.afterAll(async () => context.close());

  test("enroll creates a passkey and lands in the inbox", async () => {
    await page.goto(`/enroll#${process.env.E2E_ENROLL_TOKEN}`);
    await page.getByRole("button", { name: "Create passkey" }).click();
    await expect(page).toHaveURL(/\/view\/inbox$/);
  });

  test("login with passkey returns to the requested page", async () => {
    await context.clearCookies();
    await page.goto("/thread/x");
    await expect(page).toHaveURL(/\/login\?next=(%2F|\/)thread(%2F|\/)x$/);
    await page.getByRole("button", { name: "Sign in with passkey" }).click();
    await expect(page).toHaveURL(/\/thread\/x$/);
  });

  test("delivered mail shows in the inbox and opens", async () => {
    await deliver("plain.eml");
    await page.goto("/view/inbox");
    await page.reload();
    await page.getByText("hello", { exact: true }).first().click();
    await expect(page.frameLocator('iframe[title="Email content"]').getByText("Hi there")).toBeVisible();
  });

  test("hostile email is neutralised and remote images are opt-in", async () => {
    await context.route(/^https?:\/\/(?!localhost)/, (route) => {
      networkHits.push(route.request().url());
      if (route.request().url().includes("canary-control.example")) return route.fulfill({ status: 204 });
      return route.fulfill({ status: 200, contentType: "image/png", body: PNG_1x1 });
    });
    await deliver("hostile.eml");
    await page.goto("/view/inbox");
    await page.reload();
    await page.getByText("hostile", { exact: true }).first().click();

    const frame = page.frameLocator('iframe[title="Email content"]');
    await expect(frame.getByRole("link", { name: "ok" })).toBeVisible();
    const loadBtn = page.getByRole("button", { name: "Load 4 images" });
    await expect(loadBtn).toBeVisible();
    // The frame is sandboxed, so settle on the app's own network going quiet rather than sleeping.
    await page.waitForLoadState("networkidle");

    const external = () => requests.filter((u) => new URL(u).hostname !== "localhost");
    // Chromium still reports attempts the iframe CSP refused (errorText "csp"); none may reach the network.
    expect(networkHits, "no external request reached the network before opt-in").toEqual([]);
    for (const u of external()) expect(failures, `${u} must be CSP-blocked`).toContain(`${u} csp`);
    expect(failures.filter((f) => f.endsWith(" csp")).length, "CSP probe must observe a blocked attempt").toBeGreaterThan(0);

    // Sanitised DOM: nothing executable, nothing that can navigate or submit.
    for (const sel of ["script", "iframe", "form", "link", "input", "object", "embed", "body meta", "body base", "[http-equiv=refresh]", "base[href]"]) {
      await expect(frame.locator(sel), `<${sel}> must not survive`).toHaveCount(0);
    }
    // The document head legitimately holds the app's own meta (charset/CSP/color-scheme) and <base target>.
    await expect(frame.locator('meta[http-equiv="Content-Security-Policy" i]')).toHaveCount(1);
    await expect(frame.locator("meta[http-equiv]")).toHaveCount(1); // no refresh or any other http-equiv
    await expect(frame.locator("base")).toHaveCount(1);
    await expect(frame.locator('[href^="javascript:" i]')).toHaveCount(0);
    await expect(frame.locator("[onerror], [onload], [onclick]")).toHaveCount(0);
    // Poke the neutered javascript: link; with scripts off and href stripped nothing may happen.
    const jslink = frame.locator("#jslink");
    await expect(jslink).toHaveCount(1);
    await expect(jslink).not.toHaveAttribute("href", /./);
    await jslink.click();

    await loadBtn.click();
    // The fixture's <img> carries both src (tracker.example) and srcset (t/1x.png); Chromium picks srcset.
    const allowed = ["https://evil/b.png", "https://evil/bg.png", "https://evil/bg2.png", "https://t/1x.png"];
    await expect.poll(() => [...new Set(networkHits)].sort()).toEqual(allowed);
    await page.waitForLoadState("networkidle");
    expect([...new Set(networkHits)].sort(), "exactly the opted-in images reached the network").toEqual(allowed);
    expect(requests.filter((u) => u.includes("canary.example")), "canary payloads never executed").toEqual([]);

    // Positive control on a CSP-free about:blank page (the app page's own CSP, script-src 'self', would refuse
    // inline scripts in an injected srcdoc frame, so it cannot serve as a control). Same listeners as `page`.
    const ctl = await context.newPage();
    const ctlRequests: string[] = [];
    const ctlFailures: string[] = [];
    ctl.on("request", (r) => ctlRequests.push(r.url()));
    ctl.on("requestfailed", (r) => ctlFailures.push(`${r.url()} ${r.failure()?.errorText}`));
    await ctl.goto("about:blank");
    const inject = (srcdoc: string) =>
      ctl.evaluate((doc) => {
        const f = document.createElement("iframe");
        f.setAttribute("sandbox", "allow-scripts");
        f.srcdoc = doc;
        document.body.append(f);
      }, srcdoc);
    const script = (path: string) => `<script>fetch("https://canary-control.example/${path}").catch(()=>{})</script>`;

    await inject(script("open"));
    await expect.poll(() => ctlRequests.includes("https://canary-control.example/open")).toBe(true);
    await expect.poll(() => networkHits.includes("https://canary-control.example/open")).toBe(true);

    // Frame CSP that allows the script but forbids fetch (connect-src 'none'): observe what Chromium reports.
    const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">`;
    await inject(csp + script("csp"));
    // Observed in Chromium: a fetch refused by connect-src emits NO request or requestfailed event (unlike
    // CSP-blocked <img> loads, which show up as requestfailed "csp"), and never reaches the network. So
    // "no canary event" alone cannot prove which layer stopped a payload: the canary assertions rely on the
    // DOM assertions + sanitizer unit tests for per-layer evidence, and the no-CSP control above proves that
    // frame-originated fetches would be observable.
    await ctl.waitForLoadState("networkidle");
    await ctl.evaluate(() => new Promise((r) => setTimeout(r, 500))); // let the blocked fetch settle
    expect(ctlRequests.filter((u) => u.endsWith("/csp"))).toEqual([]);
    expect(ctlFailures.filter((f) => f.includes("canary-control.example/csp"))).toEqual([]);
    expect(networkHits).not.toContain("https://canary-control.example/csp");
    await ctl.close();
  });

  test("new address banner can be dismissed with Keep in inbox", async () => {
    await page.goto("/view/inbox");
    // The inbox renders one banner per unreviewed thread (two mails from me@ so far).
    const banners = page.getByRole("group", { name: "New address me@" });
    await expect(banners.first()).toBeVisible();
    await banners.first().getByRole("button", { name: "Keep in inbox" }).click();
    await expect(banners).toHaveCount(0);
    await page.reload();
    await expect(page.getByText("hostile", { exact: true }).first()).toBeVisible();
    await expect(banners).toHaveCount(0);
  });

  test("wide mail is shrunk to fit a phone, and a pinch zooms the mail alone", async ({ browser }) => {
    await deliver("wide.eml");
    const phone = await browser.newContext({ ...devices["iPhone 13"], storageState: await context.storageState() });
    try {
      const p = await phone.newPage();
      await p.goto("/view/inbox");
      await p.getByText("wide offers", { exact: true }).first().click();
      const iframe = p.locator('iframe[title="Email content"]');
      const mail = p.frameLocator('iframe[title="Email content"]');
      await expect(mail.locator("body")).toHaveAttribute("style", /scale\(0\./);

      const size = await mail.locator("html").evaluate((el) => ({
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      }));
      expect(size.scrollWidth, "nothing to scroll sideways").toBe(size.clientWidth);
      expect(size.scrollHeight, "nothing cut off below").toBe(size.clientHeight);
      const frame = (await iframe.boundingBox())!;
      const right = (await mail.locator("#right").boundingBox())!;
      const last = (await mail.locator("#last").boundingBox())!;
      expect(right.x + right.width).toBeLessThanOrEqual(frame.x + frame.width);
      const gap = frame.y + frame.height - (last.y + last.height);
      expect(gap, "the frame ends where the message does").toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThan(20);
      // Still laid out for a phone: only the drawing is smaller.
      await expect(mail.locator("#phone")).toBeVisible();

      const cdp = await phone.newCDPSession(p);
      const touch = (type: string, points: { x: number; y: number }[]) =>
        cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: points.map((q, id) => ({ ...q, id })) });
      const y = Math.round(frame.y + 100);
      const fingers = (apart: number) => [{ x: 195 - apart, y }, { x: 195 + apart, y }];
      const pinch = async (from: number, to: number) => {
        await touch("touchStart", fingers(from));
        for (let i = 1; i <= 8; i++) await touch("touchMove", fingers(from + ((to - from) * i) / 8));
        await touch("touchEnd", []);
      };
      const archive = p.getByRole("button", { name: "Archive" });
      const button = (await archive.boundingBox())!;
      await pinch(40, 100);
      await expect.poll(async () => (await iframe.boundingBox())!.width).toBeCloseTo(frame.width * 2.5, 0);
      expect(await p.evaluate(() => visualViewport!.scale), "the app itself isn't zoomed").toBe(1);
      expect((await archive.boundingBox())!.width).toBe(button.width);
      expect(await mail.locator("html").evaluate((el) => el.clientWidth), "same layout").toBe(size.clientWidth);
      // What was between the fingers still is: (195, y) was 195 across and 100 down the message.
      const big = (await iframe.boundingBox())!;
      expect(big.x + 195 * 2.5).toBeCloseTo(195, -1);
      expect(big.y + 100 * 2.5).toBeCloseTo(y, -1);

      // Zoomed in, a drag from the left edge looks around instead of going back to the list.
      const url = p.url();
      await touch("touchStart", [{ x: 10, y }]);
      for (let x = 30; x <= 150; x += 20) await touch("touchMove", [{ x, y }]);
      await touch("touchEnd", []);
      await p.waitForTimeout(300);
      expect(p.url()).toBe(url);
      expect((await iframe.boundingBox())!.x).toBeGreaterThan(big.x + 50);

      // Back to normal size, taps still reach the message, and the buttons stay in view at its end.
      await pinch(120, 30);
      await expect.poll(async () => (await iframe.boundingBox())!.width).toBe(frame.width);
      await mail.locator("#last").evaluate((el) => el.scrollIntoView());
      await expect(archive).toBeInViewport();
      const link = (await mail.locator("#link").boundingBox())!;
      const popup = phone.waitForEvent("page");
      await p.touchscreen.tap(link.x + link.width / 2, link.y + link.height / 2);
      await expect(await popup).toHaveURL("http://localhost:8787/favicon.svg");

      // Holding a word selects it.
      const last2 = (await mail.locator("#last").boundingBox())!;
      const word = { x: last2.x + 10, y: last2.y + last2.height / 2 };
      await touch("touchStart", [word]);
      await p.waitForTimeout(700);
      await touch("touchEnd", []);
      expect(await mail.locator("html").evaluate((el) => el.ownerDocument.getSelection()!.toString().trim())).toBe("The");
    } finally {
      await phone.close();
    }
  });

  test("the mouse wheel over an email scrolls the page, not the email", async () => {
    await deliver("tall.eml");
    await page.goto("/view/inbox");
    await page.getByText("tall newsletter", { exact: true }).first().click();
    const iframe = page.locator('iframe[title="Email content"]');
    const root = page.frameLocator('iframe[title="Email content"]').locator("html");
    await expect.poll(async () => (await iframe.boundingBox())!.height).toBeGreaterThan(2000);
    expect(await root.evaluate((el) => el.scrollHeight - el.clientHeight), "nothing to scroll inside the email").toBe(0);
    const before = (await iframe.boundingBox())!;
    await page.mouse.move(before.x + 100, before.y + 100);
    await page.mouse.wheel(0, 200);
    await expect.poll(async () => (await iframe.boundingBox())!.y).toBeCloseTo(before.y - 200, 0);
  });

  test("compose explains sending is disabled", async () => {
    await page.goto("/compose");
    await expect(page.getByRole("alert").filter({ hasText: "Sending isn't set up" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  });
});
