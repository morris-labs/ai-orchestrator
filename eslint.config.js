// Flat ESLint configuration for every TypeScript package in the workspace.
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "**/test-results/**",
      "TestBox/**",
      ".worktrees/**",
      // Per-conversation notes and review run checkouts, which Git ignores.
      ".aio/**",
      ".claude/**",
      ".pnpm-store/**",
      "scripts/**",
      // Replay fixtures hold a recorded project's files as they were.
      "packages/engine/test/replay/fixtures/**",
      // Runtime trees that scripts/stage-runtime.mjs assembles.
      "packaging/build/**",
      "packaging/deb/build/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // CommonJS scripts, such as the image's browser check, which loads
    // Playwright through NODE_PATH; only require() reads NODE_PATH.
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
