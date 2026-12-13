// The review step's relock: a locked test that a review run's fixer changed
// is locked again as an amendment for the task whose tests cover it.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildContext } from "../../src/build/context.js";
import { relockReviewed } from "../../src/build/steps/review.js";
import { TEST_LOCK_FILE, type TestLock } from "../../src/build/test-lock.js";

const TEST = "test/a.test.mjs";

/** A build context with just what the relock reads: a worktree folder, a store, the plan, and a clock. */
function contextWith(tests: string[]): { ctx: BuildContext; lock: () => TestLock } {
  const root = mkdtempSync(join(tmpdir(), "aio-relock-"));
  const tree = join(root, "tree");
  mkdirSync(join(tree, "test"), { recursive: true });
  writeFileSync(join(tree, TEST), "changed by the fixer\n");
  const files = new Map<string, unknown>();
  const lockPath = join(root, TEST_LOCK_FILE);
  files.set(lockPath, {
    commit: "a".repeat(40),
    redCheck: "x",
    files: [{ path: TEST, sha256: "0".repeat(64) }],
    tests: [],
    lockedAt: "2026-01-01T00:00:00Z",
  });
  const ctx = {
    plan: { tasks: [{ id: "T1", tests }] },
    store: {
      path: (file: string) => join(root, file),
      readJson: async (path: string) => files.get(path),
      writeJson: async (path: string, value: unknown) => void files.set(path, value),
    },
    worktree: {
      path: tree,
      head: async () => "b".repeat(40),
      git: { run: async () => Promise.reject(new Error("no such commit")) },
    },
    services: { clock: { now: () => Date.parse("2026-01-02T00:00:00Z") } },
  } as unknown as BuildContext;
  return { ctx, lock: () => files.get(lockPath) as TestLock };
}

describe("relockReviewed", () => {
  it("files the amendment of a test under the task whose glob lists it", async () => {
    const { ctx, lock } = contextWith(["test/**"]);

    await relockReviewed(ctx, "R1");

    expect(lock().amendments).toEqual([
      expect.objectContaining({ dispute: "review/run-R1", taskId: "T1", test: TEST }),
    ]);
  });
});
