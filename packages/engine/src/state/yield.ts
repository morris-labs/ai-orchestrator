// The yield rules as pure decisions (`YieldRules` in the contracts): which
// groups hold only tests, config, or docs, when a reviewer continues, which
// confirmed findings the sweep takes as patterns, and which clusters a
// thorough run checks in a batched call. The saved T4 run showed where the
// spend found little: tests, config, and docs groups took about half of the
// group find and verify cost and produced no P2. See "Yield rules" in the
// `docs/review-pipeline.md` file.
import { posix } from "node:path";
import type { FileGroup, Finding, PolicyFile, Severity, VendorFinding } from "@aio/contracts";
import { fileKind } from "../group/classify.js";
import { isLockfile } from "../group/symbols.js";
import { matchesAny } from "../policy/glob.js";
import { isRiskPath } from "../policy/rules.js";

/** What a low-yield file holds. */
export type YieldKind = "test" | "config" | "doc";

/** Config files by their whole name. */
const CONFIG_NAMES: ReadonlySet<string> = new Set([
  "Dockerfile",
  "Containerfile",
  "Makefile",
  "Procfile",
  "Justfile",
  "package.json",
  "jsconfig.json",
  "deno.json",
  "pyproject.toml",
  "setup.cfg",
  "tox.ini",
  "requirements.txt",
  "Pipfile",
  "Cargo.toml",
  "go.mod",
  "go.work",
  "Gemfile",
  "composer.json",
  "renovate.json",
  "turbo.json",
  "nx.json",
  "lerna.json",
  "pnpm-workspace.yaml",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  ".gitlab-ci.yml",
]);

/** Config files by pattern: CI folders, dotfiles, tool configs, and env examples. */
const CONFIG_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.(github|circleci|gitlab|husky|devcontainer|vscode)\//,
  /(^|\/)Dockerfile\.[^/]+$/,
  /(^|\/)[^/]+\.Dockerfile$/,
  /(^|\/)tsconfig(\.[^/]+)?\.json$/,
  /(^|\/)[^/]+\.config\.[cm]?[jt]s$/,
  /(^|\/)\.[^/]*(ignore|rc|rc\.[a-z]+)$/,
  /(^|\/)\.(editorconfig|gitattributes|nvmrc|node-version|python-version|tool-versions)$/,
  /(^|\/)\.env\.(example|sample|template)$/,
  /(^|\/)\.pre-commit-config\.ya?ml$/,
];

/**
 * The low-yield kind of a changed file: a test, a config file, or a doc, or
 * `null` for product code. Config here means files that set up building,
 * testing, linting, and running, not a product module that reads config.
 */
export function yieldKind(path: string): YieldKind | null {
  const kind = fileKind(path);
  if (kind === "test") return "test";
  const name = posix.basename(path);
  if (isLockfile(path) || CONFIG_NAMES.has(name) || CONFIG_PATTERNS.some((re) => re.test(path))) {
    return "config";
  }
  return kind === "doc" ? "doc" : null;
}

const KIND_ORDER: readonly YieldKind[] = ["test", "config", "doc"];

/**
 * The kinds of a low-yield group, in a fixed order, or `null` when the
 * group holds product code. A group that the policy marks as a risk path or
 * pins to a tier keeps the full review, because the repository asked for it.
 */
export function lowYieldKinds(group: FileGroup, policy: PolicyFile): YieldKind[] | null {
  if (group.files.length === 0 || group.riskPath) return null;
  const kinds = new Set<YieldKind>();
  for (const file of group.files) {
    const kind = yieldKind(file);
    if (kind === null || isRiskPath(policy, file)) return null;
    if ((policy.tierPaths ?? []).some((rule) => matchesAny(file, rule.paths))) return null;
    kinds.add(kind);
  }
  return KIND_ORDER.filter((k) => kinds.has(k));
}

const AT_LEAST_P3: ReadonlySet<Severity> = new Set(["P1", "P2", "P3"]);

/**
 * True for a reviewer's product bug at P3 or above. A finding without
 * severity fields, from an older reply, has no kind, so its severity alone
 * decides: the rule then errs toward continuing.
 */
function productBugAtP3(f: VendorFinding): boolean {
  const kind = f.severity_fields?.kind ?? "product_bug";
  return kind === "product_bug" && AT_LEAST_P3.has(f.severity);
}

/**
 * Why a reviewer doesn't continue after its first pass (`findings`: the
 * first call and its ledger follow-ups), or `null` when it continues: only a
 * first pass with a product bug at P3 or above earns a continuation.
 */
export function continuationSkipReason(findings: readonly VendorFinding[]): string | null {
  if (findings.some(productBugAtP3)) return null;
  if (findings.length === 0) {
    return "The first pass found no product bug at P3 or above, so the reviewer didn't continue.";
  }
  const n = findings.length;
  return `The first pass found ${n} ${n === 1 ? "finding" : "findings"}, ${n === 1 ? "not" : "none"} a product bug at P3 or above, so the reviewer didn't continue.`;
}

/**
 * True for a confirmed finding that the sweep takes as a pattern: a product
 * bug at P3 or above. Test gaps, maintainability, docs, and nits stay out. A
 * finding without severity fields counts by its severity.
 */
export function isSweepPattern(f: Pick<Finding, "severity" | "severityFields">): boolean {
  const kind = f.severityFields?.kind ?? "product_bug";
  return kind === "product_bug" && AT_LEAST_P3.has(f.severity);
}

/**
 * True for a cluster representative that a thorough run can check in a
 * batched call: P3 and nit findings. A P1 or P2 finding gets a call of its
 * own with the full disprover prompt.
 */
export function batchesAtThorough(f: Pick<Finding, "severity">): boolean {
  return f.severity === "P3" || f.severity === "nit";
}
