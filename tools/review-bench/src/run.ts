// Plans a bounded benchmark review run of one case through `aio review start`.
import {
  runAccountsFromFlags,
  type FinderTemplate,
  type RunBudget,
  type RunStopAfter,
} from "@aio/contracts";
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
  /** The reviewers' prompt (`--finder-template`). Absent leaves the run's default. */
  finderTemplate?: FinderTemplate;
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
    ...(o.finderTemplate ? ["--finder-template", o.finderTemplate] : []),
    ...(o.extra ?? []),
  ];
}

/** The `aio review start` options that an engine start takes, and the request field each sets. */
const ENGINE_OPTIONS: Readonly<Record<string, string>> = {
  "--depth": "depth",
  "--tier": "modelTier",
  "--verify-floor": "verifyFloor",
  "--vendor": "singleVendor",
  "--finder-template": "finderTemplate",
  "--thorough-shape": "thoroughShape",
  "--finder-passes": "finderPasses",
};

/** The engine options whose value is a number in the run request. */
const NUMBER_OPTIONS: Readonly<Record<string, readonly number[]>> = {
  finderPasses: [1, 2],
};

/** The repeatable `aio review start` option that names a run's account of one vendor. */
const ACCOUNT_OPTION = "--account";

/** The `aio review start` flags with no value that an engine start takes, and the request field each turns on. */
const ENGINE_FLAGS: Readonly<Record<string, string>> = {
  "--requirements-inventory": "requirementsInventory",
};

export interface EngineStartOptions extends StartOptions {
  /** The run's ID, a ULID that the caller mints. */
  runId: string;
  /** The text of `intentFile`, which the caller reads. */
  intentText?: string;
}

/**
 * The body of the engine's `POST /api/v1/runs` that starts the case's run
 * without the server: the same bounds as `planStart` (read-only, one round,
 * the case's exact range, and the budget), the run ID, and the statement of
 * intent. `extra` takes only `--depth`, `--tier`, `--verify-floor`,
 * `--vendor`, `--finder-template`, `--thorough-shape`,
 * `--finder-passes` (1 or 2), `--requirements-inventory`, and the
 * repeatable `--account VENDOR=NAME`. Throws
 * when the budget names no limit or `extra` holds another option. The engine
 * checks the rest of the request.
 */
export function planEngineStart(o: EngineStartOptions): Record<string, unknown> {
  planStart({ ...o, extra: [] });
  const options: Record<string, string | number> = {};
  const flags: Record<string, true> = {};
  const accountValues: string[] = [];
  const extra = [...(o.extra ?? [])];
  while (extra.length > 0) {
    const arg = extra.shift() as string;
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    if (RESERVED.includes(flag)) {
      throw new Error(`The runner sets ${flag} itself; leave it out of the extra options.`);
    }
    const on = ENGINE_FLAGS[flag];
    if (on && eq < 0) {
      flags[on] = true;
      continue;
    }
    const field = flag === ACCOUNT_OPTION ? ACCOUNT_OPTION : ENGINE_OPTIONS[flag];
    if (!field) {
      const known = [...Object.keys(ENGINE_OPTIONS), ...Object.keys(ENGINE_FLAGS), ACCOUNT_OPTION];
      throw new Error(
        `With --engine, the extra options take only ${known.join(", ")}; ${flag} isn't one.`,
      );
    }
    const value = eq < 0 ? extra.shift() : arg.slice(eq + 1);
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(`${flag} needs a value.`);
    }
    const numbers = NUMBER_OPTIONS[field];
    if (field === ACCOUNT_OPTION) accountValues.push(value);
    else if (numbers) {
      const n = Number(value);
      if (!numbers.includes(n)) throw new Error(`${flag} takes ${numbers.join(" or ")}.`);
      options[field] = n;
    } else options[field] = value;
  }
  // Checked as `aio review start --account` checks it: one account per vendor.
  const accounts = runAccountsFromFlags(accountValues);
  const b = o.budget;
  const vendor = options.singleVendor;
  return {
    runId: o.runId,
    projectId: o.project,
    repoPath: o.workDir,
    base: o.caseDef.base,
    exactBase: true,
    tip: TIP_BRANCH,
    readOnly: true,
    roundCap: 1,
    budget: {
      ...(b.weightedTokens !== undefined ? { weightedTokens: b.weightedTokens } : {}),
      ...(b.calls !== undefined ? { calls: b.calls } : {}),
      ...(b.minutes !== undefined ? { minutes: b.minutes } : {}),
    },
    ...(o.stopAfter ? { stopAfter: o.stopAfter } : {}),
    ...(o.intentText !== undefined ? { intent: { source: "owner", text: o.intentText } } : {}),
    ...(o.finderTemplate ? { finderTemplate: o.finderTemplate } : {}),
    ...options,
    ...flags,
    ...(accounts ? { accounts } : {}),
    // One vendor takes every role, as `aio review start --vendor` sends it.
    ...(vendor
      ? {
          crossVendor: false,
          roles: { reviewer: [vendor], disprover: vendor, confirmer: vendor, fixer: vendor },
        }
      : {}),
  };
}
