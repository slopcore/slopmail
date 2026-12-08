import { defineConfig, devices } from "@playwright/test";

// Theme screenshot sweep: the Vite dev server with the API mocked in the spec. Not a CI gate.
// Run: npx playwright test -c e2e/screens.config.ts   (SHOTS=/some/dir to choose where the PNGs go)
export default defineConfig({
  testDir: ".",
  testMatch: "*.screens.ts",
  fullyParallel: true,
  retries: 0,
  timeout: 30_000,
  reporter: [["list"]],
  outputDir: "./test-results",
  use: { baseURL: "http://localhost:5399" },
  webServer: { command: "npx vite --port 5399 --strictPort", url: "http://localhost:5399", reuseExistingServer: true },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
