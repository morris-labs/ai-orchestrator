// The planning checkout: a detached worktree at the build's base that the
// planning seats run in, so that they read the code the build starts from,
// not the project checkout, which can be at another commit. The engine
// resets it before each seat turn, which keeps it read-only in effect, and
// removes it when the build starts.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommandRunner } from "../../core.js";
import { Git } from "../../range/git.js";
import { WORKTREES_DIR, excludeInRepo } from "../worktree.js";

/** The planning checkout of build `slug` in the repository at `repoPath`. */
export function planningCheckoutPath(repoPath: string, slug: string): string {
  return join(repoPath, WORKTREES_DIR, `plan-${slug}`);
}

/**
 * Makes the checkout at `path` hold commit `base` and nothing else: creates
 * it when it's missing, and otherwise checks `base` out and drops every
 * change, so a seat's stray edit doesn't reach the next seat.
 */
export async function preparePlanningCheckout(
  runner: CommandRunner,
  repoPath: string,
  path: string,
  base: string,
): Promise<void> {
  const repo = new Git(runner, repoPath);
  if (!existsSync(join(path, ".git"))) {
    await excludeInRepo(repo, WORKTREES_DIR);
    await repo.ok(["worktree", "prune"]);
    await repo.addDetachedWorktree(path, base);
    return;
  }
  const checkout = new Git(runner, path);
  await checkout.run(["checkout", "-q", "--force", "--detach", base]);
  await checkout.run(["clean", "-q", "-fd"]);
}

/** Removes the planning checkout at `path`, if there is one. */
export async function removePlanningCheckout(
  runner: CommandRunner,
  repoPath: string,
  path: string,
): Promise<void> {
  if (!existsSync(path)) return;
  await new Git(runner, repoPath).removeWorktree(path);
}
