import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "review-bench",
    setupFiles: ["./test/setup-tmp.ts"],
    include: ["test/**/*.test.ts"],
  },
});
