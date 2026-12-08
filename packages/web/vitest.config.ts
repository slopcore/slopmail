import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [vue()],
  define: { __APP_VERSION__: JSON.stringify("0.1.0") },
  test: {
    environment: "happy-dom",
    include: ["test/**/*.test.ts"],
    // Node 25+ ships a global localStorage that is broken without
    // --localstorage-file and shadows happy-dom's; turn it off.
    execArgv: ["--no-experimental-webstorage"],
  },
});
