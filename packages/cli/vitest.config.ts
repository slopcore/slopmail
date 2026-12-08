import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: process.env.SLOPMAIL_BUILD_TEST !== "1",
  },
});
