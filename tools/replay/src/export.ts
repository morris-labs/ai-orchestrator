// `replay export`: turns a build folder and its repository branch into a
// replay fixture (see `fixture.ts`). The export only reads the build folder
// and the repository; it builds the base bundle in a temporary repository
// of its own.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  BASE_BRANCH,
  FIXTURE_FILE,
  FIXTURE_VERSION,
  REPO_PLACEHOLDER,
  type CallPatch,
  type ExpectedState,
  type Fixture,
  type FixtureCall,
  type GatePhase,
  type RecordedResolution,
  type RecordedReview,
  type ResolutionRequest,
} from "./fixture.js";
import { gatePhases } from "./gates.js";
import { commitOf, commitsBetween, diff, git, type Commit } from "./git.js";
import { attribute, type CallSpan, type ReviewSpan } from "./reconstruct.js";
import { SecretFound, Stripper, findSecrets, type SecretMatch } from "./strip.js";

/** What `exportFixture` needs. */
export interface ExportOptions {
  /** The build's folder, such as `REPO/.aio/builds/SLUG`. */
  buildDir: string;
  /** The repository that holds the build's branch. */
  repo: string;
  /** The fixture folder to write. It must not exist, or be empty. */
  outDir: string;
  /** The branch to read. Default: the branch that the build's state names. */
  branch?: string;
  /**
   * Matches that a person checked and found not to be secrets, such as an
   * HTML `autocomplete` value: a match whose redacted line contains one of
   * these strings doesn't stop the export. The fixture's notes list each
   * match it let through.
   */
  allowSecrets?: readonly string[];
  /**
   * Call keys that an engine renamed after the recording, as the fixture's
   * `aliases` field holds them: each key the engine uses now, mapped to the
   * recorded key that answers it.
   */
  aliases?: Readonly<Record<string, string>>;
}

/** What the export wrote, for the command's report. */
export interface ExportReport {
  outDir: string;
  calls: number;
  /** The calls whose changes the export couldn't isolate. */
  notIsolated: string[];
  patches: number;
  bytes: number;
  notes: string[];
}

/** A call's record in `calls/KEY.json`. */
interface CallRecord {
  vendor?: string;
  model?: string;
  sessionId?: string;
  output?: unknown;
}

/** The parts of `state.json` the export reads. */
interface BuildStateFile {
  slug: string;
  title: string;
  base: string;
  branch: string;
  repoPath: string;
  status: string;
  step: string;
  tasks: { id: string; status: string; attempts: number; base?: string }[];
  escalations: {
    id: string;
    kind: string;
    taskId: string | null;
    summary: string;
    status: string;
    createdAt?: string;
    resolution?: Record<string, unknown> & { action: string };
  }[];
}

/** The parts of `sessions.json` the export reads. */
interface SessionsFile {
  sessions?: {
    sessionId?: string;
    turns?: { key?: string; at?: string; head?: string }[];
  }[];
}

/** Planning calls come before the frozen plan, which a replay starts from. */
const PLANNING_CALL = /^plan-/;

/** The resolution fields that a replay sends again; the rest, such as `by`, the engine fills in. */
const RESOLUTION_FIELDS = [
  "action",
  "note",
  "order",
  "decision",
  "push",
  "changes",
  "own",
  "setup",
  "cause",
] as const;

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Every JSON file under `dir`, with its data. */
function jsonFiles(dir: string): { path: string; data: unknown }[] {
  if (!existsSync(dir)) return [];
  const out: { path: string; data: unknown }[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...jsonFiles(path));
    else if (name.endsWith(".json")) {
      const data = readJson<unknown>(path);
      if (data !== null) out.push({ path, data });
    }
  }
  return out;
}

/**
 * The branch head where each call started, from the step records that name
 * the call: `turn` where the record has it, since a message turn can commit
 * while the call waits for its seat, else `start`.
 */
function callStarts(buildDir: string): Map<string, string> {
  const starts = new Map<string, string>();
  for (const { path, data } of jsonFiles(buildDir)) {
    if (path.includes("/calls/") || !isRecord(data) || typeof data.callKey !== "string") continue;
    const start =
      typeof data.turn === "string"
        ? data.turn
        : typeof data.start === "string"
          ? data.start
          : null;
    if (start) starts.set(data.callKey, start);
  }
  return starts;
}

/** The latest frozen plan, which the build started from, or `plan.json` without one. */
function frozenPlan(buildDir: string, notes: string[]): unknown {
  const plans = join(buildDir, "plans");
  const versions = existsSync(plans)
    ? readdirSync(plans)
        .map((name) => /^v(\d+)\.json$/.exec(name))
        .filter((m): m is RegExpExecArray => m !== null)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
    : [];
  const current = readJson<unknown>(join(buildDir, "plan.json"));
  const latest = versions[0] ? readJson<unknown>(join(plans, versions[0][0])) : null;
  if (latest === null) {
    if (current === null) throw new Error(`The build folder ${buildDir} has no build plan.`);
    notes.push("The build folder has no frozen plan versions; the fixture uses plan.json.");
    return current;
  }
  if (JSON.stringify(latest) !== JSON.stringify(current)) {
    notes.push(
      `The build's plan.json differs from the frozen plan ${versions[0]![0]}: resolutions changed it. The fixture starts from the frozen plan, and the replayed resolutions change it again.`,
    );
  }
  return latest;
}

/** The calls of the build, with their spans, in the order they ended. */
function buildCalls(
  buildDir: string,
  state: BuildStateFile,
  sessions: SessionsFile,
  notes: string[],
): { spans: CallSpan[]; records: Map<string, CallRecord> } {
  const turns = new Map<string, { at?: string; head?: string }>();
  for (const session of sessions.sessions ?? []) {
    for (const turn of session.turns ?? []) if (turn.key) turns.set(turn.key, turn);
  }
  const starts = callStarts(buildDir);
  const callsDir = join(buildDir, "calls");
  const records = new Map<string, CallRecord>();
  const spans: CallSpan[] = [];
  const planning: string[] = [];
  for (const name of existsSync(callsDir) ? readdirSync(callsDir).sort() : []) {
    if (!name.endsWith(".json")) continue;
    const key = name.slice(0, -".json".length);
    if (PLANNING_CALL.test(key)) {
      planning.push(key);
      continue;
    }
    const path = join(callsDir, name);
    const record = readJson<CallRecord>(path);
    if (!record) continue;
    records.set(key, record);
    const turn = turns.get(key);
    const end = turn?.head ?? null;
    // A task's first attempt starts at the task's base. Its record can be
    // gone: an attempt that runs again after a dispute writes the same file.
    const task = /^(.+)-attempt-1$/.exec(key)?.[1];
    const start = starts.get(key) ?? state.tasks.find((t) => t.id === task)?.base ?? null;
    spans.push({
      key,
      // A call that no step record starts, such as a read-only check, didn't commit.
      start: start ?? end,
      end: end ?? start,
      at: turn?.at ?? new Date(statSync(path).mtimeMs).toISOString(),
    });
  }
  spans.sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!));
  if (planning.length > 0) {
    notes.push(
      `The fixture leaves out the ${planning.length} planning calls: a replay starts from the frozen plan.`,
    );
  }
  const failed = join(callsDir, "failed");
  if (existsSync(failed) && readdirSync(failed).length > 0) {
    notes.push(
      `The build has ${readdirSync(failed).length} failed call records in calls/failed/; the fixture holds only the calls that finished.`,
    );
  }
  return { spans, records };
}

/** The build's review runs: the one `review/run.json` names and the ones a rerun set aside. */
function reviewRuns(
  buildDir: string,
): { id: string; state: Record<string, unknown>; findings: unknown[] }[] {
  const reviewDir = join(buildDir, "review");
  if (!existsSync(reviewDir)) return [];
  const ids = readdirSync(reviewDir)
    .filter((name) => /^run(-.+)?\.json$/.test(name))
    .map((name) => readJson<{ runId?: string }>(join(reviewDir, name))?.runId)
    .filter((id): id is string => typeof id === "string");
  const runsDir = resolve(buildDir, "..", "..", "runs");
  const runs: { id: string; state: Record<string, unknown>; findings: unknown[] }[] = [];
  for (const id of [...new Set(ids)]) {
    const state = readJson<Record<string, unknown>>(join(runsDir, id, "state.json"));
    if (!state) continue;
    const findings = readJson<{ findings?: unknown[] }>(join(runsDir, id, "findings.json"));
    runs.push({ id, state, findings: findings?.findings ?? [] });
  }
  return runs.sort((a, b) => String(a.state.createdAt).localeCompare(String(b.state.createdAt)));
}

/** The resolution request of a resolved escalation. */
function resolutionRequest(resolution: Record<string, unknown>): ResolutionRequest {
  const out: Record<string, unknown> = {};
  for (const field of RESOLUTION_FIELDS) {
    const value = resolution[field];
    if (value === undefined) continue;
    if (field === "changes" && Array.isArray(value) && value.length === 0) continue;
    out[field] = value;
  }
  return out as unknown as ResolutionRequest;
}

/** The final state that a replay of the whole build must reach. */
function expectedState(buildDir: string, state: BuildStateFile): ExpectedState {
  const lock = readJson<{ tests?: { file: string; name: string }[] }>(
    join(buildDir, "test-lock.json"),
  );
  return {
    status: state.status,
    step: state.step,
    tasks: Object.fromEntries(
      state.tasks.map((t) => [t.id, { status: t.status, attempts: t.attempts }]),
    ),
    escalations: state.escalations.map((e) => e.kind),
    lockedTests: lock?.tests ? lockedTestNames(lock.tests) : [],
  };
}

/**
 * The steps the build ran, from the `build.changed` events of its event log,
 * or `null` when the log names none. Planning comes before the frozen plan,
 * so it isn't one of them.
 */
function stepsRun(buildDir: string): string[] | null {
  let text: string;
  try {
    text = readFileSync(join(buildDir, "events.jsonl"), "utf8");
  } catch {
    return null;
  }
  const steps: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"build.changed"')) continue;
    let event: { type?: string; build?: { step?: string } };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    const step = event.build?.step;
    if (event.type === "build.changed" && step && step !== "planning" && !steps.includes(step)) {
      steps.push(step);
    }
  }
  return steps.length > 0 ? steps : null;
}

/** Locked tests as `FILE > NAME`, sorted, as `ExpectedState.lockedTests` holds them. */
export function lockedTestNames(tests: readonly { file: string; name: string }[]): string[] {
  return [...new Set(tests.map((t) => `${t.file} > ${t.name}`))].sort();
}

/**
 * Writes the base tree as a bundle of one commit on `BASE_BRANCH`, with a
 * synthetic author and date, so the fixture carries none of the source
 * history. Reads the source repository without changing it.
 */
function writeBaseBundle(repo: string, base: string, branch: string, file: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "aio-replay-base-"));
  try {
    git(scratch, "init", "-q", "--bare");
    git(scratch, "fetch", "-q", "--no-tags", resolve(repo), `+refs/heads/${branch}:refs/source`);
    const tree = git(scratch, "rev-parse", `${base}^{tree}`).trim();
    const commit = execFileSync("git", ["commit-tree", tree, "-m", "chore: the build's base"], {
      cwd: scratch,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Example Owner",
        GIT_AUTHOR_EMAIL: "owner@example.com",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "Example Owner",
        GIT_COMMITTER_EMAIL: "owner@example.com",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    }).trim();
    git(scratch, "update-ref", `refs/heads/${BASE_BRANCH}`, commit);
    git(scratch, "bundle", "create", "-q", file, BASE_BRANCH);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The secrets in the files of the base tree, read from the source repository. */
function baseTreeSecrets(repo: string, base: string): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const files = git(repo, "ls-tree", "-r", "-z", "--format=%(objectsize) %(path)", base)
    .split("\0")
    .filter((entry) => entry !== "");
  for (const entry of files) {
    const at = entry.indexOf(" ");
    const size = Number(entry.slice(0, at));
    const path = entry.slice(at + 1);
    if (!(size > 0) || size > 2 * 1024 * 1024) continue;
    const bytes = execFileSync("git", ["cat-file", "blob", `${base}:${path}`], {
      cwd: repo,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (bytes.includes(0)) continue;
    matches.push(...findSecrets(`base tree ${path}`, bytes.toString("utf8")));
  }
  return matches;
}

/** Writes `value` as JSON, two-space indented. */
function writeJson(path: string, value: unknown): number {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(path, text);
  return Buffer.byteLength(text);
}

/** A file name for a call key's patch. */
function patchName(key: string, n: number): string {
  return `patches/${key.replace(/[^A-Za-z0-9._-]/g, "_")}.${n}.patch`;
}

/**
 * Exports a build folder and its branch as a replay fixture in
 * `options.outDir`. Throws `SecretFound`, and writes nothing, when the
 * fixture would hold a secret.
 */
export function exportFixture(options: ExportOptions): ExportReport {
  const buildDir = resolve(options.buildDir);
  const repo = resolve(options.repo);
  const outDir = resolve(options.outDir);
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(`The fixture folder ${outDir} isn't empty. Remove it or pick another.`);
  }
  const state = readJson<BuildStateFile>(join(buildDir, "state.json"));
  if (!state) throw new Error(`The build folder ${buildDir} has no state.json.`);
  const branch = options.branch ?? state.branch;
  const tip = commitOf(repo, `refs/heads/${branch}`);
  if (!tip) throw new Error(`The repository ${repo} has no branch ${branch}.`);
  if (!commitOf(repo, state.base)) {
    throw new Error(`The repository ${repo} doesn't have the build's base ${state.base}.`);
  }
  const notes: string[] = [];
  const sessions = readJson<SessionsFile>(join(buildDir, "sessions.json")) ?? {};
  const stripper = new Stripper({
    repoPath: state.repoPath,
    sessionIds: [
      ...(sessions.sessions ?? []).map((s) => s.sessionId ?? ""),
      ...[...jsonFiles(join(buildDir, "calls"))].map((f) =>
        isRecord(f.data) && typeof f.data.sessionId === "string" ? f.data.sessionId : "",
      ),
    ],
  });
  const plan = frozenPlan(buildDir, notes);
  const { spans, records } = buildCalls(buildDir, state, sessions, notes);
  const commits = commitsBetween(repo, state.base, tip);
  const runs = reviewRuns(buildDir);
  const reviewSpans: ReviewSpan[] = runs.map((r) => ({
    id: r.id,
    from: String(r.state.createdAt),
    to: typeof r.state.finishedAt === "string" ? r.state.finishedAt : null,
  }));
  const attribution = attribute(state.base, commits, spans, reviewSpans);

  // Write into a scratch folder next to the fixture folder, and move it into
  // place only after the secret scan passed.
  mkdirSync(dirname(outDir), { recursive: true });
  const stage = mkdtempSync(join(dirname(outDir), `.${basename(outDir)}-`));
  try {
    mkdirSync(join(stage, "patches"));
    let bytes = 0;
    let patchCount = 0;
    const secrets: SecretMatch[] = [];
    const writePatch = (name: string, commit: Commit): number => {
      const patch = diff(repo, commit.parent, commit.sha);
      writeFileSync(join(stage, name), patch);
      secrets.push(...findSecrets(name, patch.toString("utf8")));
      patchCount += 1;
      return patch.length;
    };
    const calls: FixtureCall[] = spans.map((span) => {
      const record = records.get(span.key)!;
      const changes = attribution.calls.get(span.key)!;
      const patches: CallPatch[] = changes.commits.map(({ commit, committed }, i) => {
        const file = patchName(span.key, i + 1);
        bytes += writePatch(file, commit);
        return { file, commit: committed ? stripper.text(commit.message) : null };
      });
      const call: FixtureCall = {
        key: span.key,
        vendor: record.vendor ?? "claude",
        ...(record.model ? { model: record.model } : {}),
        ...(span.at ? { at: span.at } : {}),
        output: stripper.value(parseOutput(record.output)),
        patches,
        isolated: changes.isolated,
        ...(changes.notes.length > 0 ? { note: changes.notes.join(" ") } : {}),
      };
      return call;
    });
    for (const commit of attribution.unattributed) {
      notes.push(
        `Commit ${commit.sha.slice(0, 7)} ("${commit.message.split("\n")[0]}") belongs to no call or review run, so a replay doesn't make it.`,
      );
    }
    for (const commit of attribution.engineOwn) {
      notes.push(
        `Commit ${commit.sha.slice(0, 7)} ("${commit.message.split("\n")[0]}") is the engine's own; a replay makes it again.`,
      );
    }
    const reviews: RecordedReview[] = runs.map((run) => ({
      state: stripper.value(run.state),
      findings: stripper.value(run.findings) as Record<string, unknown>[],
      patches: (attribution.reviews.get(run.id) ?? []).map((commit, i) => {
        const file = patchName(`review-${run.id}`, i + 1);
        bytes += writePatch(file, commit);
        return { file, commit: stripper.text(commit.message) };
      }),
    }));
    const gates: GatePhase[] = gatePhases(
      buildDir,
      spans.map((s) => ({ key: s.key, at: s.at })),
    ).map((phase) => ({
      after: phase.after,
      results: phase.results.map((r) => ({
        ...r,
        output: stripper.text(r.output),
        ...(r.failures ? { failures: r.failures.map((f) => stripper.text(f)) } : {}),
      })),
    }));
    const resolutions: RecordedResolution[] = state.escalations
      .filter((e) => e.status === "resolved" && e.resolution)
      .map((e) => ({
        id: e.id,
        kind: e.kind,
        taskId: e.taskId,
        summary: stripper.text(e.summary),
        ...(e.createdAt ? { createdAt: e.createdAt } : {}),
        resolution: stripper.value(resolutionRequest(e.resolution!)),
      }));
    for (const [now, recorded] of Object.entries(options.aliases ?? {})) {
      if (!calls.some((c) => c.key === recorded)) {
        throw new Error(`The alias ${now}=${recorded} names no call of the build.`);
      }
    }
    const notIsolated = calls.filter((c) => !c.isolated).map((c) => c.key);
    if (notIsolated.length > 0) {
      notes.push(
        `The export couldn't isolate the changes of ${notIsolated.length} calls: ${notIsolated.join(", ")}. Each call's note says where its changes are.`,
      );
    }
    notes.push(
      existsSync(join(buildDir, "calls", "patches"))
        ? "The export rebuilds each call's patch from the branch history and the step records' start commits; it doesn't read the build's per-call patch records."
        : "This build was recorded before the per-call patch recorder, so each call's patch is rebuilt from the branch history and the step records' start commits.",
    );
    const fixture: Fixture = {
      version: FIXTURE_VERSION,
      slug: state.slug,
      title: stripper.text(state.title),
      repoPath: REPO_PLACEHOLDER,
      base: { bundle: "base.bundle" },
      plan: "plan.json",
      calls: "calls.json",
      gates: "recorded",
      gateResults: "gates.json",
      resolutions: "resolutions.json",
      reviews: "reviews.json",
      steps: stepsRun(buildDir),
      ...(options.aliases && Object.keys(options.aliases).length > 0
        ? { aliases: { ...options.aliases } }
        : {}),
      expected: expectedState(buildDir, state),
      notes,
    };
    const parts: [string, unknown][] = [
      ["plan.json", stripper.value(plan)],
      ["calls.json", calls],
      ["gates.json", gates],
      ["resolutions.json", resolutions],
      ["reviews.json", reviews],
      [FIXTURE_FILE, fixture],
    ];
    for (const [name, value] of parts) {
      const at = join(stage, name);
      bytes += writeJson(at, value);
      secrets.push(...findSecrets(name, readFileSync(at, "utf8")));
    }
    secrets.push(...baseTreeSecrets(repo, state.base));
    const allowed = (m: SecretMatch) =>
      (options.allowSecrets ?? []).some((text) => text !== "" && m.redacted.includes(text));
    const refused = secrets.filter((m) => !allowed(m));
    if (refused.length > 0) throw new SecretFound(refused);
    const passed = secrets.filter(allowed);
    if (passed.length > 0) {
      notes.push(
        `The export let through ${passed.length} matches of the secret rules that --allow-secret names: ${passed.map((m) => `${m.source}:${m.line}`).join(", ")}.`,
      );
      writeJson(join(stage, FIXTURE_FILE), fixture);
    }
    writeBaseBundle(repo, state.base, branch, join(stage, "base.bundle"));
    bytes += statSync(join(stage, "base.bundle")).size;
    if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
    renameSync(stage, outDir);
    return { outDir, calls: calls.length, notIsolated, patches: patchCount, bytes, notes };
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

/** A call's output: a recorded string that holds JSON is parsed, as the engine parsed it. */
function parseOutput(output: unknown): unknown {
  if (typeof output !== "string") return output ?? null;
  try {
    return JSON.parse(output) as unknown;
  } catch {
    return output;
  }
}
