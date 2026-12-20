// The test lock: the engine's record of each test file's hash after the red
// check passed. The task gate fails a Developer attempt that changes a
// locked file. A Developer can still add test files of its own.
//
// A change that only reformats a locked file, as `format-only.ts` proves it,
// doesn't fail the lock check: the project's own lint can demand a layout
// that the locked bytes don't have. Once the task's gate passes, the engine
// locks the reformatted file and records it in the lock's `reformats`.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BugIdSchema } from "@aio/contracts";
import { formattingOnly } from "./format-only.js";
import type { ListedTest } from "./red-check.js";
import type { BuildStore } from "./store.js";
import type { BuildWorktree } from "./worktree.js";

/** The lock file, relative to the build directory. */
export const TEST_LOCK_FILE = "test-lock.json";

export interface LockedFile {
  /** Repository-relative path. */
  path: string;
  /** The SHA-256 of the file's content, in hex. */
  sha256: string;
}

/** A locked test that a test dispute changed, as the lock records it. */
export interface Amendment {
  /** The dispute's file, relative to the build directory. */
  dispute: string;
  /** The task whose Developer disputed the test. */
  taskId: string;
  /** The test file, relative to the repository root. */
  test: string;
  /** The Test engineer's reason for the change. */
  reason: string;
  /** The build branch commit that holds the amended test. */
  commit: string;
  at: string;
}

/** A locked test that a Developer reformatted, as the lock records it. */
export interface Reformat {
  /** The task whose gate passed with the reformatted file. */
  taskId: string;
  /** The task's attempt that passed. */
  attempt: number;
  /** The file, relative to the repository root. */
  test: string;
  /** The build branch commit that holds the reformatted file. */
  commit: string;
  at: string;
}

/** The test lock, as `test-lock.json` saves it. */
export interface TestLock {
  /** The build branch commit that holds the locked files. */
  commit: string;
  /** The red check round that passed, relative to the build directory. */
  redCheck: string;
  files: LockedFile[];
  /** The tests the lock covers, each with its criterion. */
  tests: ListedTest[];
  lockedAt: string;
  /** The locked tests that test disputes changed, oldest first. */
  amendments?: Amendment[];
  /** The locked tests that Developers reformatted, oldest first. */
  reformats?: Reformat[];
}

/**
 * The test lock check: the locked files whose content differs from the lock
 * other than in formatting, and the files that differ only in formatting.
 */
export interface LockCheck {
  passed: boolean;
  changed: string[];
  /** Locked files that differ from the lock only in formatting; they don't fail the check. */
  reformatted?: string[];
}

async function fileHash(worktree: BuildWorktree, path: string): Promise<string | null> {
  try {
    return createHash("sha256")
      .update(await readFile(join(worktree.path, path)))
      .digest("hex");
  } catch {
    return null;
  }
}

/** Hashes `paths` in the worktree; a file that doesn't exist is left out. */
export async function lockFiles(
  worktree: BuildWorktree,
  paths: readonly string[],
): Promise<LockedFile[]> {
  const files: LockedFile[] = [];
  for (const path of [...new Set(paths)].sort()) {
    const sha256 = await fileHash(worktree, path);
    if (sha256 !== null) files.push({ path, sha256 });
  }
  return files;
}

/**
 * The locked content of `file` from the lock's commit, or `null` when that
 * commit doesn't hold exactly the locked bytes.
 */
async function lockedContent(
  worktree: BuildWorktree,
  lock: TestLock,
  file: LockedFile,
): Promise<string | null> {
  try {
    const content = await worktree.git.run(["show", `${lock.commit}:${file.path}`]);
    return createHash("sha256").update(content).digest("hex") === file.sha256 ? content : null;
  } catch {
    return null;
  }
}

/** True when the worktree's copy of `file` differs from its locked content only in formatting. */
async function reformatted(
  worktree: BuildWorktree,
  lock: TestLock,
  file: LockedFile,
): Promise<boolean> {
  const locked = await lockedContent(worktree, lock, file);
  if (locked === null) return false;
  try {
    return formattingOnly(
      file.path,
      locked,
      await readFile(join(worktree.path, file.path), "utf8"),
    );
  } catch {
    return false;
  }
}

/**
 * Compares each locked file in the worktree with its hash. A deleted file
 * counts as changed. A file that differs only in formatting counts as
 * reformatted, which passes.
 */
export async function checkLock(worktree: BuildWorktree, lock: TestLock): Promise<LockCheck> {
  const changed: string[] = [];
  const formatted: string[] = [];
  for (const file of lock.files) {
    if ((await fileHash(worktree, file.path)) === file.sha256) continue;
    if (await reformatted(worktree, lock, file)) formatted.push(file.path);
    else changed.push(file.path);
  }
  return {
    passed: changed.length === 0,
    changed,
    ...(formatted.length > 0 ? { reformatted: formatted } : {}),
  };
}

/**
 * The lock after a task's gate passed with reformatted locked files: each
 * file's new hash and its record, at `commit`, which holds every locked
 * file as the new lock has it. The tests and the other files stay locked as
 * they are.
 */
export function relockReformatted(
  lock: TestLock,
  commit: string,
  files: readonly LockedFile[],
  reformats: readonly Reformat[],
): TestLock {
  const paths = new Set(files.map((f) => f.path));
  return {
    ...lock,
    commit,
    files: [...lock.files.filter((f) => !paths.has(f.path)), ...files].sort((a, b) =>
      a.path.localeCompare(b.path),
    ),
    reformats: [...(lock.reformats ?? []), ...reformats],
  };
}

/**
 * The lock after a test dispute amended `amendment.test`: the file's new
 * hash, its tests as `tests` lists them, and the amendment, at the
 * amendment's commit. The other locked files keep their hashes.
 */
export function amendLock(
  lock: TestLock,
  amendment: Amendment,
  file: LockedFile,
  tests: readonly ListedTest[],
): TestLock {
  return {
    ...lock,
    commit: amendment.commit,
    files: [...lock.files.filter((f) => f.path !== file.path), file].sort((a, b) =>
      a.path.localeCompare(b.path),
    ),
    tests: [...lock.tests.filter((t) => t.file !== amendment.test), ...tests],
    // An engine restart can lock the same dispute's amendment again.
    amendments: [
      ...(lock.amendments ?? []).filter((a) => a.dispute !== amendment.dispute),
      amendment,
    ],
  };
}

/**
 * An ID for a bug that the harden step found in use, such as `BUG:2`. The
 * test lock and the trace keep it in `ListedTest.criterion`. The plan's IDs
 * can't hold a colon, so no bug ID ever names a criterion.
 */
export function bugId(n: number): string {
  return `BUG:${n}`;
}

/** The locked tests of the bugs that the harden step found in use. */
export function lockedBugTests(lock: TestLock | null): ListedTest[] {
  return (lock?.tests ?? []).filter((t) => BugIdSchema.safeParse(t.criterion).success);
}

/**
 * Adds `tests` and the files they need to the build's test lock, at the
 * worktree's commit. Every locked file gets its hash from the worktree, so
 * the caller puts back any change to one first. A bug's test takes the place
 * of the bug's earlier one.
 */
export async function joinLock(
  store: BuildStore,
  worktree: BuildWorktree,
  added: { tests: readonly ListedTest[]; files: readonly string[] },
  fresh: Pick<TestLock, "redCheck" | "lockedAt">,
): Promise<void> {
  const current = await readTestLock(store);
  const bugs = new Set(
    lockedBugTests(current)
      .map((t) => t.criterion)
      .filter((id) => added.tests.some((t) => t.criterion === id)),
  );
  await writeTestLock(store, {
    ...(current ?? fresh),
    commit: await worktree.head(),
    files: await lockFiles(worktree, [
      ...(current?.files.map((f) => f.path) ?? []),
      ...added.files,
    ]),
    tests: [...(current?.tests ?? []).filter((t) => !bugs.has(t.criterion)), ...added.tests],
  });
}

/** Takes `bugs` and `files` out of the build's test lock, at the worktree's commit. */
export async function leaveLock(
  store: BuildStore,
  worktree: BuildWorktree,
  removed: { bugs: readonly string[]; files: readonly string[] },
): Promise<void> {
  const current = await readTestLock(store);
  if (!current) return;
  await writeTestLock(store, {
    ...current,
    commit: await worktree.head(),
    files: current.files.filter((f) => !removed.files.includes(f.path)),
    tests: current.tests.filter((t) => !removed.bugs.includes(t.criterion)),
  });
}

/** The build's test lock, or `null` before tests first locked any test. */
export async function readTestLock(store: BuildStore): Promise<TestLock | null> {
  return (await store.readJson<TestLock>(store.path(TEST_LOCK_FILE))) ?? null;
}

export function writeTestLock(store: BuildStore, lock: TestLock): Promise<void> {
  return store.writeJson(store.path(TEST_LOCK_FILE), lock);
}
