// Plans a bounded benchmark review run of one case through `aio review start`.
import type { RunBudget, RunStopAfter } from "@aio/contracts";
import { TIP_BRANCH, type CaseDef } from "./bundle.js";

export interface StartOptions {
  caseDef: CaseDef;
  /** The case checkout, as an absolute path that the project's container can read. */
  workDir: string;
  project: string;
  /** At least one limit. The runner refuses to start without one. */
  budget: Partial<RunBudget>;
  stopAfter?: RunStopAfter;
  intentFile?: string;
  /** More `aio review start` options, such as `--depth standard`. */
  extra?: string[];
}

/** Options that would lift the run's bounds or point it at another range. */
const RESERVED = [
  "--budget-tokens",
  "--budget-calls",
  "--budget-minutes",
  "--round-cap",
  "--pipeline",
  "--pr",
  "--box",
  "--project",
  "--repo",
  "--base",
  "--tip",
  "--whole-project",
  "--include-worktree",
];

/**
 * The `aio` arguments that start the case's run: read-only, one round, the
 * case's exact range, and the budget. Throws when the budget names no limit
 * or `extra` repeats an option the runner sets.
 */
export function planStart(o: StartOptions): string[] {
  const b = o.budget;
  if (b.weightedTokens === undefined && b.calls === undefined && b.minutes === undefined) {
    throw new Error(
      "A benchmark run needs a budget. Give --budget-tokens, --budget-calls, or --budget-minutes.",
    );
  }
  for (const arg of o.extra ?? []) {
    const flag = arg.split("=")[0] as string;
    if (RESERVED.includes(flag)) {
      throw new Error(`The runner sets ${flag} itself; leave it out of the extra options.`);
    }
  }
  return [
    "review",
    "start",
    "--project",
    o.project,
    "--repo",
    o.workDir,
    "--base",
    o.caseDef.base,
    "--exact-base",
    "--tip",
    TIP_BRANCH,
    "--read-only",
    "--round-cap",
    "1",
    ...(b.weightedTokens !== undefined ? ["--budget-tokens", String(b.weightedTokens)] : []),
    ...(b.calls !== undefined ? ["--budget-calls", String(b.calls)] : []),
    ...(b.minutes !== undefined ? ["--budget-minutes", String(b.minutes)] : []),
    ...(o.stopAfter ? ["--stop-after", o.stopAfter] : []),
    ...(o.intentFile ? ["--intent-file", o.intentFile] : []),
    ...(o.extra ?? []),
  ];
}
