// Temporary directories for tests. `setup-tmp.ts` removes every directory
// that `tempDir()` made once the test file that made it finishes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { engineTempParentPath } from "../src/process/temp-parent.js";

const made = new Set<string>();
const closers: Array<() => Promise<void>> = [];
const runIds = new Set<string>();

/** Makes a directory under the system temporary directory and registers it for removal. */
export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.add(dir);
  return dir;
}

/**
 * Registers `close` to run before the test file's directories go, for
 * something that keeps writing to them, such as a build manager.
 */
export function closeBeforeRemoval(close: () => Promise<void>): void {
  closers.push(close);
}

/**
 * Registers the engine checkouts of run `runId` for removal when the test
 * file ends. A run that a test never finished leaves them, and an empty
 * script checkout folder doesn't say which repository it served.
 */
export function removeRunCheckoutsAtEnd(runId: string): void {
  runIds.add(runId);
}

/** True when the worktree at `dir` belongs to a repository inside one of `roots`. */
function worktreeOf(dir: string, roots: string[]): boolean {
  try {
    const link = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"));
    const admin = link ? path.resolve(dir, link[1]!.trim()) : null;
    return admin !== null && roots.some((root) => admin.startsWith(root + path.sep));
  } catch {
    return false;
  }
}

/** True when the run checkout `name` at `at` belongs to this test file. */
function ownCheckout(name: string, at: string, roots: string[]): boolean {
  const match = /^aio-(tip|base|scripts)-(.+)$/.exec(name);
  if (!match) return false;
  if (runIds.has(match[2]!)) return true;
  if (match[1] !== "scripts") return worktreeOf(at, roots);
  try {
    return fs.readdirSync(at).some((entry) => worktreeOf(path.join(at, entry), roots));
  } catch {
    return false;
  }
}

/**
 * Removes this test file's engine checkouts from the engine's temporary
 * folder: those of its run ids, and those of the repositories in `roots`.
 */
function removeEngineCheckouts(roots: string[]): void {
  const parent = engineTempParentPath();
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const at = path.join(parent, name);
    if (ownCheckout(name, at, roots)) fs.rmSync(at, { recursive: true, force: true });
  }
}

/**
 * Runs the registered closers, removes the test file's engine checkouts,
 * and removes every directory `tempDir()` made so far.
 */
export async function removeTempDirs(): Promise<void> {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
  const roots = [...made].flatMap((dir) => {
    try {
      return [dir, fs.realpathSync(dir)];
    } catch {
      return [dir];
    }
  });
  removeEngineCheckouts(roots);
  runIds.clear();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  made.clear();
}
