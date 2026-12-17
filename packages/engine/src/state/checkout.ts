// Engine-owned checkouts. Read-only agent calls and reproduction scripts run
// in detached worktrees that the engine creates in its own temporary folder
// (see `process/temp-parent.ts`), never in the checkout under review: a person, the box's own session, or
// another run edits that one, and the engine can't tell their changes from
// an agent's. Everything inside an engine checkout is the engine's, so
// restoring one after a read-only call changed it can't lose anyone's work.
import { mkdir, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { Git } from "../range/git.js";
import { engineTempDir } from "../process/temp-parent.js";

/** What an engine checkout holds. */
export interface CheckoutState {
  /** The commit whose files the checkout holds. */
  commit: string;
  /**
   * The commit `HEAD` points at. When it differs from `commit`, the
   * difference shows as uncommitted changes, as it does in the checkout the
   * snapshot was taken from.
   */
  head: string;
}

/** The read-only checkout of a run: a temporary directory named after the run. */
export function readOnlyCheckoutPath(runId: string): string {
  return join(engineTempDir(), `aio-tip-${runId}`);
}

/**
 * The directory that holds the diff files of a run's Claude reviewer calls.
 * It sits beside the read-only checkout, which the review user reads too.
 */
export function reviewDiffsDir(runId: string): string {
  return join(engineTempDir(), `aio-diffs-${runId}`);
}

/** The directory that holds a run's reproduction-script checkouts. */
export function scriptCheckoutsDir(runId: string): string {
  return join(engineTempDir(), `aio-scripts-${runId}`);
}

/**
 * Removes a checkout and its entry in `git worktree list`. Never rejects.
 * Only ever called on a path the engine named after a run.
 */
export async function removeCheckout(git: Git, path: string): Promise<void> {
  try {
    await git.removeWorktree(path);
  } catch {
    // Nothing registered there.
  }
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
  // Drops the entries of worktrees inside `path`, such as script checkouts.
  await git.ok(["worktree", "prune"]).catch(() => false);
}

/**
 * The checkouts an engine before 3.20 made for a run straight in the shared
 * temporary folder: the read-only checkout, the script checkouts' folder, and
 * the base worktree.
 */
export function legacyCheckoutPaths(runId: string, base: string = tmpdir()): string[] {
  return ["tip", "scripts", "base"].map((kind) => join(base, `aio-${kind}-${runId}`));
}

/**
 * Removes the worktrees an older engine left for run `runId` in the shared
 * temporary folder, such as a run that started before an upgrade. Any user
 * can create a name there, so it removes only what git lists as the
 * repository's worktrees, and then each emptied folder. Never rejects.
 */
export async function removeLegacyCheckouts(
  git: Git,
  runId: string,
  base: string = tmpdir(),
): Promise<void> {
  let listed: string;
  try {
    listed = await git.run(["worktree", "list", "--porcelain"]);
  } catch {
    return;
  }
  const worktrees = listed
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  for (const legacy of legacyCheckoutPaths(runId, base)) {
    const inside = worktrees.filter((w) => w === legacy || w.startsWith(`${legacy}${sep}`));
    if (inside.length === 0) continue;
    for (const path of inside) await git.removeWorktree(path);
    // Only an empty folder goes; anything else there isn't the engine's to remove.
    await rmdir(legacy).catch(() => undefined);
  }
}

/**
 * A detached worktree that the engine owns. `ensure()` creates it or moves
 * it to another state; `reset()` puts back the state it holds, which
 * deletes whatever an agent or a script created in it.
 */
export class EngineCheckout {
  private current: { key: string; state: CheckoutState; ready: Promise<string> } | null = null;

  constructor(
    private readonly git: Git,
    readonly dir: string,
  ) {}

  /** Creates the checkout, or moves it to `state`, and returns its path. */
  ensure(state: CheckoutState): Promise<string> {
    const key = `${state.commit}:${state.head}`;
    if (this.current?.key === key) return this.current.ready;
    // Parallel calls share one checkout, so the promise is the cache. A move
    // waits for the move before it.
    const previous = this.current?.ready.catch(() => null);
    const ready = (async () => {
      await previous;
      await removeCheckout(this.git, this.dir);
      await mkdir(dirname(this.dir), { recursive: true });
      try {
        await this.git.addDetachedWorktree(this.dir, state.commit);
        if (state.head !== state.commit) await this.inside(["reset", "-q", "--mixed", state.head]);
      } catch (error) {
        await removeCheckout(this.git, this.dir);
        throw error;
      }
      return this.dir;
    })();
    const entry = { key, state, ready };
    this.current = entry;
    // A failed checkout isn't cached, so the next call tries again.
    ready.catch(() => {
      if (this.current === entry) this.current = null;
    });
    return ready;
  }

  /**
   * Puts the checkout back to the state it holds: detaches `HEAD` at the
   * commit without moving any branch, discards every change, and deletes
   * every file the commit doesn't have, ignored files included. Returns
   * false when there is no checkout or git fails.
   */
  async reset(): Promise<boolean> {
    const entry = this.current;
    if (!entry) return false;
    const path = await entry.ready.catch(() => null);
    if (!path) return false;
    try {
      await this.inside(["checkout", "-q", "--detach", "--force", entry.state.commit]);
      await this.inside(["clean", "-q", "-ffdx"]);
      if (entry.state.head !== entry.state.commit) {
        await this.inside(["reset", "-q", "--mixed", entry.state.head]);
      }
      return true;
    } catch {
      return false;
    }
  }

  async dispose(): Promise<void> {
    const entry = this.current;
    this.current = null;
    if (!entry) return;
    await entry.ready.catch(() => null);
    await removeCheckout(this.git, this.dir);
  }

  /** Runs git in the checkout; `Git` runs none of the repository's hooks. */
  private async inside(args: readonly string[]): Promise<void> {
    await this.git.run(args, { cwd: this.dir });
  }
}
