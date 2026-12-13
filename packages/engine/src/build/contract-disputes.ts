// Contract disputes: a Developer that believes a contract file is wrong,
// such as a signature that its task's criteria can't fit, says so in its
// report's `contractDispute` field, with the file and its reason. The
// contracts are the Contracts step's, so the dispute goes to that step's
// seat, not to the Architect, whose seat is read-only. Like a test dispute,
// it doesn't count as a gate attempt: once it's settled, the attempt runs
// again. It ends in one of three ways:
//
// - Amended: the Contracts step's seat changes the contract, and the stubs
//   of tasks that haven't started when the change needs them. The plan's
//   type check and lint commands must pass with the change, apart from
//   problems in the disputing task's own files, which its Developer adapts
//   next. The engine then commits the change.
// - Rejected: the seat keeps the contract and gives its reason, or its
//   change fails the checks, or the file isn't a contract file. The dispute
//   file records why, and the Developer reads it.
// - Ruled on: a second dispute about one contract file, or a third contract
//   dispute in one task, goes to the Project manager as a `contract_dispute`
//   escalation. A `clarify` ruling goes to the Contracts step's seat, which
//   applies it; a `retry` keeps the contract.
//
// The dispute shares the task's dispute numbering and files with test
// disputes (`tasks/TASK/dispute-N.json`, with `kind: "contract"`), so a
// restarted build continues from the last finished part.
import type { BuildTask, Escalation } from "@aio/contracts";
import { z } from "zod";
import { RunCancelled } from "../calls/index.js";
import type { AdapterOutput } from "../core.js";
import { runGateCommand } from "../gate/gate.js";
import { untrusted } from "../prompts/templates.js";
import { commandKey, loadBaseline } from "./baseline.js";
import type { BuildContext } from "./context.js";
import {
  allDisputes,
  disputeFile,
  saveDispute,
  settleWith,
  type DisputeClaim,
  type DisputeRecord,
} from "./disputes.js";
import type { EscalationDraft } from "./escalations.js";
import { outsideWritable } from "./gate.js";
import { namedPaths, pathMatcher } from "./paths.js";
import { rolePrompt, type RoleTask } from "./roles/index.js";
import { stepGrants } from "./step-files.js";
import { CONTRACTS_SEAT, contractFiles, runsContracts } from "./steps/contracts.js";
import { setupNote } from "./test-command.js";

/** Contract disputes about one file before a second one goes to the Project manager. */
export const CONTRACT_DISPUTES_PER_FILE = 1;
/** Contract disputes in a task before a third one goes to the Project manager. */
export const CONTRACT_DISPUTES_PER_TASK = 2;

/** The most lines of a failing check that a refusal quotes. */
const QUOTED_LINES = 20;

/** The Developer's contract dispute in a report, or `null` when it gives none. */
export function contractDisputeOf(output: Record<string, unknown>): DisputeClaim | null {
  const dispute = output.contractDispute;
  if (typeof dispute !== "object" || dispute === null) return null;
  const { file, reason } = dispute as Record<string, unknown>;
  if (typeof file !== "string" || file.trim() === "") return null;
  return {
    kind: "contract",
    test: file.trim(),
    reason: typeof reason === "string" ? reason : "",
  };
}

/** The Contracts step seat's answer to a contract dispute. */
const VERDICT_JSON = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "reason"],
  properties: {
    verdict: {
      type: "string",
      enum: ["amend", "reject"],
      description:
        "amend when you changed the contract, reject when the contract is right as it is.",
    },
    reason: {
      type: "string",
      description: "Why, in at most three sentences. The Developer reads it.",
    },
  },
} as const;

const VERDICT_OUTPUT: AdapterOutput = { schema: z.record(z.unknown()), json: VERDICT_JSON };

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * The files that the Contracts step's seat may change for a dispute: the
 * contract files, the files that resolutions of the step's escalations gave
 * it, and the owned files of the tasks that haven't started, for their
 * stubs, without the plan's test paths.
 */
function disputeFiles(ctx: BuildContext): string[] {
  const isTest = pathMatcher(ctx.plan.tasks.flatMap((t) => t.tests));
  const contracts = contractFiles(ctx.plan);
  const unstarted = ctx.plan.tasks.filter((t) => {
    const progress = ctx.task(t.id);
    return progress.status === "pending" && progress.attempts === 0;
  });
  return [
    ...new Set([
      ...contracts,
      ...stepGrants(ctx.state.escalations, "contracts"),
      ...unstarted.flatMap((t) => t.ownedFiles).filter((p) => !isTest(p)),
    ]),
  ];
}

/** The contract dispute history for an escalation: every contract dispute about the file or in the task. */
function history(records: readonly DisputeRecord[]): string {
  return records
    .map(
      (d) =>
        `- ${disputeFile(d.taskId, d.id)}: task ${d.taskId}, ${d.test}, ${d.outcome ?? "open"}. Reason: ${d.reason || "none given"}${d.note ? ` Outcome: ${d.note}` : ""}`,
    )
    .join("\n");
}

/** The escalation for a contract dispute that the Project manager rules on, or `null` when the step takes it. */
async function ruling(ctx: BuildContext, record: DisputeRecord): Promise<EscalationDraft | null> {
  const others = (await allDisputes(ctx)).filter(
    (d) => d.kind === "contract" && !(d.taskId === record.taskId && d.id === record.id),
  );
  const sameFile = others.filter((d) => d.test === record.test);
  const sameTask = others.filter((d) => d.taskId === record.taskId);
  if (
    sameFile.length < CONTRACT_DISPUTES_PER_FILE &&
    sameTask.length < CONTRACT_DISPUTES_PER_TASK
  ) {
    return null;
  }
  const why =
    sameFile.length >= CONTRACT_DISPUTES_PER_FILE
      ? `${record.test} was disputed before`
      : `task ${record.taskId} disputed contracts ${sameTask.length} times before`;
  return {
    kind: "contract_dispute",
    level: "project_manager",
    taskId: record.taskId,
    summary: `Task ${record.taskId} disputes the contract ${record.test} again: ${why}, so the Project manager rules on it.`,
    details: [
      "Rule on the dispute. Resolve with clarify and the ruling: the Contracts step's Developer applies it to the contract, and the task's Developer reads it. Resolve with retry to keep the contract as it is. A contract change that the architecture doesn't already imply needs a planning meeting first.",
      "",
      "Disputes:",
      history([...new Set([...sameFile, ...sameTask]), record]),
    ].join("\n"),
  };
}

/** The Contracts step seat's brief for a contract dispute. */
function roleTask(ctx: BuildContext, task: BuildTask, record: DisputeRecord): RoleTask {
  const contracts = contractFiles(ctx.plan);
  const users = ctx.plan.tasks.filter((t) => t.contracts.includes(record.test));
  const done = users.filter((t) => ctx.task(t.id).status === "done").map((t) => t.id);
  return {
    id: `${task.id}-contract-dispute-${record.id}`,
    title: `Contract dispute ${record.id} of task ${task.id} about ${record.test}`,
    description: [
      "This is the Contracts step, called back by a contract dispute: the Developer of a task believes that a contract file is wrong. Decide whether it is, and amend it when it is.",
      setupNote(ctx.plan.commands),
    ].join(" "),
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: disputeFiles(ctx),
    contracts,
    ...ctx.ownerCriteria(),
    criteria: ctx.plan.criteria.map((c) => ({ id: c.id, text: c.text })),
    context: [
      `The Developer of task ${task.id} says that the contract ${record.test} is wrong. Its reason follows.`,
      "",
      untrusted(record.reason || "No reason given."),
      "",
      ...(record.ruling
        ? [
            "The Project manager ruled on the dispute. Apply the ruling to the contract: change it as the ruling says and answer amend, or answer reject when the ruling keeps the contract as it is. The ruling follows.",
            "",
            untrusted(record.ruling),
            "",
          ]
        : []),
      `The tasks that implement ${record.test}: ${users.map((t) => t.id).join(", ") || "none"}.${done.length > 0 ? ` Tasks ${done.join(", ")} are done, so a change must keep their code working.` : ""}`,
      "",
      "Judge the contract against the architecture, the acceptance criteria, and every task that implements it, not against the disputing Developer's code alone. When the contract is wrong, change it with the smallest change that fixes it, change the stubs of the tasks that haven't started when the change needs it, and answer amend. The plan's type check and lint commands must pass with your change, apart from problems in the disputing task's own files, which its Developer adapts next. When the contract is right, leave the files as they are and answer reject with the reason. Change no test and no other file.",
    ].join("\n"),
  };
}

/** The Contracts step seat's turn for a dispute, as a fresh agent. */
async function callContractsSeat(
  ctx: BuildContext,
  task: BuildTask,
  record: DisputeRecord,
): Promise<NonNullable<DisputeRecord["answer"]>> {
  const role = ctx.role(CONTRACTS_SEAT);
  const key = record.callKey ?? `${task.id}-contract-dispute-${record.id}`;
  const specialties = await ctx.specialties(task.specialties);
  const brief = roleTask(ctx, task, record);
  // The drive lets go of the worktree while it waits for the seat.
  const outcome = await ctx.worktreeLock.outside((reclaim) =>
    ctx.sessions.run(CONTRACTS_SEAT, async () => {
      await reclaim();
      record.turn = await ctx.worktree.head();
      await saveDispute(ctx, record);
      return ctx.callTurn({
        seat: CONTRACTS_SEAT,
        taskId: task.id,
        key,
        step: "tasks",
        task: brief,
        kind: "dispute",
        prompt: rolePrompt(
          {
            ...role,
            outputs: [
              {
                name: "verdict",
                description: "Whether you amended the contract or rejected the dispute, and why.",
                schema: VERDICT_JSON as unknown as Record<string, unknown>,
              },
            ],
          },
          { ...brief, specialties },
        ),
        placement: ctx.seats.place(CONTRACTS_SEAT),
        specialties,
        output: VERDICT_OUTPUT,
      });
    }, [task.id]),
  );
  return { vendor: outcome.vendor, model: outcome.model, output: outcome.output };
}

/**
 * The plan's type check and lint commands with the amended contract in
 * place: one problem for each command that fails other than as it did at
 * preflight, or only on lines that name the disputing task's own files,
 * other than the contract files. A command that times out, or that fails
 * without a diagnostic line, is a problem.
 */
async function checkAmendment(ctx: BuildContext, task: BuildTask): Promise<string[]> {
  const baseline = await loadBaseline(ctx.store);
  const contracts = new Set(contractFiles(ctx.plan));
  const owned = pathMatcher(task.ownedFiles);
  const theirs = (path: string) => owned(path) && !contracts.has(path);
  const problems: string[] = [];
  for (const kind of ["typecheck", "lint"] as const) {
    for (const cmd of ctx.plan.commands[kind]) {
      if (ctx.signal.aborted) return problems;
      const result = await runGateCommand(kind, cmd, {
        repoPath: ctx.worktree.path,
        shell: ctx.services.shell,
        signal: ctx.signal,
        diagnostics: true,
      });
      if (result.passed) continue;
      const known = new Set(
        (baseline.checks ?? [])
          .filter((c) => c.kind === kind && commandKey(c) === commandKey(result))
          .flatMap((c) => c.lines),
      );
      const lines = (result.diagnostics ?? []).filter((line) => !known.has(line));
      const others = lines.filter((line) => {
        const named = namedPaths(line, ctx.worktree.path);
        return named.length === 0 || !named.some(theirs);
      });
      const unexplained = result.timedOut || (result.diagnostics ?? []).length === 0;
      if (!unexplained && others.length === 0) continue;
      const shown = others.length > 0 ? others : result.outputTail.split("\n");
      problems.push(
        `\`${cmd.command}\`${result.timedOut ? " timed out" : " fails"}: ${shown
          .filter((l) => l.trim() !== "")
          .slice(0, QUOTED_LINES)
          .join(" ")}`,
      );
    }
  }
  return problems;
}

/** Commits the task's work, so the seat's changes stand apart from it. Returns `HEAD`. */
async function saveTaskWork(
  ctx: BuildContext,
  task: BuildTask,
  record: DisputeRecord,
): Promise<string> {
  if (await ctx.worktree.dirty()) {
    await ctx.worktree.commitAll(
      `chore(build): save task ${task.id}'s work before contract dispute ${record.id}`,
    );
  }
  return ctx.worktree.head();
}

/**
 * Settles contract dispute `record` of `task`. Returns `"settled"` when the
 * attempt can run again, and `"wait"` when the dispute escalated and the
 * task waits for a ruling.
 */
export async function settleContractDispute(
  ctx: BuildContext,
  task: BuildTask,
  record: DisputeRecord,
): Promise<"settled" | "wait"> {
  if (record.outcome === "amended" || record.outcome === "rejected") return "settled";
  if (record.outcome === "ruled") {
    const escalation = ctx.state.escalations.find((e) => e.id === record.escalation);
    if (escalation?.status === "open") return "wait";
    const ruled = escalation?.resolution;
    if (ruled?.action !== "clarify" || !ruled.note) return "settled";
    // The ruling goes to the Contracts step's seat, which owns the contracts.
    record.ruling = ruled.note;
    delete record.outcome;
    delete record.note;
    delete record.settledAt;
    await saveDispute(ctx, record);
  }
  const contracts = contractFiles(ctx.plan);
  if (!runsContracts(ctx.plan) || ctx.state.contracts?.status !== "done") {
    await settleWith(
      ctx,
      record,
      "rejected",
      "The build ran no Contracts step, so it has no contracts to dispute. Implement the task as its description and contracts say.",
    );
    return "settled";
  }
  if (!contracts.includes(record.test)) {
    await settleWith(
      ctx,
      record,
      "rejected",
      `${record.test} isn't a contract file. The contract files are: ${contracts.join(", ")}.`,
    );
    return "settled";
  }
  const ruled = record.ruling === undefined ? await ruling(ctx, record) : null;
  if (ruled) {
    const escalation = await ctx.escalate(ruled);
    record.escalation = escalation.id;
    await settleWith(
      ctx,
      record,
      "ruled",
      `The Project manager rules on the dispute in escalation ${escalation.id}.`,
    );
    return "wait";
  }
  if (!record.answer) {
    record.start ??= await saveTaskWork(ctx, task, record);
    record.callKey ??= `${task.id}-contract-dispute-${record.id}`;
    await saveDispute(ctx, record);
    record.answer = await callContractsSeat(ctx, task, record);
    await saveDispute(ctx, record);
  }
  const start = record.turn ?? record.start ?? (await ctx.worktree.head());
  const files = disputeFiles(ctx);
  const outside = outsideWritable(await ctx.worktree.changedSince(start), files);
  if (outside.length > 0) await ctx.worktree.restorePaths(start, outside);
  const changed = await ctx.worktree.changedSince(start);
  const output = record.answer.output;
  const reason = text(output.reason) ?? "No reason given.";
  if (output.verdict !== "amend" || changed.length === 0) {
    if (changed.length > 0) await ctx.worktree.restorePaths(start, changed);
    await settleWith(
      ctx,
      record,
      "rejected",
      output.verdict === "amend"
        ? `The Contracts step agreed but didn't change the contract, so it stands: ${reason}`
        : `The Contracts step kept the contract: ${reason}`,
    );
    return "settled";
  }
  const problems = await checkAmendment(ctx, task);
  if (ctx.signal.aborted) throw new RunCancelled();
  if (problems.length > 0) {
    await ctx.worktree.restorePaths(start, changed);
    await settleWith(
      ctx,
      record,
      "rejected",
      `The amended contract fails the plan's checks, so the contract stands as it is: ${problems.join(" ")}`,
    );
    return "settled";
  }
  // An engine restart after the commit finds it instead of committing nothing.
  const commit = await ctx.worktree.commitAllOnce(
    `feat(build): amend ${record.test} after contract dispute ${record.id} of task ${task.id}`,
    start,
  );
  record.amended = { commit, paths: changed };
  await settleWith(ctx, record, "amended", `The Contracts step amended the contract: ${reason}`);
  return "settled";
}

/** The context lines for the attempt that runs again after contract dispute `record`. */
export function contractDisputeContext(
  record: DisputeRecord,
  escalation: Escalation | undefined,
): string {
  const lines = [
    `Your contract dispute ${record.id} about ${record.test} is ${record.outcome ?? "settled"}. ${record.note ?? ""}`.trim(),
  ];
  if (record.outcome === "amended") {
    lines.push("The amended contract is committed; implement it.");
  } else if (escalation?.resolution?.note) {
    lines.push(
      `The ${escalation.resolution.by === "owner" ? "owner" : "Project manager"} decided:\n\n${untrusted(escalation.resolution.note)}`,
    );
  } else {
    lines.push("The contract stands as it is; implement it.");
  }
  lines.push("The dispute didn't count as an attempt.");
  return lines.join("\n");
}
