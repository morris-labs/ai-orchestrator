import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "engine",
    globalSetup: ["./test/build-dist.ts"],
    setupFiles: ["./test/setup-tmp.ts"],
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
