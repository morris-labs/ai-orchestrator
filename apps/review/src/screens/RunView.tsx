// The run view: stepper, round counter, roles with manual assignment,
// profile switch, controls, the decision panel, round summaries, the run's
// live agents, and cost per round.
import {
  coverageIsolationLines,
  runDepth,
  stopReasonText,
  type CoverageReviewerKind,
  type CoverageStatement,
  type Decision,
  type DecisionOption,
  type FileGroup,
  type Finding,
  type Role,
  type Severity,
  type RoundSummary,
  type RunBudget,
  type RunState,
  type Vendor,
} from "@aio/contracts";
import {
  AgentsTable,
  VENDOR_LABELS,
  VENDORS,
  agentRows,
  formatDuration,
  formatUsd,
  useNow,
} from "@aio/ui/dashboard";
import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorBanner, IsolationBadge, RunStatusBadge, shortId } from "../components/common.js";
import { ProfileSelect, RoleTable } from "../components/roles.js";
import { draftFromRoles, sameVendors, type RoleDraft } from "../components/rolesModel.js";
import { EventBuffer } from "../state/eventBuffer.js";
import { href } from "../state/router.js";
import { useApiClient, useAnyEvent } from "@aio/ui/hooks";
import { useStore } from "../state/store.js";
import { VERIFY_FLOOR_OPTIONS } from "./launcherModel.js";
import {
  budgetRows,
  decisionView,
  raisedBudget,
  type BudgetLimit,
  isNewerRun,
  oscillationPairs,
  runControls,
  runProgress,
  stepStates,
  taskRows,
  type TaskRow,
} from "./runModel.js";

export function StageStepper({ run }: { run: Pick<RunState, "stage" | "status" | "request"> }) {
  const steps = stepStates(run.request.pipeline, run.stage, run.status);
  return (
    <ol className="stepper" aria-label="Stages">
      {steps.map((s) => (
        <li
          key={s.stage}
          className={`step step-${s.state}`}
          data-state={s.state}
          aria-current={s.state !== "done" && s.state !== "todo" ? "step" : undefined}
        >
          <span className="step-icon" aria-hidden="true">
            {
              { done: "✓", current: "◐", todo: "○", paused: "‖", blocked: "▲", failed: "✕" }[
                s.state
              ]
            }
          </span>
          {s.stage}
        </li>
      ))}
    </ol>
  );
}

function FindingCard({ finding, label }: { finding: Finding; label?: string }) {
  return (
    <article className="finding-card">
      {label ? <div className="muted small">{label}</div> : null}
      <h4>
        {finding.id} <span className={`sev sev-${finding.severity}`}>{finding.severity}</span>{" "}
        {finding.title}
      </h4>
      <p className="mono small">
        {finding.file ?? "No location"}
        {finding.lines ? `:${finding.lines[0]}-${finding.lines[1]}` : ""} · round {finding.round} ·{" "}
        {finding.verdict}
      </p>
      <p>{finding.failureCase}</p>
      {finding.evidence ? <pre className="evidence">{finding.evidence}</pre> : null}
    </article>
  );
}

/**
 * A budget decision's spend against each limit, with a field to raise each
 * limit and a button that resumes with the raised budget.
 */
function BudgetRaise({
  decision,
  busy,
  onRaise,
}: {
  decision: Decision;
  busy?: boolean | undefined;
  onRaise: (budget: RunBudget) => void;
}) {
  const rows = budgetRows(decision);
  const [fields, setFields] = useState<Partial<Record<BudgetLimit, string>>>({});
  if (rows.length === 0) return null;
  const raised = raisedBudget(fields);
  const projected = rows.some((r) => r.projected !== "");
  return (
    <>
      <div className="ab-table-wrap">
        <table className="ab-table" aria-label="Budget">
          <thead>
            <tr>
              <th scope="col">Limit</th>
              <th scope="col">Spent</th>
              {projected ? <th scope="col">Verifying adds</th> : null}
              <th scope="col">Budget</th>
              <th scope="col">Raise to</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.limit} aria-label={r.label}>
                <th scope="row">{r.label}</th>
                <td>{r.spent}</td>
                {projected ? <td>{r.projected}</td> : null}
                <td>{r.budget}</td>
                <td>
                  <input
                    inputMode="decimal"
                    aria-label={`New ${r.label.toLowerCase()} limit`}
                    value={fields[r.limit] ?? ""}
                    onChange={(e) => setFields({ ...fields, [r.limit]: e.target.value })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {raised === null ? (
        <p className="banner banner-error">
          ✕ Enter a positive number, a whole one except for minutes.
        </p>
      ) : null}
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={busy || !raised}
          onClick={() => raised && onRaise(raised)}
        >
          Raise the budget and resume
        </button>
      </div>
    </>
  );
}

export function DecisionPanel({
  decision,
  findings,
  onDecide,
  busy,
}: {
  decision: Decision;
  findings: readonly Finding[];
  onDecide: (option: DecisionOption, reason: string, budget?: RunBudget) => void;
  busy?: boolean;
}) {
  const view = decisionView(decision);
  const [reason, setReason] = useState("");
  return (
    <section className="card decision" aria-label="Decision needed" role="region">
      <h3>▲ {view.title}</h3>
      <p>{view.explanation}</p>
      {decision.message ? <p className="decision-message">{decision.message}</p> : null}
      {view.compareVersions
        ? oscillationPairs(findings).map(({ before, after }) => (
            <div key={before.fingerprint} className="compare">
              <FindingCard finding={before} label="Before: closed by a fix" />
              <FindingCard finding={after} label="Now: raised again" />
            </div>
          ))
        : findings.map((f) => <FindingCard key={f.id} finding={f} />)}
      {decision.kind === "budget" ? (
        <BudgetRaise
          decision={decision}
          busy={busy}
          onRaise={(budget) => onDecide("resume", reason.trim(), budget)}
        />
      ) : null}
      {view.buttons.some((b) => b.needsReason) ? (
        <label className="field">
          <span className="field-label">Reason for waiving</span>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Accepted risk: …"
          />
        </label>
      ) : null}
      <div className="actions">
        {view.buttons.map((b) => (
          <button
            key={b.option}
            type="button"
            className={
              b.option === "cancel" ? "danger" : b.option === "resume" ? "primary" : undefined
            }
            disabled={busy || (b.needsReason && reason.trim() === "")}
            onClick={() => onDecide(b.option, reason.trim())}
          >
            {b.label}
          </button>
        ))}
      </div>
    </section>
  );
}

function RoundTable({ rounds }: { rounds: readonly RoundSummary[] }) {
  if (rounds.length === 0) return <p className="muted">No round has finished.</p>;
  const total = rounds.reduce((s, r) => s + r.costUsd, 0);
  return (
    <div className="ab-table-wrap">
      <table className="ab-table">
        <thead>
          <tr>
            <th scope="col">Round</th>
            {VENDORS.map((v) => (
              <th key={v} scope="col">
                {VENDOR_LABELS[v]} raised / confirmed / disproved
              </th>
            ))}
            <th scope="col">Fixed</th>
            <th scope="col">Overlap</th>
            <th scope="col">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rounds.map((r) => (
            <tr key={r.round}>
              <td className="ab-num">{r.round}</td>
              {VENDORS.map((v) => {
                const s = r.perVendor[v];
                return (
                  <td key={v} className="ab-num">
                    {s ? `${s.raised} / ${s.confirmed} / ${s.disproved}` : "–"}
                  </td>
                );
              })}
              <td className="ab-num">{r.fixed}</td>
              <td className="ab-num">{Math.round(r.overlapRate * 100)}%</td>
              <td className="ab-num">{formatUsd(r.costUsd)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={VENDORS.length + 3}>
              Total
            </th>
            <td className="ab-num">{formatUsd(total)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** The accounts a run asked for, or nothing for a run on every vendor's default. */
function accountsNote(accounts: RunState["request"]["accounts"]) {
  const ids = Object.values(accounts ?? {}).filter((id): id is string => !!id);
  if (ids.length === 0) return null;
  const list =
    ids.length <= 2 ? ids.join(" and ") : `${ids.slice(0, -1).join(", ")}, and ${ids.at(-1) ?? ""}`;
  const rest = ids.length < 3 ? " Other vendors use their default accounts." : "";
  return <p className="small">{`Accounts: ${list}.${rest}`}</p>;
}

function RoleEditor({
  run,
  disabled,
  onAssign,
}: {
  run: RunState;
  disabled: boolean;
  onAssign: (role: Role, vendors: Vendor[]) => void;
}) {
  // Reset the draft only when the run's roles actually change. Resetting from
  // an effect raced a click made before the mount effect flushed: the effect's
  // update landed after the click's and wiped the choice.
  const rolesKey = JSON.stringify(run.roles);
  const [draft, setDraft] = useState<RoleDraft>(() => draftFromRoles(run.roles));
  const [draftKey, setDraftKey] = useState(rolesKey);
  if (draftKey !== rolesKey) {
    setDraftKey(rolesKey);
    setDraft(draftFromRoles(run.roles));
  }
  const current = draftFromRoles(run.roles);
  return (
    <RoleTable
      value={draft}
      disabled={disabled}
      onChange={(role, vendors) => setDraft((d) => ({ ...d, [role]: vendors }))}
      action={{
        header: "Apply",
        render: (role, chosen) => (
          <button
            type="button"
            disabled={disabled || sameVendors(chosen, current[role]) || chosen.length === 0}
            onClick={() => onAssign(role, chosen)}
          >
            Assign
          </button>
        ),
      }}
    />
  );
}

/** Retries a failed run. The role table on this page changes vendors first. */
function RetryControl({
  run,
  busy,
  onRetry,
}: {
  run: RunState;
  busy: boolean;
  onRetry: (verifyFloor: Severity | "all", finishWithClaude?: boolean) => void;
}) {
  const [floor, setFloor] = useState<Severity | "all">(run.request.verifyFloor ?? "all");
  return (
    <>
      <label>
        Verification floor{" "}
        <select
          value={floor}
          disabled={busy}
          onChange={(e) => setFloor(e.target.value as Severity | "all")}
        >
          {VERIFY_FLOOR_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="primary" disabled={busy} onClick={() => onRetry(floor)}>
        Retry
      </button>
      <button
        type="button"
        disabled={busy}
        title="Gives the remaining work to Claude and turns off the cross-vendor rule, so Claude checks its own findings."
        onClick={() => onRetry(floor, true)}
      >
        Finish with Claude
      </button>
    </>
  );
}

const TASK_STATE_LABELS: Record<TaskRow["state"], string> = {
  queued: "○ Queued",
  running: "◐ Running",
  done: "✓ Done",
  failed: "▲ Failed",
  skipped: "– Skipped",
  "planned later": "… Planned later",
};

/**
 * The flow reviewers the run derived from shared state for its first round,
 * and the notes on why it derived none or left some out.
 */
const REVIEWER_KIND_LABELS: Record<CoverageReviewerKind, string> = {
  full: "Full review",
  question: "Focused question (tests, config, or docs)",
  whole_diff: "Whole-diff reviewer",
};

const OUTCOME_LABELS: Record<CoverageStatement["outcome"], string> = {
  clean: "No confirmed findings in what the run checked",
  clean_withheld: "Ended clean, but not called clean",
  findings: "Findings for a person",
  incomplete: "Incomplete",
};

/**
 * What the run checked, in place of a bare "clean": the summary, why the
 * run withholds the word, what each round reviewed, the flows, what the run
 * skipped, its candidates, and what it didn't check.
 */
/**
 * What the run's verdicts rest on, with each kind's share, and what the
 * engine's reruns of the disprovers' scripts did. Nothing without verdicts.
 */
function EvidenceLine({ candidates: c }: { candidates: CoverageStatement["candidates"] }) {
  const e = c.evidence;
  const total = e.executed + e.staticScript + e.reading;
  if (total === 0) return null;
  const share = (n: number) => `${Math.round((100 * n) / total)}%`;
  const sc = c.scriptChecks;
  const reruns =
    sc.total > 0
      ? ` Script reruns: ${sc.reproduced} reproduced the flaw, ${sc.clean} ran clean, ${sc.failed} failed, and ${sc.notRun} didn't run.`
      : "";
  return (
    <p className="small">
      {`Evidence: ${total} ${total === 1 ? "verdict" : "verdicts"}: ${e.executed} executed check (${share(e.executed)}), ${e.staticScript} static script (${share(e.staticScript)}), ${e.reading} code reading (${share(e.reading)}).${reruns}`}
    </p>
  );
}

export function CoveragePanel({ coverage }: { coverage: CoverageStatement }) {
  const c = coverage.candidates;
  // Which user the review roles ran as, with a warning for the container user.
  const isolation = coverageIsolationLines(coverage);
  return (
    <section className="card" aria-label="Coverage">
      <h3>Coverage: {OUTCOME_LABELS[coverage.outcome]}</h3>
      <p>{coverage.summary}</p>
      {coverage.cleanWithheld.length > 0 ? (
        <div className="banner banner-warning">
          <strong>Not called clean</strong>
          <ul>
            {coverage.cleanWithheld.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="ab-table-wrap">
        <table className="ab-table" aria-label="Reviewed">
          <thead>
            <tr>
              <th scope="col">Round</th>
              <th scope="col">Reviewer</th>
              <th scope="col">Groups</th>
              <th scope="col">Files</th>
              <th scope="col">Changed lines</th>
            </tr>
          </thead>
          <tbody>
            {coverage.rounds.flatMap((r) => [
              ...r.reviewed.map((k) => (
                <tr key={`${r.round}-${k.kind}`}>
                  <td>{r.round}</td>
                  <td>{REVIEWER_KIND_LABELS[k.kind]}</td>
                  <td className="ab-num">{k.groups}</td>
                  <td className="ab-num">{k.files}</td>
                  <td className="ab-num">{k.lines.toLocaleString()}</td>
                </tr>
              )),
              ...r.unreviewed.map((u) => (
                <tr key={`${r.round}-${u.groupId}`}>
                  <td>{r.round}</td>
                  <td>
                    Not reviewed: {u.groupId}. {u.reason}
                  </td>
                  <td className="ab-num">1</td>
                  <td className="ab-num">{u.files}</td>
                  <td className="ab-num">{u.lines.toLocaleString()}</td>
                </tr>
              )),
            ])}
          </tbody>
        </table>
      </div>
      {coverage.flows.length > 0 ? (
        <p className="small">
          Flows:{" "}
          {coverage.flows
            .map(
              (f) =>
                `${f.id} (${f.title}${f.ran ? "" : ", didn't run"}${f.diffOmitted ? ", read the diff with Git" : ""})`,
            )
            .join(", ")}
          .
        </p>
      ) : (
        <p className="small">Flows: none ran.</p>
      )}
      <p className="small">
        Candidates: {c.raised} raised, {c.findings} findings after the merge
        {c.clusters > 0 ? ` in ${c.clusters} clusters` : ""}; {c.confirmed + c.fixed} confirmed (
        {c.fixed} fixed), {c.disproved} disproved, {c.belowFloor} below the floor,{" "}
        {c.triageDeclined ? `${c.triageDeclined} declined by triage, ` : ""}
        {c.unverified} unverified, {c.intentQuestions} intent questions.
      </p>
      <EvidenceLine candidates={c} />
      {coverage.skipped.length > 0 ? (
        <>
          <h4>Skipped</h4>
          <ul className="small">
            {coverage.skipped.map((k, i) => (
              <li key={i}>{k.reason}</li>
            ))}
          </ul>
        </>
      ) : null}
      {isolation.length > 0 ? (
        <div
          className={`banner ${isolation[0]?.startsWith("Warning:") ? "banner-warning" : ""} small`}
          aria-label="Review isolation coverage"
        >
          {isolation.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      ) : null}
      <h4>Not checked</h4>
      <ul className="small">
        {coverage.notChecked.map((n, i) => (
          <li key={i}>{n}</li>
        ))}
      </ul>
    </section>
  );
}

function DerivedFlowList({ derived }: { derived: NonNullable<RunState["derivedFlows"]> }) {
  return (
    <section className="card" aria-label="Derived flows">
      <h3>Derived flows</h3>
      <p className="muted small">
        Each flow follows shared state that two or more changed files write, and reviews where those
        features meet in the first round.
      </p>
      {derived.flows.length > 0 ? (
        <div className="ab-table-wrap">
          <table className="ab-table" aria-label="Derived flows">
            <thead>
              <tr>
                <th scope="col">Flow</th>
                <th scope="col">Shared state</th>
                <th scope="col">Writers</th>
                <th scope="col">Files</th>
              </tr>
            </thead>
            <tbody>
              {derived.flows.map((f) => (
                <tr key={f.id}>
                  <td>{f.id}</td>
                  <td>{f.entities.map((e) => `${e.name} ${e.kind}`).join(", ")}</td>
                  <td>{f.writers.join(", ")}</td>
                  <td className="ab-num">{f.files.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {derived.notes.map((note, i) => (
        <p key={i} className="muted small">
          {note}
        </p>
      ))}
    </section>
  );
}

/** Every task of the run in pipeline order, with what remains and each call's effort. */
export function TaskList({ run }: { run: RunState }) {
  const rows = taskRows(run);
  const active = !["finished", "failed", "cancelled"].includes(run.status);
  const now = useNow(active);
  const progress = runProgress(run, now);
  const count = (state: TaskRow["state"]) => rows.filter((r) => r.state === state).length;
  return (
    <section className="card" aria-label="Task list">
      <h3>Task list</h3>
      {rows.length === 0 ? (
        <p className="muted">The engine lists the tasks when the first round starts.</p>
      ) : (
        <>
          <div className="task-progress">
            <progress
              max={Math.max(progress.total, 1)}
              value={progress.finished}
              aria-label="Tasks finished"
            />
            <span className="ab-num">{Math.round(progress.fraction * 100)}%</span>
            <span>Elapsed {formatDuration(progress.elapsedMs)}</span>
            <span>
              {progress.remainingMs === null
                ? "Remaining: known after the first task finishes"
                : active
                  ? `About ${formatDuration(progress.remainingMs)} remaining${progress.moreLater ? ", plus stages planned later" : ""}`
                  : "Ended"}
            </span>
          </div>
          <p className="muted small">
            {count("done")} done, {count("running")} running, {count("queued")} queued
            {count("planned later") ? `, ${count("planned later")} stages planned later` : ""}
            {count("failed") ? `, ${count("failed")} failed` : ""}. The engine adds a task it plans
            later in pipeline order, and the queue positions after it move down.
          </p>
          <div className="ab-table-wrap">
            <table className="ab-table">
              <thead>
                <tr>
                  <th scope="col">Queue</th>
                  <th scope="col">Round</th>
                  <th scope="col">Task</th>
                  <th scope="col">Vendor</th>
                  <th scope="col">Effort</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.key}
                    className={r.state === "done" || r.state === "skipped" ? "muted" : ""}
                  >
                    <td className="ab-num">{r.position ?? ""}</td>
                    <td className="ab-num">{r.round}</td>
                    <td>{r.label}</td>
                    <td>{r.vendor ?? "To be assigned"}</td>
                    <td>{r.effort}</td>
                    <td>{TASK_STATE_LABELS[r.state]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

export function RunView({ runId }: { runId: string }) {
  const api = useApiClient();
  const [run, setRun] = useState<RunState | null>(null);
  const [rounds, setRounds] = useState<RoundSummary[]>([]);
  const [groups, setGroups] = useState<FileGroup[]>([]);
  const [coverage, setCoverage] = useState<CoverageStatement | null>(null);
  const [decisionFindings, setDecisionFindings] = useState<Finding[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const resets = useStore((s) => s.resets);
  const dashboard = useStore((s) => s.dashboard);
  const agents = agentRows(dashboard, runId);
  const round = run?.round;

  // The tiers are extra detail: a failed read leaves the run view as it is,
  // and the next round or reconnect reads them again. The first read waits
  // for the run, so one mount makes one request.
  useEffect(() => {
    if (round === undefined) return;
    let live = true;
    api.call("runs.groups", { params: { runId } }).then(
      (r) => live && setGroups(r.groups),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api, runId, round, resets]);

  // The coverage statement is extra detail too: a server without it, or a
  // failed read, leaves it out. It changes when the run moves on.
  const status = run?.status;
  const stage = run?.stage;
  useEffect(() => {
    if (round === undefined) return;
    let live = true;
    api.call("runs.coverage", { params: { runId } }).then(
      (c) => live && setCoverage(c),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api, runId, round, status, stage, resets]);

  // The newest run state seen from either REST or the event stream. Kept in
  // a ref so a late response can be compared without a state updater.
  const latest = useRef<RunState | null>(null);
  // The run as the last stage.changed left it. A run from REST at the same
  // `updatedAt` but another stage predates that event.
  const stageEvent = useRef<{ updatedAt: string; stage: RunState["stage"] } | null>(null);
  const applyRun = useCallback((next: RunState): boolean => {
    if (!isNewerRun(latest.current, next)) return false;
    const s = stageEvent.current;
    if (s && next.updatedAt === s.updatedAt && next.stage !== s.stage) return false;
    latest.current = next;
    setRun(next);
    return true;
  }, []);

  const load = useCallback(async () => {
    try {
      const [r, rs] = await Promise.all([
        api.call("runs.get", { params: { runId } }),
        api.call("runs.rounds", { params: { runId } }),
      ]);
      // The rounds come from the same moment as the run, so a stale run
      // means stale rounds too.
      if (applyRun(r)) setRounds(rs.rounds);
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [api, runId, applyRun]);

  useEffect(() => {
    void load();
  }, [load, resets]);

  useAnyEvent((e) => {
    if (e.type === "run.changed" && e.run.id === runId) {
      if (!applyRun(e.run)) return;
      const summary = e.roundSummary;
      if (summary)
        setRounds((rs) =>
          [...rs.filter((r) => r.round !== summary.round), summary].sort(
            (a, b) => a.round - b.round,
          ),
        );
    } else if (e.type === "stage.changed" && e.runId === runId) {
      const prev = latest.current;
      if (prev) {
        // The event's time is when the run changed, so it counts as the
        // run's `updatedAt`, and a REST run from before it is older.
        const updatedAt = Date.parse(e.time) > Date.parse(prev.updatedAt) ? e.time : prev.updatedAt;
        latest.current = { ...prev, stage: e.stage, round: e.round, updatedAt };
        stageEvent.current = { updatedAt, stage: e.stage };
        setRun(latest.current);
      }
    }
  });

  const decisionKey = run?.decision ? run.decision.findingIds.join(",") : "";
  useEffect(() => {
    if (!run?.decision) {
      setDecisionFindings([]);
      return;
    }
    const ids = run.decision.findingIds;
    let live = true;
    (async () => {
      const found = await Promise.all(
        ids.map((findingId) =>
          api.call("findings.get", { params: { runId, findingId } }).then((d) => d.finding),
        ),
      );
      // For an oscillation, also load earlier findings with the same fingerprint.
      if (run.decision?.kind === "oscillation") {
        const { findings } = await api.call("findings.list", { params: { runId } });
        const prints = new Set(found.map((f) => f.fingerprint));
        for (const f of findings)
          if (prints.has(f.fingerprint) && !found.some((x) => x.id === f.id)) found.push(f);
      }
      if (live) setDecisionFindings(found);
    })().catch(setError);
    return () => {
      live = false;
    };
  }, [api, runId, decisionKey]);

  async function act(fn: () => Promise<RunState>) {
    setBusy(true);
    try {
      applyRun(await fn());
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (!run) {
    return (
      <div className="screen">
        <h2>Run {shortId(runId)}</h2>
        <ErrorBanner error={error} />
        {!error ? <p className="muted">Loading…</p> : null}
      </div>
    );
  }

  const controls = runControls(run);
  const params = { runId };
  const liveCost = dashboard.runs[runId]?.liveCostByRound ?? {};
  const currentRoundCost = liveCost[run.round];

  return (
    <div className="screen">
      <header className="run-head">
        <div>
          <h2>
            Run <span className="mono">{shortId(run.id)}</span>{" "}
            <RunStatusBadge status={run.status} /> <IsolationBadge isolation={run.isolation} />
          </h2>
          <p className="muted small">
            {run.request.pipeline} · {run.request.repoPath} ·{" "}
            {run.request.scope === "whole"
              ? "whole project"
              : `base ${run.request.base}${run.baseSha ? ` (${run.baseSha.slice(0, 8)})` : ""}`}{" "}
            · tip {run.request.tip ?? "checked-out branch"}
            {run.request.excludePaths?.length
              ? ` · excludes ${run.request.excludePaths.join(", ")}`
              : ""}
            {run.request.readOnly ? " · read-only" : ""} · depth {runDepth(run.request)}
          </p>
          {run.policyFile ? (
            <p className="muted small">
              Policy file: <code>{run.policyFile}</code>
            </p>
          ) : null}
        </div>
        <div className="round-counter" aria-label="Round">
          <span className="tile-label">Round</span>
          <span className="tile-value">
            {run.round} {/* A run that continued after a push has its own cap past this one. */}
            {run.round > run.request.roundCap ? null : (
              <span className="muted">of {run.request.roundCap}</span>
            )}
          </span>
          {currentRoundCost !== undefined ? (
            <span className="muted small">{formatUsd(currentRoundCost)} so far this round</span>
          ) : null}
        </div>
      </header>
      <ErrorBanner error={error} />
      <StageStepper run={run} />
      {run.stopReason ? <p className="muted">Stopped: {stopReasonText(run.stopReason)}.</p> : null}
      {run.error ? <p className="banner banner-error">✕ {run.error}</p> : null}
      {(run.notices ?? []).map((notice, i) => (
        <p key={i} className="banner banner-warning">
          ! {notice}
        </p>
      ))}
      {run.pausedUntil ? (
        <p className="banner banner-warning">
          ‖ Paused until {new Date(run.pausedUntil).toLocaleString()}.
        </p>
      ) : null}

      {run.status === "waiting_decision" && run.decision ? (
        <DecisionPanel
          decision={run.decision}
          findings={decisionFindings}
          busy={busy}
          onDecide={(option, reason, budget) =>
            void act(() =>
              api.call("runs.decide", {
                params,
                body: {
                  option,
                  // An empty list lets the engine waive the decision's
                  // findings that are not fixed. An oscillation lists the
                  // fixed finding too, which must keep its verdict.
                  waiveFindingIds: [],
                  reason: reason || undefined,
                  ...(budget ? { budget } : {}),
                },
              }),
            )
          }
        />
      ) : null}

      <div className="actions">
        {controls.pause ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void act(() => api.call("runs.pause", { params }))}
          >
            Pause
          </button>
        ) : null}
        {controls.resume ? (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void act(() => api.call("runs.resume", { params }))}
          >
            Resume
          </button>
        ) : null}
        {controls.retry ? (
          <RetryControl
            run={run}
            busy={busy}
            onRetry={(verifyFloor, finishWithClaude) =>
              void act(() =>
                api.call("runs.retry", { params, body: { verifyFloor, finishWithClaude } }),
              )
            }
          />
        ) : null}
        {controls.rebaseBase ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void act(() => api.call("runs.rebaseBase", { params }))}
          >
            Re-resolve base
          </button>
        ) : null}
        {controls.cancel ? (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => void act(() => api.call("runs.cancel", { params }))}
          >
            Cancel run
          </button>
        ) : null}
        {controls.push ? (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() =>
              void act(() => api.call("runs.push", { params, body: { draft: false } }))
            }
          >
            Push and open the pull request
          </button>
        ) : null}
        {run.prUrl ? (
          <a href={run.prUrl} target="_blank" rel="noreferrer">
            Pull request #{run.prNumber}
          </a>
        ) : null}
        <a href={href("/findings", { run: run.id })}>Findings</a>
      </div>

      <section className="card">
        <h3>Profile and roles</h3>
        <label className="field inline">
          <span className="field-label">Profile</span>
          <ProfileSelect
            value={run.profile}
            disabled={!controls.steer || busy}
            onChange={(profile) =>
              void act(() => api.call("runs.profile", { params, body: { profile } }))
            }
          />
        </label>
        <p className="muted small">
          A profile applies from the next round. A role applies to calls that haven&apos;t started.
        </p>
        {run.request.singleVendor ? (
          <p className="small">
            Single vendor: every call of this run goes to {run.request.singleVendor}, with the
            cross-vendor rule off.
          </p>
        ) : null}
        {run.request.codexAstra ? (
          <p className="small">Codex models: Astra at the large tier and Sol at the medium tier.</p>
        ) : null}
        {accountsNote(run.request.accounts)}
        <RoleEditor
          run={run}
          disabled={!controls.steer || busy}
          onAssign={(role, vendors) =>
            void act(() => api.call("runs.assign", { params, body: { role, vendors } }))
          }
        />
      </section>

      <section className="card">
        <h3>Round summaries</h3>
        <RoundTable rounds={rounds} />
      </section>

      {groups.some((g) => g.tier) ? (
        <section className="card">
          <h3>Model tiers</h3>
          <p className="muted small">
            Each group&apos;s base tier. A call&apos;s role, persisting findings, or a malformed
            answer can move it up; the agents table shows the tier each call used.
          </p>
          <table className="ab-table" aria-label="Model tiers">
            <thead>
              <tr>
                <th scope="col">Group</th>
                <th scope="col">Tier</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.id}>
                  <td>{g.id}</td>
                  <td>{g.tier ?? "None"}</td>
                  <td>{g.tierReason ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      {coverage ? <CoveragePanel coverage={coverage} /> : null}

      {run.derivedFlows ? <DerivedFlowList derived={run.derivedFlows} /> : null}

      <TaskList run={run} />

      <AgentsTable agents={agents} title="Agents in this run" />
    </div>
  );
}

export function RunList() {
  const api = useApiClient();
  const [runs, setRuns] = useState<RunState[]>([]);
  const [error, setError] = useState<unknown>(null);
  const resets = useStore((s) => s.resets);
  // Runs that change while the list loads keep their newer state.
  const [buffer] = useState(() => new EventBuffer<RunState>());
  useEffect(() => {
    let live = true;
    const during = buffer.start();
    api.call("runs.list").then(
      (r) => {
        if (!live) return;
        setRuns(
          buffer.finish(
            during,
            r.runs,
            (x) => x.id,
            (e, l) => isNewerRun(l, e),
          ),
        );
      },
      (err: unknown) => {
        buffer.cancel(during);
        if (live) setError(err);
      },
    );
    return () => {
      live = false;
      buffer.cancel(during);
    };
  }, [api, resets, buffer]);
  useAnyEvent((e) => {
    if (e.type !== "run.changed") return;
    buffer.record(e.run.id, e.run);
    setRuns((rs) => [e.run, ...rs.filter((r) => r.id !== e.run.id)]);
  });
  const sorted = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <div className="screen">
      <h2>Runs</h2>
      <ErrorBanner error={error} />
      {sorted.length === 0 ? (
        <p className="muted">
          No runs yet. <a href={href("/launch")}>Start one.</a>
        </p>
      ) : (
        <table className="ab-table">
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Status</th>
              <th scope="col">Stage</th>
              <th scope="col">Round</th>
              <th scope="col">Repository</th>
              <th scope="col">Started</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => (
              <tr key={r.id}>
                <td>
                  <a className="mono" href={href(`/runs/${r.id}`)}>
                    {shortId(r.id)}
                  </a>
                </td>
                <td>
                  <RunStatusBadge status={r.status} />
                </td>
                <td>{r.stage}</td>
                <td className="ab-num">{r.round}</td>
                <td className="mono">{r.request.repoPath}</td>
                <td>{new Date(r.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
