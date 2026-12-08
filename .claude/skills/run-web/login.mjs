import { createRequire } from "node:module";
const require = createRequire(new URL("../../../packages/web/package.json", import.meta.url));
const { chromium } = require("@playwright/test");

const [url, shot] = process.argv.slice(2);
const browser = await chromium.launch({ channel: "chrome", headless: false });
const page = await (await browser.newContext({ viewport: null })).newPage();
const cdp = await page.context().newCDPSession(page);
await cdp.send("WebAuthn.enable");
await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});
await page.goto(url);
await page.getByLabel("Device name").fill("Dev test browser");
await page.getByRole("button", { name: /create passkey/i }).click();
await page.waitForURL((u) => !u.pathname.startsWith("/enroll"));
await page.waitForTimeout(1500);
await page.screenshot({ path: shot });
console.log("SIGNED IN", page.url());
await new Promise((r) => browser.on("disconnected", r));
