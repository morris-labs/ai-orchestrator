// Case fixtures: each case's repository as a git bundle, so a benchmark run
// doesn't depend on the source repository after the bundle is made.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The `case.json` file of a case folder. */
export interface CaseDef {
  id: string;
  title: string;
  /** The commit to diff from: the last commit before the reviewed code. */
  base: string;
  /** The commit to review. */
  tip: string;
  /** The bundle file name, relative to the case folder. */
  bundle: string;
  /** The answer key file name, relative to the case folder. */
  key: string;
  source?: string;
}

/** The branches a case checkout and its bundle hold. */
export const BASE_BRANCH = "bench-base";
export const TIP_BRANCH = "bench-tip";

export function readCase(caseDir: string): CaseDef {
  const def = JSON.parse(readFileSync(join(caseDir, "case.json"), "utf8")) as CaseDef;
  for (const field of ["id", "base", "tip", "bundle", "key"] as const) {
    if (typeof def[field] !== "string" || def[field].length === 0) {
      throw new Error(`${join(caseDir, "case.json")} must give ${field}.`);
    }
  }
  return def;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasCommit(repo: string, sha: string): boolean {
  try {
    git(repo, "cat-file", "-e", `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

/** What to do about a case whose base isn't an ancestor of its tip. */
export interface BaseCheckOptions {
  /** Go on with a warning instead of refusing (`--allow-non-ancestor-base`). */
  allowNonAncestorBase?: boolean;
  /** Receives the warning when the case goes on. */
  warn?: (message: string) => void;
}

/** True when `ancestor` is an ancestor of `commit` in `repo`, or the same commit. */
function isAncestor(repo: string, ancestor: string, commit: string): boolean {
  try {
    git(repo, "merge-base", "--is-ancestor", ancestor, commit);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks that the case's base is an ancestor of its tip in `repo`. A base on
 * another line of history makes the review range hold the base's own
 * changes as if the tip reverted them. Throws, naming the merge base, unless
 * `allowNonAncestorBase`; then passes the same text to `warn`.
 */
export function checkCaseBase(repo: string, def: CaseDef, options: BaseCheckOptions = {}): void {
  if (isAncestor(repo, def.base, def.tip)) return;
  let mergeBase: string;
  try {
    mergeBase = git(repo, "merge-base", def.base, def.tip);
  } catch {
    mergeBase = "";
  }
  const where = mergeBase
    ? `Their merge base is ${mergeBase}; set the case's base to it to review only the tip's changes.`
    : "They share no history.";
  const message = `The case ${def.id}'s base ${def.base} isn't an ancestor of the tip ${def.tip}, so the review would show changes made only on the base as reverts. ${where}`;
  if (!options.allowNonAncestorBase) {
    throw new Error(`${message} To go on anyway, give --allow-non-ancestor-base.`);
  }
  options.warn?.(`Warning: ${message}`);
}

/**
 * Writes the case's bundle from `sourceRepo`. The source repository is only
 * read: the commits go to a temporary bare repository, which names them on
 * the bench branches and writes the bundle. Refuses a case whose base isn't
 * an ancestor of its tip (`checkCaseBase()`) unless `options` allows it.
 */
export function makeBundle(
  caseDir: string,
  sourceRepo: string,
  options: BaseCheckOptions = {},
): string {
  const def = readCase(caseDir);
  const source = resolve(sourceRepo);
  for (const [name, sha] of [
    ["base", def.base],
    ["tip", def.tip],
  ] as const) {
    if (!hasCommit(source, sha)) {
      throw new Error(`${source} doesn't have the case's ${name} commit ${sha}.`);
    }
  }
  checkCaseBase(source, def, options);
  const tmp = mkdtempSync(join(tmpdir(), "review-bench-bundle-"));
  try {
    git(tmp, "init", "-q", "--bare");
    git(
      tmp,
      "fetch",
      "-q",
      "--no-tags",
      source,
      `${def.tip}:refs/heads/${TIP_BRANCH}`,
      `${def.base}:refs/heads/${BASE_BRANCH}`,
    );
    const out = join(caseDir, def.bundle);
    rmSync(out, { force: true });
    git(tmp, "bundle", "create", "-q", out, TIP_BRANCH, BASE_BRANCH);
    git(tmp, "bundle", "verify", "-q", out);
    return out;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Checks the case out of its bundle into `workDir`, a new or empty folder:
 * `bench-base` at the base, `bench-tip` checked out at the tip, no remote,
 * and an empty `.aio/policy.yaml` file that Git ignores, so the engine uses
 * its default policy rather than the calling project's.
 */
export function prepareCheckout(caseDir: string, workDir: string): void {
  const def = readCase(caseDir);
  const bundle = join(caseDir, def.bundle);
  if (!existsSync(bundle)) {
    throw new Error(
      `${bundle} doesn't exist. Make it with: review-bench bundle --case ${def.id} --source SOURCE_REPO`,
    );
  }
  if (existsSync(workDir) && readdirSync(workDir).length > 0) {
    throw new Error(`${workDir} isn't empty. Give a new or empty folder.`);
  }
  mkdirSync(workDir, { recursive: true });
  git(workDir, "init", "-q", "-b", "bench-init");
  git(workDir, "fetch", "-q", "--no-tags", resolve(bundle), "refs/heads/*:refs/heads/*");
  git(workDir, "checkout", "-q", TIP_BRANCH);
  for (const [branch, sha] of [
    [BASE_BRANCH, def.base],
    [TIP_BRANCH, def.tip],
  ] as const) {
    const at = git(workDir, "rev-parse", branch);
    if (at !== sha) throw new Error(`The bundle's ${branch} is ${at}, not the case's ${sha}.`);
  }
  mkdirSync(join(workDir, ".aio"), { recursive: true });
  writeFileSync(join(workDir, ".aio", "policy.yaml"), "");
  appendFileSync(join(workDir, ".git", "info", "exclude"), "\n.aio/\n");
}
