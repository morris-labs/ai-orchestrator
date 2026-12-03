// Loads the repository policy: the reviewed repository's own
// `.aio/policy.yaml` when it has one, else `<project>/.aio/policy.yaml`.
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  DEFAULT_POLICY,
  DEFAULT_POLICY_PATH,
  PolicyFileSchema,
  type PolicyFile,
  type ResolvedRunRequest,
} from "@aio/contracts";
import { parse } from "yaml";
import { ZodError } from "zod";
import { globProblem } from "./glob.js";

export class PolicyError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`The policy file ${path} is invalid: ${message}`);
    this.name = "PolicyError";
  }
}

/** The policy path for a project: `policyPath` relative to the root unless absolute. */
export function policyFilePath(projectRoot: string, policyPath = DEFAULT_POLICY_PATH): string {
  return isAbsolute(policyPath) ? policyPath : join(projectRoot, policyPath);
}

/**
 * The main worktree of the linked worktree at `dir`, read from its `.git`
 * file and the `commondir` file it points to, or `null` for a folder that
 * isn't a linked worktree.
 */
function mainWorktree(dir: string): string | null {
  try {
    const dotGit = join(dir, ".git");
    if (!statSync(dotGit).isFile()) return null;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (!match) return null;
    const gitDir = resolve(dir, match[1]!.trim());
    const common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
    return basename(common) === ".git" ? dirname(common) : null;
  } catch {
    return null;
  }
}

/**
 * The project's policy path setting: a path relative to the project root or
 * absolute, or a function that reads it each time, so a change to the
 * setting reaches a running engine. Absent or `undefined` means
 * `DEFAULT_POLICY_PATH`.
 */
export type PolicyPathSetting = string | (() => string | undefined) | undefined;

function settingValue(setting: PolicyPathSetting): string {
  return (typeof setting === "function" ? setting() : setting) ?? DEFAULT_POLICY_PATH;
}

/**
 * The policy file for a run or build on the repository at `repoPath`: the
 * first that exists of the repository's own `.aio/policy.yaml`, the same
 * file in its main worktree when it is a linked worktree, and the project's
 * file, which the `policyPath` setting names. The project root and its
 * worktrees skip the first two, so the setting holds for them. When none
 * exists, the project's file.
 */
export function repoPolicyFile(
  projectRoot: string,
  policyPath?: PolicyPathSetting,
  repoPath?: string,
): string {
  const projectFile = policyFilePath(projectRoot, settingValue(policyPath));
  if (repoPath === undefined) return projectFile;
  const root = resolve(projectRoot);
  const main = mainWorktree(repoPath);
  const own = [repoPath, ...(main ? [main] : [])].map((dir) => resolve(dir));
  if (own.includes(root)) return projectFile;
  const candidates = own.map((dir) => join(dir, DEFAULT_POLICY_PATH));
  return candidates.find((file) => existsSync(file)) ?? projectFile;
}

/**
 * Policy settings the engine reads apart from the rest of the policy.
 */
export interface PolicyExtras {
  /**
   * GitHub logins whose pull request comments the post-push loop imports.
   * Absent means the repository's collaborators (see `postpush/loop.ts`).
   */
  commentAuthors: string[] | null;
  /**
   * The `groupSizeLimit` the file names, or `null` when it names none and the
   * run's depth picks the limit.
   */
  groupSizeLimit: number | null;
}

export const NO_EXTRAS: PolicyExtras = { commentAuthors: null, groupSizeLimit: null };

function readYaml(text: string, path: string): Record<string, unknown> | null {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new PolicyError(path, (error as Error).message);
  }
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyError(path, "(root): Expected an object");
  }
  return raw as Record<string, unknown>;
}

/** Reads the engine-only settings from policy YAML text. Throws `PolicyError` on a bad value. */
export function parsePolicyExtras(text: string, path = "policy.yaml"): PolicyExtras {
  const policy = parsePolicy(text, path);
  const named = readYaml(text, path)?.groupSizeLimit !== undefined;
  return {
    commentAuthors: policy.commentAuthors ?? null,
    groupSizeLimit: named ? policy.groupSizeLimit : null,
  };
}

/** Parses policy YAML text, filling defaults. Throws `PolicyError` on bad YAML or schema. */
export function parsePolicy(text: string, path = "policy.yaml"): PolicyFile {
  const raw = readYaml(text, path);
  if (raw === null) return DEFAULT_POLICY;
  let policy: PolicyFile;
  try {
    policy = PolicyFileSchema.parse(raw);
  } catch (error) {
    if (error instanceof ZodError) {
      const detail = error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new PolicyError(path, detail);
    }
    throw error;
  }
  const globs: Array<[string, string]> = [
    ...policy.riskPaths.map((g, i): [string, string] => [`riskPaths.${i}`, g]),
    ...policy.rules.flatMap((rule, r) =>
      (rule.appliesTo ?? []).map((g, i): [string, string] => [`rules.${r}.appliesTo.${i}`, g]),
    ),
    ...(policy.excludePaths ?? []).map((g, i): [string, string] => [`excludePaths.${i}`, g]),
    ...(policy.tierPaths ?? []).flatMap((rule, r) =>
      rule.paths.map((g, i): [string, string] => [`tierPaths.${r}.paths.${i}`, g]),
    ),
  ];
  const problems = globs.flatMap(([where, glob]) => {
    const problem = globProblem(glob);
    return problem ? [`${where}: ${problem}`] : [];
  });
  if (problems.length > 0) throw new PolicyError(path, problems.join("; "));
  return policy;
}

/**
 * Loads the policy file, or returns `DEFAULT_POLICY` when it doesn't exist.
 * With `repoPath`, the file is the one `repoPolicyFile()` picks.
 */
export async function loadPolicy(
  projectRoot: string,
  policyPath?: PolicyPathSetting,
  repoPath?: string,
): Promise<PolicyFile> {
  const path = repoPolicyFile(projectRoot, policyPath, repoPath);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_POLICY;
    throw error;
  }
  return parsePolicy(text, path);
}

/** Loads the engine-only policy settings, or `NO_EXTRAS` when the file doesn't exist; see `loadPolicy()`. */
export async function loadPolicyExtras(
  projectRoot: string,
  policyPath?: PolicyPathSetting,
  repoPath?: string,
): Promise<PolicyExtras> {
  const path = repoPolicyFile(projectRoot, policyPath, repoPath);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return NO_EXTRAS;
    throw error;
  }
  return parsePolicyExtras(text, path);
}

/**
 * The policy a run works with: the policy file, with the gate commands of a
 * build's run replaced by the build plan's. A stand-alone run gets the
 * policy file unchanged.
 */
export function runPolicy(policy: PolicyFile, request: ResolvedRunRequest): PolicyFile {
  const gate = request.build?.gate;
  if (!gate) return policy;
  return { ...policy, tests: gate.tests, typecheck: gate.typecheck, lint: gate.lint };
}

/** Loads the policy file for a run's repository; see `repoPolicyFile()` and `runPolicy()`. */
export async function loadRunPolicy(
  projectRoot: string,
  policyPath: PolicyPathSetting,
  request: ResolvedRunRequest,
): Promise<PolicyFile> {
  return runPolicy(await loadPolicy(projectRoot, policyPath, request.repoPath), request);
}
