import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";

/** Emits dist/sw-assets.json (precache list) and stamps the cache version into dist/sw.js. */
function swAssets(): Plugin {
  let version = "dev";
  let outDir = "dist";
  return {
    name: "slopmail-sw-assets",
    apply: "build",
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
    },
    generateBundle(_o, bundle) {
      const urls = Object.keys(bundle)
        .filter((f) => !f.endsWith(".map"))
        .map((f) => "/" + f)
        .sort();
      version = createHash("sha256").update(urls.join("\n")).digest("hex").slice(0, 12);
      this.emitFile({ type: "asset", fileName: "sw-assets.json", source: JSON.stringify({ version, urls }) });
    },
    closeBundle() {
      const f = resolve(outDir, "sw.js");
      const src = readFileSync(f, "utf8");
      if (!src.includes("__SW_VERSION__")) throw new Error("sw.js: __SW_VERSION__ placeholder not found");
      writeFileSync(f, src.replace("__SW_VERSION__", version));
    },
  };
}

/** The release version (packages/cli/package.json), baked into the bundle so a stale tab can tell. */
const appVersion: string = JSON.parse(readFileSync(resolve(import.meta.dirname, "../cli/package.json"), "utf8")).version;

export default defineConfig({
  plugins: [vue(), swAssets()],
  define: { __APP_VERSION__: JSON.stringify(appVersion) },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Browsers with native light-dark(). Older targets make the minifier rewrite it into a
    // prefers-color-scheme fallback that ignores color-scheme, which breaks the theme setting.
    cssTarget: ["chrome123", "edge123", "firefox120", "safari17.5"],
  },
  // ws: /api/live is a WebSocket.
  server: {
    proxy: {
      "/api": { target: "http://localhost:8787", ws: true },
      // The agent connector lives beside the API (packages/worker/src/agents).
      "/mcp": "http://localhost:8787",
      "/oauth": "http://localhost:8787",
      "/.well-known": "http://localhost:8787",
    },
  },
});
