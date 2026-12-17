// The `aio-box-review` command: starts a review run of this box's own
// branch through the secrets broker, waits for it to end, and prints the
// confirmed findings. The server takes the project from the container's
// broker socket or token and the box from `AIO_BOX_ID`, which it sets in
// every box session, and refuses another project's box or another branch.
import { readFileSync } from "node:fs";
import {
  BUILD_SOCKET_ENV,
  coverageLines,
  rankFindings,
  evidenceKindOf,
  evidenceKindText,
  stopReasonText,
  runIntentFromFlags,
  FinderTemplateSchema,
  ProfileSchema,
  RunDepthSchema,
  RunStopAfterSchema,
  VendorSchema,
  type BrokerReviewRunResponse,
  type BrokerReviewStartRequest,
  type Finding,
  type FinderTemplate,
  type RunBudget,
  type RunIntent,
  type RunState,
  type RunStopAfter,
} from "@aio/contracts";
import { BrokerClient, BrokerError, type BrokerClientErrorCode } from "../secrets/broker-client.js";

export const BOX_REVIEW_USAGE = `Usage:
  aio-box-review start [--base REF] [--branch BRANCH] [--read-only]
                       [--profile PROFILE] [--depth DEPTH] [--vendor VENDOR]
                       [--codex-astra]
                       [--budget-tokens N] [--budget-calls N]
                       [--budget-minutes N] [--stop-after STAGE]
                       [--intent TEXT | --intent-file FILE | --intent-pr]
                       [--finder-template TEMPLATE] [--no-wait] [--json]
  aio-box-review status RUN_ID [--wait] [--json]
  aio-box-review help

Starts a review run of this box's own branch through the AI Orchestrator
secrets broker, and reports its result.

Requests:
  start     Start a review run of the box's branch, wait until it ends, and
            print its confirmed and fixed findings. The run fixes what it
            confirms in the box's working tree unless you give --read-only,
            so hold your edits until it ends.
  status    Print the run RUN_ID that this box started. With --wait, wait
            until it ends first.

Options:
  --base REF        The base ref, such as origin/main (the default).
  --branch BRANCH   The branch to review. It must be the box's own branch,
                    which is also the default.
  --read-only       Review without fixing.
  --profile PROFILE offload (the default), balanced, or fast.
  --depth DEPTH     standard (the default) or thorough.
  --vendor VENDOR   claude, codex, or copilot: run every agent call of the
                    run on this one vendor, with the cross-vendor rule off.
  --codex-astra     Run Codex calls on Astra at the large tier and Sol at the
                    medium tier, in place of Sol and Terra.
  --budget-tokens N Stop the run at a budget decision once it spends N
                    weighted tokens, where a cache read counts at its
                    discounted weight.
  --budget-calls N  Stop the run at a budget decision after N agent calls.
  --budget-minutes N
                    Stop the run at a budget decision N minutes after it
                    starts.
  --stop-after STAGE
                    find or verify: end the run after this stage of
                    round 1.
  --intent TEXT     What the change is meant to do, such as the owner's
                    brief. Reviewers and disprovers rank it above the
                    change's own comments and tests.
  --intent-file FILE
                    Read the statement of intent from FILE.
  --intent-pr       Use the open pull request's title and description as
                    the statement of intent.
  --finder-template TEMPLATE
                    current or checklist: the prompt that file group
                    and flow reviewers get. Default: current at the
                    standard depth, and checklist at thorough. checklist
                    asks the questions of a checklist of review areas and
                    reports every flaw with a failure case, with no P1
                    and P2 cutoff.
  --no-wait         Print the run's ID and return without waiting.
  --json            Print the run and its findings as JSON.

Exit status: 0 when the run finished, 1 when it failed or was cancelled or
for any other failure, 2 for a usage error, 3 when the broker can't be
reached, 4 when the server refuses the request, such as for another branch,
and 6 when the run waits for a decision in the Review app.
`;

/** How often the command reads the run while it waits. */
export const POLL_MS = 15_000;

/** The run statuses after which a run changes no more without a person. */
const ENDED: ReadonlySet<RunState["status"]> = new Set(["finished", "failed", "cancelled"]);

/** The verdicts the command prints: what the run confirmed, fixed or not. */
const REPORTED: ReadonlySet<Finding["verdict"]> = new Set(["confirmed", "fixed"]);

const REFUSED: ReadonlySet<BrokerClientErrorCode> = new Set([
  "validation",
  "not_found",
  "run_not_found",
]);

export interface BoxReviewCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  /** The broker to ask. Default: a `BrokerClient` for `env`. */
  client?: Pick<BrokerClient, "startReview" | "reviewRun">;
  /** Waits between reads of the run. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

export type BoxReviewCommand =
  | { kind: "help" }
  | {
      kind: "start";
      request: Omit<BrokerReviewStartRequest, "boxId">;
      wait: boolean;
      json: boolean;
    }
  | { kind: "status"; runId: string; wait: boolean; json: boolean };

/** Parses the arguments; throws an `Error` whose message explains a usage error. */
export function parseBoxReviewArgs(argv: readonly string[]): BoxReviewCommand {
  const [first, ...rest] = argv;
  if (first === undefined) throw new Error("Name a request: start or status.");
  if (first === "help" || first === "--help" || first === "-h") return { kind: "help" };
  if (first !== "start" && first !== "status") throw new Error(`${first} isn't a request.`);
  const request: Omit<BrokerReviewStartRequest, "boxId"> = {};
  const positional: string[] = [];
  let wait = first === "start";
  let json = false;
  const intent: IntentFlags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    const value = (): string => {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${arg} needs a value.`);
      i += 1;
      return v;
    };
    if (arg === "--json") json = true;
    else if (arg === "--wait" && first === "status") wait = true;
    else if (arg === "--no-wait" && first === "start") wait = false;
    else if (first === "start" && arg === "--base") request.base = value();
    else if (first === "start" && arg === "--branch") request.branch = value();
    else if (first === "start" && arg === "--read-only") request.readOnly = true;
    else if (first === "start" && arg === "--codex-astra") request.codexAstra = true;
    else if (first === "start" && arg === "--profile") {
      const v = value();
      const parsed = ProfileSchema.safeParse(v);
      if (!parsed.success) throw new Error(`--profile takes offload, balanced, or fast, not ${v}.`);
      request.profile = parsed.data;
    } else if (first === "start" && arg === "--depth") {
      const v = value();
      const parsed = RunDepthSchema.safeParse(v);
      if (!parsed.success) throw new Error(`--depth takes standard or thorough, not ${v}.`);
      request.depth = parsed.data;
    } else if (first === "start" && arg === "--vendor") {
      const v = value();
      const parsed = VendorSchema.safeParse(v);
      if (!parsed.success) throw new Error(`--vendor takes claude, codex, or copilot, not ${v}.`);
      request.vendor = parsed.data;
    } else if (first === "start" && budgetArg(request, arg, value)) continue;
    else if (first === "start" && finderTemplateArg(request, arg, value)) continue;
    else if (first === "start" && intentArg(intent, arg, value)) continue;
    else if (arg.startsWith("--")) throw new Error(`${first} doesn't take ${arg}.`);
    else positional.push(arg);
  }
  if (first === "start") {
    if (positional.length > 0) throw new Error("start takes no arguments, only options.");
    const parsed = intentOf(intent);
    if (parsed) request.intent = parsed;
    return { kind: "start", request, wait, json };
  }
  if (positional.length !== 1) throw new Error("status needs one run ID.");
  return { kind: "status", runId: positional[0]!, wait, json };
}

function location(f: Finding): string {
  if (f.file === null) return "";
  if (f.lines === null) return ` ${f.file}`;
  const [from, to] = f.lines;
  return ` ${f.file}:${from === to ? from : `${from}-${to}`}`;
}

/**
 * The result as text: the outcome, what the run checked, then one line per
 * confirmed or fixed finding, ranked by severity and reach, with a cluster
 * as one line.
 */
export function formatResult({ run, findings, coverage }: BrokerReviewRunResponse): string {
  const lines: string[] = [];
  if (run.status === "finished") {
    lines.push(`Run ${run.id} finished: ${stopReasonText(run.stopReason)}.`);
  } else if (run.status === "waiting_decision") {
    lines.push(
      `Run ${run.id} waits for a decision${run.stopReason ? ` (${stopReasonText(run.stopReason)})` : ""}. Ask the owner to answer it in the Review app.`,
    );
  } else if (ENDED.has(run.status)) {
    lines.push(
      `Run ${run.id} ${run.status}${run.stopReason ? `: ${stopReasonText(run.stopReason)}` : ""}.`,
    );
  } else {
    lines.push(`Run ${run.id} is ${run.status}, at the ${run.stage} stage of round ${run.round}.`);
  }
  if (run.error) lines.push(run.error);
  if (coverage) lines.push("Coverage:", ...coverageLines(coverage).map((l) => `  ${l}`));
  const reported = findings.filter((f) => REPORTED.has(f.verdict));
  const ranked = rankFindings(reported);
  lines.push(
    `Confirmed findings: ${reported.length}${ranked.length < reported.length ? `, in ${ranked.length} items` : ""}.`,
  );
  for (const { finding: f, members } of ranked) {
    const also = members.length > 0 ? ` (also ${members.map((m) => m.id).join(", ")})` : "";
    const kind = evidenceKindOf(f);
    const rests = kind ? ` (${evidenceKindText(kind)})` : "";
    lines.push(`  ${f.id} ${f.severity} ${f.verdict}${rests}${location(f)} ${f.title}${also}`);
  }
  const questions = findings.filter((f) => f.verdict === "pending" && f.intentQuestion);
  if (questions.length > 0) {
    lines.push(`Intent questions for a person: ${questions.length}.`);
    for (const f of questions) {
      lines.push(`  ${f.id} ${f.severity}${location(f)} ${f.title}: ${f.intentQuestion ?? ""}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function exitCodeFor(run: RunState): number {
  if (run.status === "finished") return 0;
  if (run.status === "waiting_decision") return 6;
  if (ENDED.has(run.status)) return 1;
  return 0;
}

/**
 * Reads one of the `--budget-*` options or `--stop-after` into `request`.
 * Returns false for any other option. `aio-drive review start` takes them too.
 */
export function budgetArg(
  request: { budget?: RunBudget; stopAfter?: RunStopAfter },
  arg: string,
  value: () => string,
): boolean {
  const key =
    arg === "--budget-tokens"
      ? "weightedTokens"
      : arg === "--budget-calls"
        ? "calls"
        : arg === "--budget-minutes"
          ? "minutes"
          : null;
  if (key !== null) {
    const v = value();
    const n = Number(v);
    const whole = key !== "minutes";
    if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) {
      throw new Error(`${arg} takes a positive ${whole ? "whole number" : "number"}, not ${v}.`);
    }
    request.budget = { ...request.budget, [key]: n };
    return true;
  }
  if (arg !== "--stop-after") return false;
  const v = value();
  const parsed = RunStopAfterSchema.safeParse(v);
  if (!parsed.success) throw new Error(`--stop-after takes find or verify, not ${v}.`);
  request.stopAfter = parsed.data;
  return true;
}

/**
 * Reads `--finder-template TEMPLATE` into `request`. Returns false for any
 * other option. `aio-drive review start` takes it too.
 */
export function finderTemplateArg(
  request: { finderTemplate?: FinderTemplate },
  arg: string,
  value: () => string,
): boolean {
  if (arg !== "--finder-template") return false;
  const v = value();
  const parsed = FinderTemplateSchema.safeParse(v);
  if (!parsed.success) {
    throw new Error(`--finder-template takes current or checklist, not ${v}.`);
  }
  request.finderTemplate = parsed.data;
  return true;
}

/** The intent options as given, before `intentOf` checks them. */
export interface IntentFlags {
  text?: string;
  fileText?: string;
  pr?: boolean;
}

/**
 * Reads `--intent TEXT`, `--intent-file FILE`, or `--intent-pr` into
 * `flags`, reading the file at once. Returns false for any other option.
 * `aio-drive review start` takes them too.
 */
export function intentArg(flags: IntentFlags, arg: string, value: () => string): boolean {
  if (arg === "--intent") flags.text = value();
  else if (arg === "--intent-pr") flags.pr = true;
  else if (arg === "--intent-file") {
    const file = value();
    try {
      flags.fileText = readFileSync(file, "utf8");
    } catch (err) {
      throw new Error(`Can't read the intent file ${file}: ${(err as Error).message}`, {
        cause: err,
      });
    }
  } else return false;
  return true;
}

/** The run's intent from the options `intentArg` read; throws on a usage error. */
export function intentOf(flags: IntentFlags): RunIntent | undefined {
  return runIntentFromFlags(flags);
}

const timer = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `aio-box-review` and returns its exit status. */
export async function boxReviewMain(argv: readonly string[], io: BoxReviewCliIo): Promise<number> {
  let command: BoxReviewCommand;
  try {
    command = parseBoxReviewArgs(argv);
  } catch (err) {
    io.stderr(`aio-box-review: ${(err as Error).message}\n\n${BOX_REVIEW_USAGE}`);
    return 2;
  }
  if (command.kind === "help") {
    io.stdout(BOX_REVIEW_USAGE);
    return 0;
  }
  const boxId = io.env[BUILD_SOCKET_ENV.boxId];
  if (!boxId) {
    io.stderr(
      `aio-box-review: ${BUILD_SOCKET_ENV.boxId} isn't set. Run aio-box-review in a box session, which the server gives the box's ID.\n`,
    );
    return 2;
  }
  const sleep = io.sleep ?? timer;
  try {
    const client = io.client ?? new BrokerClient({ env: io.env });
    let runId: string;
    if (command.kind === "start") {
      const run = await client.startReview({ boxId, ...command.request });
      runId = run.id;
      io.stderr(
        `Started review run ${run.id} of ${run.request.tip ?? "the checked-out branch"}.\n`,
      );
      if (!command.wait) {
        io.stdout(command.json ? `${JSON.stringify(run, null, 2)}\n` : `${run.id}\n`);
        return 0;
      }
    } else {
      runId = command.runId;
    }
    let result = await client.reviewRun(runId, boxId);
    let last = "";
    while (command.wait && !ENDED.has(result.run.status)) {
      if (result.run.status === "waiting_decision") break;
      const now = `${result.run.status}, ${result.run.stage}, round ${result.run.round}`;
      if (now !== last) io.stderr(`Run ${runId}: ${now}.\n`);
      last = now;
      await sleep(POLL_MS);
      result = await client.reviewRun(runId, boxId);
    }
    io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatResult(result));
    return exitCodeFor(result.run);
  } catch (err) {
    if (err instanceof BrokerError) {
      io.stderr(`aio-box-review: ${err.message}\n`);
      if (err.code === "unreachable" || err.code === "unsupported" || err.code === "protocol") {
        return 3;
      }
      return REFUSED.has(err.code) ? 4 : 1;
    }
    io.stderr(`aio-box-review: ${(err as Error).message}\n`);
    return 1;
  }
}
