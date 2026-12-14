// A run that an engine before 3.20 started keeps its checkouts straight in
// the shared temporary folder. Resuming it after an upgrade removes them, but
// only what git lists as the repository's worktrees.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProcessRunner } from "../../src/range/exec.js";
import { Git } from "../../src/range/git.js";
import { legacyCheckoutPaths, removeLegacyCheckouts } from "../../src/state/checkout.js";
import { tempDir } from "../tmp.js";

const RUN = "01JC0000000000000000000009";

function repo(): string {
  const dir = tempDir("legacy-checkouts-");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.py"), "print(1)\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return dir;
}

describe("removeLegacyCheckouts", () => {
  it("removes the worktrees an older engine left for the run, and leaves other folders", async () => {
    const dir = repo();
    const shared = tempDir("legacy-tmp-");
    const git = new Git(new ProcessRunner(), dir);
    const [tip, scripts, base] = legacyCheckoutPaths(RUN, shared) as [string, string, string];
    await git.addDetachedWorktree(tip, "HEAD");
    mkdirSync(scripts);
    await git.addDetachedWorktree(join(scripts, "tip"), "HEAD");
    // Another user's folder at the base worktree's name: not git's, so it stays.
    mkdirSync(base);
    writeFileSync(join(base, "planted.txt"), "x");

    await removeLegacyCheckouts(git, RUN, shared);

    expect(existsSync(tip)).toBe(false);
    expect(existsSync(scripts)).toBe(false);
    expect(existsSync(join(base, "planted.txt"))).toBe(true);
    const listed = await git.run(["worktree", "list", "--porcelain"]);
    expect(listed.match(/^worktree /gm)).toHaveLength(1);
  });

  it("does nothing when the run left no checkouts there", async () => {
    const dir = repo();
    const shared = tempDir("legacy-tmp-");
    const git = new Git(new ProcessRunner(), dir);
    await expect(removeLegacyCheckouts(git, RUN, shared)).resolves.toBeUndefined();
  });
});
