import { defineConfig } from "@playwright/test";

// Layout checks that need a real browser: the Vite dev server with the API mocked in the spec. Runs in CI
// (test.yml) with the Chrome that is already on GitHub's runners; elsewhere with Playwright's own Chromium.
export default defineConfig({
  testDir: ".",
  testMatch: "*.layout.ts",
  fullyParallel: true,
  retries: 0,
  timeout: 30_000,
  reporter: [["list"]],
  outputDir: "./test-results",
  use: { baseURL: "http://localhost:5398", channel: process.env.CI ? "chrome" : undefined },
  webServer: { command: "npx vite --port 5398 --strictPort", url: "http://localhost:5398", reuseExistingServer: !process.env.CI },
});
