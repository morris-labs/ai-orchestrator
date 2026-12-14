// The paths of amended contracts that a task's permission check leaves be:
// only those that an amendment changed after the task's base.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildContext } from "../../src/build/context.js";
import { contractAmendmentPaths, type DisputeRecord } from "../../src/build/disputes.js";
import { BuildStore } from "../../src/build/store.js";
import { ProcessRunner } from "../../src/range/exec.js";
import { Git } from "../../src/range/git.js";
import { tempDir } from "../tmp.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function commit(root: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

/**
 * A branch whose second commit amends `src/rate.mjs` as an earlier engine
 * did, a third commit after it, and a build store that holds `record`.
 */
function world(record: DisputeRecord): {
  ctx: BuildContext;
  before: string;
  after: string;
} {
  const root = tempDir("aio-amendment-");
  git(root, "init", "-q", "-b", "main");
  const before = commit(root, { "src/rate.mjs": "export const rate = 1;\n" }, "init");
  commit(
    root,
    {
      "src/rate.mjs": "export const rate = (n) => n;\n",
      "src/rate.d.ts": "export declare const rate: (n: number) => number;\n",
    },
    "feat(build): amend src/rate.mjs after contract dispute 1 of task T1",
  );
  const after = commit(root, { "src/cart.mjs": "export {};\n" }, "feat: task T2");
  const store = new BuildStore(tempDir("aio-amendment-project-"), "cart");
  mkdirSync(store.path("tasks", record.taskId), { recursive: true });
  writeFileSync(
    store.path("tasks", record.taskId, `dispute-${record.id}.json`),
    JSON.stringify(record),
  );
  const ctx = {
    plan: { tasks: [{ id: "T1" }, { id: "T2" }] },
    store,
    worktree: { git: new Git(new ProcessRunner(), root, { literalPathspecs: true }) },
  } as unknown as BuildContext;
  return { ctx, before, after };
}

/** An amended contract dispute as an engine before 3.31.13 saved it, without its commit. */
const earlier: DisputeRecord = {
  id: 1,
  taskId: "T1",
  attempt: 1,
  kind: "contract",
  test: "src/rate.mjs",
  reason: "The rate belongs in the signature.",
  openedAt: "2026-12-01T10:00:00.000Z",
  outcome: "amended",
  settledAt: "2026-12-01T10:05:00.000Z",
};

describe("contractAmendmentPaths with a dispute that an earlier engine saved", () => {
  it("leaves the amendment's paths be for a task whose base comes before it", async () => {
    const { ctx, before } = world(earlier);
    expect(await contractAmendmentPaths(ctx, before)).toEqual(["src/rate.d.ts", "src/rate.mjs"]);
  });

  it("doesn't exempt the contract for a task whose base holds the amendment", async () => {
    const { ctx, after } = world(earlier);
    expect(await contractAmendmentPaths(ctx, after)).toEqual([]);
  });

  it("exempts nothing when the branch has no amendment commit for the dispute", async () => {
    const { ctx, before } = world({ ...earlier, id: 2 });
    expect(await contractAmendmentPaths(ctx, before)).toEqual([]);
  });
});
