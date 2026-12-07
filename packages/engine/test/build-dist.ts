// Builds the engine's dist/ once before the suite runs.
//
// A few tests run the built engine in a child process: test/api/environ.test.ts
// imports dist/main/environ.js, and test/replay/yield-replay.test.ts runs
// tools/replay/yield-replay.mjs, which imports dist/state/yield.js, and
// test/review-run/launcher.test.ts runs test/review-run/harness.mjs, which
// imports dist/review-run/launcher.js. Node.js
// can't run the TypeScript sources directly, so those tests need dist/.
// Without this setup, a bare `vitest run` in a fresh checkout fails them, and
// a dist/ left over from an earlier commit tests stale code. The build takes a
// few seconds and rewrites files in place, so a suite running at the same time
// still finds every file.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The built files that tests load in a child process. */
const REQUIRED = ["dist/main/environ.js", "dist/state/yield.js", "dist/review-run/launcher.js"];

export default function setup(): void {
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  try {
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], {
      cwd: root,
      stdio: "pipe",
    });
  } catch (err) {
    // A type error still emits JavaScript, and `pnpm typecheck` reports it.
    // Go on unless the files the tests load are missing.
    const missing = REQUIRED.filter((rel) => !existsSync(path.join(root, rel)));
    if (missing.length > 0)
      throw new Error(`The engine build wrote no ${missing.join(", ")}`, { cause: err });
  }
  for (const script of ["scripts/copy-roles.mjs", "scripts/write-identity.mjs"])
    execFileSync(process.execPath, [path.join(root, script)], { cwd: root, stdio: "pipe" });
}
