// Verify stage (design.md, pre-push step 5): a disprover from another vendor
// tries to disprove each finding, with a reproduction script where it can,
// and the engine checks whether the flaw exists at the pinned base.
import { lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  isBehaviorImpact,
  type EvidenceKind,
  type Finding,
  type PolicyFile,
  type Profile,
  type RoleAssignment,
  type RunIntent,
  type SeverityChangeRequest,
  type Vendor,
} from "@aio/contracts";
import { VENDOR_ROLES } from "@aio/contracts";
import type { AdapterRequest, CommandRunner, ContinueRequest, VerifyOutput } from "../core.js";
import { policyPromptSection } from "../policy/rules.js";
import {
  disproverPrompt,
  disproverShellCommands,
  scriptFollowUpPrompt,
  type RangeInfo,
  type ScriptEnvironmentPrompt,
} from "../prompts/templates.js";
import type { Git } from "../range/git.js";
import { ScriptEnvironmentError } from "./environment.js";
import { engineTempDir } from "../process/temp-parent.js";

/** The order the engine tries vendors in when it needs another one for a role. */
export const FALLBACK_ORDER: readonly Vendor[] = ["codex", "copilot", "claude"];

/**
 * The vendor that disproves a finding the `reporter` raised. With
 * `crossVendor`, it is never the reporter: the round's disprover when that
 * differs, or the next available vendor in the fallback order. In the
 * `offload` profile, Claude disproves only when no other vendor is available.
 */
export function chooseDisprover(
  reporter: Vendor | null,
  roles: RoleAssignment,
  options: { crossVendor: boolean; available: readonly Vendor[]; profile: Profile },
): Vendor {
  if (!options.crossVendor)
    return reporter && options.available.includes(reporter) ? reporter : roles.disprover;
  if (roles.disprover !== reporter && options.available.includes(roles.disprover))
    return roles.disprover;
  const others = FALLBACK_ORDER.filter(
    (v) => v !== reporter && options.available.includes(v) && VENDOR_ROLES[v].includes("disprover"),
  );
  const preferred = options.profile === "offload" ? others.filter((v) => v !== "claude") : others;
  return preferred[0] ?? others[0] ?? roles.disprover;
}

/** Where a run's base checkout lives: a temporary directory named after the run. */
export function baseWorktreePath(runId: string): string {
  return join(engineTempDir(), `aio-base-${runId}`);
}

/**
 * Removes a base checkout that an earlier engine left behind, and its entry
 * in `git worktree list`. Never rejects.
 */
export async function removeBaseWorktree(git: Git, path: string): Promise<void> {
  try {
    await git.removeWorktree(path);
  } catch {
    // Nothing registered there.
  }
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * A detached checkout of the pinned base. The directory is named after the
 * run, so an engine that restarts finds and removes what a crash left.
 */
export class BaseWorktree {
  private path: Promise<string> | null = null;
  private disposed = false;

  constructor(
    private readonly git: Git,
    private readonly baseSha: string,
    private readonly dir: string = join(engineTempDir(), `aio-base-${process.pid}-${Date.now()}`),
  ) {}

  /** Creates the checkout on first use and returns its path. */
  ensure(): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("The base checkout was already removed."));
    // Parallel disprovers share one checkout, so the promise is the cache.
    this.path ??= (async () => {
      await removeBaseWorktree(this.git, this.dir);
      await mkdir(dirname(this.dir), { recursive: true });
      try {
        await this.git.addDetachedWorktree(this.dir, this.baseSha);
      } catch (error) {
        await removeBaseWorktree(this.git, this.dir);
        throw error;
      }
      return this.dir;
    })();
    // A failed checkout isn't cached, so the next call tries again.
    this.path.catch(() => {
      this.path = null;
    });
    return this.path;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (!this.path) return;
    const pending = this.path;
    this.path = null;
    const path = await pending.catch(() => null);
    if (!path) return;
    await removeBaseWorktree(this.git, path);
  }
}

export interface ScriptRun {
  exitCode: number;
  timedOut: boolean;
  output: string;
  /** True when the script never ran: missing, not executable, or no interpreter. */
  notStarted?: boolean;
  /** The signal that killed the script, if any. */
  signal?: string | null;
  /**
   * Why the rerun checkout couldn't be made ready to run the project's code,
   * such as a setup command that failed. The script never ran.
   */
  environmentError?: string;
}

/** The exit code a reproduction script uses when the flaw reproduces. */
export const REPRODUCED_EXIT_CODE = 1;

/**
 * Text that an interpreter prints when the script itself failed rather than
 * reporting the flaw: a missing file, a syntax error, an uncaught exception.
 */
const SCRIPT_FAILURE_PATTERN =
  /Traceback \(most recent call last\)|SyntaxError|can't open file|No such file or directory|command not found|cannot find module|ModuleNotFoundError|ImportError|Permission denied|Uncaught |ReferenceError|TypeError: .* is not a function|bad interpreter/i;

/**
 * The last line of a Python traceback for a failed `assert`: the script ran
 * and its own check found the flaw, so the traceback isn't a crash.
 */
const PYTHON_ASSERTION = /(?:^|\n)AssertionError(?::[^\n]*)?$/;

/**
 * What one run of a reproduction script shows: the flaw `reproduced`, the
 * run was `clean`, or the script `failed` to run at all (missing, not
 * executable, timed out, killed by a signal, crashed, or exited with a code
 * other than 0 or 1). A failed run proves nothing either way. A Python
 * script that exits 1 on a failed `assert` reproduced the flaw.
 */
export function classifyRun(run: ScriptRun): "reproduced" | "clean" | "failed" {
  if (run.notStarted || run.timedOut || run.signal) return "failed";
  if (run.exitCode === 126 || run.exitCode === 127) return "failed";
  if (run.exitCode === 0) return "clean";
  if (run.exitCode !== REPRODUCED_EXIT_CODE) return "failed";
  if (PYTHON_ASSERTION.test(run.output.trimEnd())) return "reproduced";
  return SCRIPT_FAILURE_PATTERN.test(run.output) ? "failed" : "reproduced";
}

/**
 * Output that says the script couldn't load an installed dependency: the
 * rerun checkout lacked it, which says nothing about the finding.
 */
const MISSING_DEPENDENCY =
  /Cannot find (?:module|package) ['"][^.'"/][^'"]*['"]|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|No module named|cannot load such file/i;

/**
 * What a rerun of a script shows, for the verdict and the coverage
 * statement: `reproduced` and `clean` as in `classifyRun()`; `failed` when the
 * script ran and crashed or misbehaved; `not_run` when it never ran or the
 * environment kept it from running the code: the checkout couldn't be set
 * up, the script is missing, or it couldn't load an installed dependency.
 * Neither `failed` nor `not_run` is evidence about the finding, and
 * `not_run` isn't evidence about the script either.
 */
export function rerunOutcome(run: ScriptRun): "reproduced" | "clean" | "failed" | "not_run" {
  if (run.environmentError || run.notStarted) return "not_run";
  if (run.exitCode !== 0 && MISSING_DEPENDENCY.test(run.output)) return "not_run";
  return classifyRun(run);
}

function failedRun(message: string): ScriptRun {
  return { exitCode: 127, timedOut: false, output: message, notStarted: true };
}

/**
 * Where disprovers' scratch folders live when the engine's user doesn't own
 * them: with review isolation on, on the review volume, owned by the review
 * user (`ReviewUserWork.scratchArea()` in `review-user.ts`). The engine
 * never writes there itself, and keeps a copy of each folder in the run
 * record.
 */
export interface ScratchArea {
  /** Creates scratch folder `name`, such as a finding's ID, and returns its path. */
  prepare(name: string): Promise<string>;
  /** Writes a script's text at `path` in a scratch folder, never over anything there. */
  writeScript(path: string, content: string): Promise<void>;
  /** Copies scratch folder `name` into the run record once its scripts ran. */
  keep(name: string): Promise<void>;
}

/**
 * Runs a reproduction script against `repoDir`, which must be a checkout the
 * engine owns, or with review isolation, a review-user clone: the script is
 * repository code with no guard around it. `runner` runs it, as the review
 * user with review isolation. Refuses a path outside the scratch directory,
 * symbolic links included. Writes `script.content` to the path when the
 * agent couldn't write the file itself, through `writeScript` when given.
 * A script that doesn't exist comes back as a run that never started.
 * `signal` kills the script's process group, as a cancel does.
 */
export async function runReproScript(
  runner: CommandRunner,
  scratchDir: string,
  script: NonNullable<VerifyOutput["script"]>,
  repoDir: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
  writeScript?: ScratchArea["writeScript"],
): Promise<ScriptRun> {
  const full = resolve(scratchDir, script.path);
  if (!inside(scratchDir, full)) {
    throw new Error(`The reproduction script ${script.path} is outside the scratch directory.`);
  }
  if (script.content && !(await present(full))) {
    if (writeScript) await writeScript(full, script.content);
    else await writeInside(scratchDir, full, script.content);
  }
  if (!(await exists(full))) {
    return failedRun(
      `The reproduction script ${script.path} doesn't exist in the scratch directory.`,
    );
  }
  const real = await realpath(full);
  if (!inside(await realpath(scratchDir), real)) {
    throw new Error(`The reproduction script ${script.path} links outside the scratch directory.`);
  }
  const [program, args] = script.interpreter
    ? [script.interpreter, [real, repoDir]]
    : [real, [repoDir]];
  const result = await runner.run(program, args, {
    cwd: repoDir,
    timeoutMs,
    envProfile: "untrusted",
    ...(signal ? { signal } : {}),
  });
  const output = `${result.stdout}${result.stderr}`.trim().split("\n").slice(-20).join("\n");
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    output,
    notStarted: result.notStarted ?? false,
    signal: result.signal ?? null,
  };
}

/** Throws when the run was cancelled, so a killed script never becomes a verdict. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("The run was cancelled during a reproduction script.");
}

function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** True when anything, a dangling symbolic link included, is at `path`. */
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes `content` to `full`, a path inside `scratchDir`, without following
 * a symbolic link: each directory on the way must be a real directory, and
 * the `wx` flag refuses a file or link already at `full`. A link planted in
 * the scratch directory can't send the write outside it.
 */
async function writeInside(scratchDir: string, full: string, content: string): Promise<void> {
  const parts = relative(scratchDir, dirname(full)).split(sep).filter(Boolean);
  let dir = scratchDir;
  for (const part of parts) {
    dir = join(dir, part);
    let info;
    try {
      info = await lstat(dir);
    } catch {
      await mkdir(dir, { mode: 0o700 });
      continue;
    }
    if (!info.isDirectory()) {
      throw new Error(
        `The reproduction script's directory ${relative(scratchDir, dir)} is not a directory in the scratch directory.`,
      );
    }
  }
  try {
    await writeFile(full, content, { mode: 0o700, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Words with which a disprover rules the behavior intended rather than
 * impossible: it calls the behavior deliberate, intended, expected, or
 * designed, or says tests assert it. Read only when the answer gives no
 * `disproofBasis`. Each phrase names the behavior or the design, so a
 * disproof that only says the failure can't happen, or that the code
 * deliberately does something, doesn't match.
 */
const BY_DESIGN =
  /\b(?:by design|as designed|on purpose|(?:is|are|was|looks|seems) (?:intended|intentional|deliberate)|works? as intended|working as intended|(?:intended|deliberate|expected|tested|asserted|specified|documented) behaviou?r|behaviou?r (?:is|was) (?:expected|by design)|intended design|intentional(?:ly)? (?:behaviou?r|design|choice)|deliberate (?:design|choice|decision)|documented contract|tested,? (?:and )?(?:deliberate|intended|intentional|expected)|tests? asserts? (?:this|that|the) behaviou?r|as (?:specified|documented))\b/i;

/** True when a disproof rules the behavior intended, by its basis or its words. */
export function claimsByDesign(
  output: Pick<VerifyOutput, "verdict" | "disproofBasis" | "evidence">,
): boolean {
  if (output.verdict !== "disproved") return false;
  if (output.disproofBasis) return output.disproofBasis === "by_design";
  return BY_DESIGN.test(output.evidence);
}

/**
 * Words with which a disproof concedes that the failure can happen: it calls
 * the failure rare, unlikely, unrealistic, or an edge case, says it happens
 * only when or only if something holds, blames a caller's mistake, or plays
 * down the failure's effect. Each phrase names the failure's occurrence or
 * its effect, so a disproof that only says a function is called under a
 * condition doesn't match.
 */
const CONCEDES_FAILURE =
  /\b(?:rare(?:ly)?|seldom|uncommon|unlikely|improbable|(?:edge|corner) cases?|(?:not (?:a |an )?|un)realistic|in practice|in theory|theoretically|(?:happens|occurs|fails|breaks|triggers|matters|overflows|applies) only (?:when|if)|only (?:happens|occurs|fails|breaks|triggers|matters|overflows) (?:when|if)|caller (?:error|bug|mistake|misuse)|negligible (?:impact|effect|cost|harm)|(?:effect|impact|result|cost|harm) is (?:harmless|negligible|minor|cosmetic|small|trivial)|(?:can|could|may|might) (?:still )?(?:happen|occur))\b/i;

/**
 * True when a disproof that the failure can't happen concedes, in its own
 * evidence, that it can. Read only for a disproof that doesn't rule the
 * behavior intended (`claimsByDesign()`), which has its own check.
 */
export function concedesFailure(
  output: Pick<VerifyOutput, "verdict" | "disproofBasis" | "evidence">,
): boolean {
  if (output.verdict !== "disproved") return false;
  if (output.disproofBasis !== undefined && output.disproofBasis !== "cannot_happen") return false;
  if (claimsByDesign(output)) return false;
  return CONCEDES_FAILURE.test(output.evidence);
}

/** Lowercase text with single spaces, so a quote matches across line breaks. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** The shortest quote that can show intent. */
const MIN_QUOTE = 12;

/** Where `checkDesignCitation()` looks for a quote. */
export interface CitationSources {
  intent?: RunIntent | undefined;
  /** The checkout at the tip. */
  tipDir: string;
  /** The checkout of the base, or `null` when the run has no base. */
  baseDir: string | null;
}

/** An architecture decision record by its path. */
const ADR_PATH = /(?:^|\/)(?:adrs?|decisions?|architecture[-_]decisions?)\/|(?:^|\/)adr[-_]?\d/i;

async function fileText(dir: string, location: string): Promise<string | null> {
  const path = location.replace(/:\d+(?:-\d+)?$/, "");
  const full = resolve(dir, path);
  if (!inside(dir, full)) return null;
  try {
    const real = await realpath(full);
    if (!inside(await realpath(dir), real)) return null;
    return await readFile(real, "utf8");
  } catch {
    return null;
  }
}

/**
 * Why a disproof that rules the behavior intended doesn't count, or `null`
 * when it does or isn't such a disproof. The disprover must quote the
 * statement of intent, an architecture decision record, or code or docs that
 * existed at the base. Tests and comments that the change wrote are part of
 * the code under review, so they never show intent.
 */
export async function checkDesignCitation(
  output: VerifyOutput,
  sources: CitationSources,
): Promise<string | null> {
  if (!claimsByDesign(output)) return null;
  const cite = output.designCitation;
  if (!cite) return "The disproof rules the behavior intended but cites no source of intent.";
  const quote = normalize(cite.quote);
  if (quote.length < MIN_QUOTE) return "The disproof's citation quotes too little to check.";
  switch (cite.source) {
    case "intent": {
      const text = sources.intent?.text;
      if (!text)
        return "The disproof cites the statement of intent, but the run has no statement of intent.";
      return normalize(text).includes(quote)
        ? null
        : "The quote the disproof cites isn't in the statement of intent.";
    }
    case "adr": {
      if (!ADR_PATH.test(cite.location)) {
        return `The disproof cites ${cite.location} as an ADR, but it isn't an architecture decision record.`;
      }
      const at = sources.baseDir ? [sources.baseDir, sources.tipDir] : [sources.tipDir];
      for (const dir of at) {
        const text = await fileText(dir, cite.location);
        if (text !== null && normalize(text).includes(quote)) return null;
      }
      return `The quote the disproof cites isn't in the ADR ${cite.location}.`;
    }
    case "base_code": {
      if (!sources.baseDir) {
        return "The disproof cites code at the base, but this run has no base.";
      }
      const text = await fileText(sources.baseDir, cite.location);
      if (text === null)
        return `The file ${cite.location} that the disproof cites isn't at the base.`;
      return normalize(text).includes(quote)
        ? null
        : `The quote the disproof cites isn't in ${cite.location} at the base, so the change wrote it.`;
    }
  }
}

/** What `decideVerdict()` needs to know beyond the answer and the reruns. */
export interface DecideOptions {
  /** The finding's impact is a runtime behavior (`isBehaviorImpact()`). */
  behavior?: boolean;
  /**
   * The result of `checkDesignCitation()`. Absent: the engine couldn't check
   * a citation, so a disproof that rules the behavior intended goes to a
   * person.
   */
  design?: { problem: string | null };
}

export interface VerdictDecision {
  /**
   * `unverified`: the disprover couldn't check the finding. The engine
   * leaves the finding pending, so it is verified again in the next round.
   * `intent_question`: the finding waits for a person with `question`.
   */
  verdict: "confirmed" | "disproved" | "unverified" | "intent_question";
  /** With `intent_question`: what a person must decide. */
  question?: string;
  /** The disprover's severity field changes, on a confirmed finding or an intent question. */
  severityChanges?: SeverityChangeRequest[];
  verification: "script" | "code-reading";
  /** What the verdict rests on. */
  evidenceKind: EvidenceKind;
  /** `null` when the run has no base, so whether the flaw is new is unknown. */
  introduced: boolean | null;
  evidence: string;
  /**
   * The label the disprover gives a confirmed finding without severity
   * fields, when it differs from the reporter's. Absent otherwise.
   */
  severity?: Finding["severity"];
}

function describeRun(where: string, run: ScriptRun): string {
  if (run.environmentError) {
    return `Engine rerun at ${where}: not run. ${run.environmentError}`;
  }
  const how = run.notStarted
    ? "didn't start"
    : run.timedOut
      ? "timed out"
      : run.signal
        ? `was killed by ${run.signal}`
        : `exit ${run.exitCode}`;
  return `Engine rerun at ${where}: ${how}.${run.output ? ` ${run.output}` : ""}`;
}

/**
 * Text in a failed tool call's error that says the tool couldn't run at
 * all, as opposed to a command that ran and failed: a sandbox that can't
 * start, a refused permission, or a missing program. Only tool errors are
 * matched against it; evidence names error codes such as `EACCES` when it
 * describes the reviewed code.
 */
const TOOL_FAILURE =
  /\bbwrap\b|bubblewrap|landlock|seccomp|sandbox(?:ing)? (?:error|failure|failed|denied|refused|unavailable|execution failed)|(?:sandbox|namespace)[^.\n]{0,40}(?:fail|denied|refused|not permitted|no permission)|no permissions? to create (?:a )?new namespace|operation not permitted|permission denied|read-only file system|\bEACCES\b|\bEPERM\b|command not found|could not (?:run|execute|start)|couldn't (?:run|execute|start)|unable to (?:run|execute|start)|failed to (?:run|execute|start|spawn)|tool (?:call )?(?:failed|error)/i;

/**
 * Evidence that admits the disprover didn't check the finding: it says so,
 * or says its sandbox or its own tools failed. "Could not reproduce" isn't
 * here: a disprover that tried and saw no failure says exactly that.
 */
const UNCHECKED =
  /\bunverified\b|not (?:been )?verified|could(?:n't| not) (?:verify|confirm|check|test)|unable to (?:verify|confirm|check|test)|not demonstrated|cannot (?:verify|confirm|check)|\bbwrap\b|bubblewrap|sandbox(?:ing)? (?:error|failure|failed|denied|refused|unavailable|execution failed)|(?:sandbox|namespace)[^.\n]{0,40}(?:fail|denied|refused|not permitted|no permission)|no permissions? to create (?:a )?new namespace|tool (?:call )?(?:failed|error)|\b(?:I|we) (?:could(?:n't| not)|was unable to|were unable to|failed to) (?:run|execute|start|spawn)\b/i;

/** The shortest evidence that can carry a positive reason to disprove. */
const MIN_DISPROOF_EVIDENCE = 20;

/**
 * Why a `disproved` answer doesn't count, or `null` when it does. A
 * disprover must show that the failure case can't happen; one whose tools
 * failed, or whose evidence admits it didn't check, hasn't.
 */
export function disproofProblem(
  output: VerifyOutput,
  toolErrors: readonly string[],
): string | null {
  const evidence = output.evidence.trim();
  if (evidence.length < MIN_DISPROOF_EVIDENCE) return "The disproof gives no evidence.";
  if (UNCHECKED.test(evidence)) {
    return "The disprover's evidence says it couldn't check the finding.";
  }
  const failed = toolErrors.find((e) => TOOL_FAILURE.test(e));
  if (failed) return `The disprover's tools failed: ${failed.replace(/\s+/g, " ").slice(0, 200)}`;
  return null;
}

/** The note for a rerun that isn't evidence: it never ran the script, or couldn't load the code. */
const NOT_RUN_NOTE =
  "The rerun didn't run the script in a working checkout, so it is not evidence for or against the finding; the verdict rests on the disprover's code reading.";

/** The question for a person when a disproof calls the behavior intended without grounds. */
function designQuestion(evidence: string): string {
  const said = evidence.replace(/\s+/g, " ").trim().slice(0, 400);
  return `Is this behavior intended? A disprover ruled it intended without a citation from the statement of intent, an ADR, or code at the base: "${said}"`;
}

/**
 * Combines the disprover's answer with the engine's own script runs. A
 * disprover that couldn't check the finding never disproves it: an
 * `unverified` answer, or a `disproved` one that `disproofProblem()`
 * rejects, makes the finding `unverified`. A disproof that rules the
 * behavior intended needs a citation that `checkDesignCitation()` accepts;
 * without one the finding becomes an `intent_question` for a person. A
 * disproof that the failure can't happen, whose evidence concedes that it
 * can (`concedesFailure()`), and a `not_worth_fixing` disproof leave the
 * finding `unverified`. Only a triage call may give `not_worth_fixing`, and
 * there it confirms the finding as a nit instead of declining it.
 *
 * Only a script that reproduces the flaw at the tip counts as script
 * verification, and only then does the base run count: the label marks the
 * flaw as already in the base when the script reproduces it at the base as
 * well. A script that fails at the tip leaves the verdict to the disprover's
 * reading; one that fails at the base leaves the finding introduced. A failed
 * run never makes a finding count as already in the base, and a run that
 * the environment kept from running (`rerunOutcome()` `not_run`) is never
 * evidence either way.
 *
 * A script that runs the changed code (`script.runsCode`) is an executed
 * check, and its result decides against the disprover's word: an executed
 * check that reproduces the flaw behind a disproof, or that runs clean behind
 * the confirmation of a behavior finding (`options.behavior`), leaves the
 * finding `unverified`. `evidenceKind` records what the verdict rests on.
 */
export function decideVerdict(
  output: VerifyOutput,
  tip: ScriptRun | null,
  base: ScriptRun | null,
  toolErrors: readonly string[] = [],
  /** A whole-project run has no base, so `introduced` is unknown (`null`). */
  noBase = false,
  options: DecideOptions = {},
): VerdictDecision {
  const parts = [output.evidence.trim()];
  const newFlaw = noBase ? null : true;
  const changes = output.severityChanges?.length ? { severityChanges: output.severityChanges } : {};
  const runsCode = output.script?.runsCode === true;
  const reading = { verification: "code-reading" as const, evidenceKind: "reading" as const };
  const unverified = (note: string): VerdictDecision => {
    parts.push(note);
    return {
      verdict: "unverified",
      verification: output.verification,
      evidenceKind: "reading",
      introduced: newFlaw,
      evidence: parts.join("\n").trim(),
    };
  };
  if (output.verdict === "intent_question") {
    const question = output.question?.trim() ?? "";
    if (question === "") {
      return unverified(
        "The disprover asked about intent but gave no question, so the engine leaves the finding pending.",
      );
    }
    return {
      verdict: "intent_question",
      question,
      verification: output.verification,
      evidenceKind: "reading",
      introduced: newFlaw,
      evidence: parts.join("\n"),
      ...changes,
    };
  }
  if (output.verdict === "unverified") {
    return {
      verdict: "unverified",
      verification: output.verification,
      evidenceKind: "reading",
      introduced: newFlaw,
      evidence: parts.join("\n"),
    };
  }
  if (output.verdict === "disproved") {
    const problem = disproofProblem(output, toolErrors);
    if (problem) {
      return unverified(
        `${problem} The engine doesn't accept the disproof and leaves the finding pending.`,
      );
    }
    const byDesign = claimsByDesign(output);
    if (byDesign) {
      const designProblem =
        options.design?.problem ??
        (options.design ? null : "The engine couldn't check a citation for this disproof.");
      if (designProblem) {
        parts.push(
          `${designProblem} A disproof that rules the behavior intended needs the statement of intent, an ADR, or code at the base, so the engine asks a person.`,
        );
        return {
          verdict: "intent_question",
          question: designQuestion(output.evidence),
          verification: output.verification,
          evidenceKind: "reading",
          introduced: newFlaw,
          evidence: parts.join("\n"),
        };
      }
    }
    if (output.disproofBasis === "not_worth_fixing") {
      return unverified(
        "A disprover must show that the failure can't happen, and a failure that isn't worth fixing still happens, so the engine leaves the finding pending.",
      );
    }
    if (concedesFailure(output)) {
      return unverified(
        "The disproof says the failure can't happen, but its evidence says the failure can happen, only rarely or with little effect. The engine doesn't accept it and leaves the finding pending.",
      );
    }
    let evidenceKind: EvidenceKind = "reading";
    if (tip && runsCode) {
      parts.push(describeRun("tip", tip));
      const atTip = rerunOutcome(tip);
      if (atTip === "reproduced" && byDesign) {
        // A disproof that rules the behavior intended concedes that it
        // happens, and its citation, which the engine checked, decides.
        parts.push(
          "The executed check shows the behavior, which the disproof's checked citation rules intended, so the disproof stands on that citation.",
        );
      } else if (atTip === "reproduced") {
        return unverified(
          "The disprover's executed check reproduced the flaw at the tip, which contradicts the disproof, so the engine leaves the finding pending.",
        );
      } else if (atTip === "clean") evidenceKind = "executed";
      else
        parts.push(
          atTip === "not_run"
            ? NOT_RUN_NOTE
            : "The executed check failed to run, so the disproof rests on code reading.",
        );
    }
    return {
      verdict: "disproved",
      verification: evidenceKind === "executed" ? "script" : output.verification,
      evidenceKind,
      introduced: newFlaw,
      evidence: parts.join("\n"),
    };
  }
  let verification: "script" | "code-reading" = output.verification;
  let evidenceKind: EvidenceKind = "reading";
  let presentAtBase = !noBase && output.presentAtBase;
  if (tip) {
    parts.push(describeRun("tip", tip));
    const atTip = rerunOutcome(tip);
    if (atTip === "reproduced") {
      verification = "script";
      evidenceKind = runsCode ? "executed" : "static-script";
      const atBase = base ? rerunOutcome(base) : "failed";
      if (base) parts.push(describeRun("base", base));
      if (noBase) {
        presentAtBase = false;
      } else if (atBase === "failed" || atBase === "not_run") {
        presentAtBase = false;
        parts.push(
          "The script didn't run at the base, so the engine treats the flaw as introduced.",
        );
      } else {
        presentAtBase = atBase === "reproduced";
      }
    } else if (atTip === "clean" && runsCode && options.behavior) {
      return unverified(
        "The disprover's executed check ran the code and didn't reproduce the flaw, so the engine doesn't confirm this behavior finding and leaves it pending.",
      );
    } else {
      ({ verification, evidenceKind } = reading);
      parts.push(
        atTip === "clean"
          ? "The script didn't reproduce the flaw when the engine reran it, so the verdict rests on code reading."
          : atTip === "not_run"
            ? NOT_RUN_NOTE
            : "The script failed to run, so the verdict rests on the disprover's code reading.",
      );
    }
  } else if (verification === "script") {
    // A script the engine didn't rerun is the disprover's word, not evidence.
    ({ verification, evidenceKind } = reading);
  }
  return {
    verdict: "confirmed",
    verification,
    evidenceKind,
    introduced: presentAtBase ? false : newFlaw,
    evidence: parts.join("\n"),
    ...(output.severity ? { severity: output.severity } : {}),
    ...changes,
  };
}

export interface VerifyDeps {
  /** Uses the compact prompt of the `standard` depth. */
  standard?: boolean;
  /** Findings at the same or nearby lines, which the prompt lists for consistent verdicts. */
  related?: readonly Finding[];
  /** What the change is meant to do (`RunRequest.intent`). */
  intent?: RunIntent | undefined;
  /** The other reports in the finding's cluster, which the disprover answers one by one. */
  members?: readonly Finding[];
  /** How the rerun checkout gets the project's dependencies, for the prompt. */
  environment?: ScriptEnvironmentPrompt;
  runner: CommandRunner;
  range: RangeInfo;
  policy: PolicyFile;
  /** The base checkout, or `null` when the run has no base to compare. */
  baseWorktree: Pick<BaseWorktree, "ensure"> | null;
  /** The engine's own scratch folder of a finding, used without `scratch`. */
  scratchDirFor: (findingId: string) => string;
  /** The review user's scratch folders. Absent: `scratchDirFor`, which the engine owns. */
  scratch?: ScratchArea;
  timeoutMs: number;
  /**
   * Runs `fn` in a throwaway checkout that the engine owns, of the tip the
   * disprover read or of the base, and removes the checkout afterwards. A
   * reproduction script runs only there, never in the checkout under review
   * or in the checkouts parallel disprovers read.
   */
  inScriptCheckout: <T>(side: "tip" | "base", fn: (dir: string) => Promise<T>) => Promise<T>;
  /** The run's cancel signal; it stops a reproduction script. */
  signal?: AbortSignal;
  /**
   * Makes the disprover call under a lease. Throws when the call failed
   * after its retry (`AgentFailed`) or the server refused the role a lease
   * (`RoleDenied`), which fails the verify stage and the run, as any failed
   * agent call does. `null` means no disprover answered and the finding
   * stays pending.
   */
  callDisprover: (
    vendor: Vendor,
    finding: Finding,
    request: AdapterRequest,
  ) => Promise<DisproverAnswer | null>;
  /**
   * Resumes the disprover's session with one follow-up prompt, under the
   * same tools as the first call (`needsScriptFollowUp`). Absent means the
   * engine sends no follow-up. `null` means no answer came.
   */
  continueDisprover?: (
    vendor: Vendor,
    finding: Finding,
    request: ContinueRequest,
  ) => Promise<DisproverAnswer | null>;
}

/** A disprover's answer for one finding, with what the call reported. */
export interface DisproverAnswer {
  vendor: Vendor;
  model: string;
  output: VerifyOutput;
  /** Tool calls that failed during the call, from the vendor's event stream. */
  toolErrors?: string[];
  /** The vendor session, which a follow-up resumes; absent or `null` when there is none. */
  sessionId?: string | null;
}

/**
 * Whether a disprover's answer earns the one follow-up that asks for a
 * script: the finding claims a runtime behavior, the tip checkout has the
 * project's dependencies, and the answer is a verdict a rerun can check, yet
 * names no script. A disproof by design rests on intent, not on a run, and
 * `unverified` or an intent question has nothing for a script to decide.
 */
export function needsScriptFollowUp(
  finding: Pick<Finding, "severityFields">,
  output: VerifyOutput,
  environment: ScriptEnvironmentPrompt | undefined,
): boolean {
  if (output.script !== null) return false;
  if (!isBehaviorImpact(finding.severityFields)) return false;
  if (!environment || environment.kind === "none") return false;
  if (output.verdict === "confirmed") return true;
  return output.verdict === "disproved" && output.disproofBasis !== "by_design";
}

export interface VerifyResult {
  findingId: string;
  vendor: Vendor;
  model: string;
  decision: VerdictDecision;
  tipRun: ScriptRun | null;
  baseRun: ScriptRun | null;
}

/** Verifies one finding. Returns `null` when no disprover answered. */
export async function verifyFinding(
  finding: Finding,
  vendor: Vendor,
  deps: VerifyDeps,
): Promise<VerifyResult | null> {
  let scratchDir: string;
  if (deps.scratch) scratchDir = await deps.scratch.prepare(finding.id);
  else {
    scratchDir = deps.scratchDirFor(finding.id);
    await mkdir(scratchDir, { recursive: true });
  }
  const baseDir = deps.baseWorktree ? await deps.baseWorktree.ensure() : null;
  const prompt = disproverPrompt({
    ...(deps.standard ? { standard: true } : {}),
    range: deps.range,
    finding,
    scratchDir,
    baseWorktree: baseDir,
    policySection: policyPromptSection(deps.policy, finding.file ? [finding.file] : undefined),
    ...(deps.related ? { related: deps.related } : {}),
    intent: deps.intent,
    ...(deps.members ? { members: deps.members } : {}),
    ...(deps.environment ? { environment: deps.environment } : {}),
  });
  const request: AdapterRequest = {
    prompt,
    repoPath: deps.range.repoPath,
    ...(baseDir ? { extraDirs: [baseDir] } : {}),
    scratchDir,
    shellCommands: disproverShellCommands(scratchDir, deps.environment),
    ...(deps.environment?.readDirs?.length ? { readDirs: [...deps.environment.readDirs] } : {}),
    toolPolicy: "read-only",
    timeoutMs: deps.timeoutMs,
  };
  const first = await deps.callDisprover(vendor, finding, request);
  if (!first) return null;
  let answer = first;
  // One follow-up at most: a disprover that still returns no script keeps
  // its first answer, and the verdict rests on its reading.
  if (
    first.sessionId &&
    deps.continueDisprover &&
    needsScriptFollowUp(finding, first.output, deps.environment)
  ) {
    const next = await deps.continueDisprover(first.vendor, finding, {
      ...request,
      prompt: scriptFollowUpPrompt(scratchDir),
      sessionId: first.sessionId,
    });
    if (next?.output.script) {
      const toolErrors = [...(first.toolErrors ?? []), ...(next.toolErrors ?? [])];
      answer = { ...next, ...(toolErrors.length > 0 ? { toolErrors } : {}) };
    }
  }
  const result = await judgeAnswer(finding, answer, scratchDir, deps);
  await deps.scratch?.keep(finding.id);
  return result;
}

/**
 * Turns a disprover's answer for one finding into a result: checks the
 * citation of a disproof that rules the behavior intended, reruns the
 * script the answer names, and combines them. A confirmation's script
 * reruns at the tip, and at the base when it reproduced. A disproof's script
 * reruns at the tip only when it runs the code, as an executed check.
 */
export async function judgeAnswer(
  finding: Finding,
  answer: {
    vendor: Vendor;
    model: string;
    output: VerifyOutput;
    toolErrors?: string[];
  },
  scratchDir: string,
  deps: Pick<VerifyDeps, "runner" | "signal" | "inScriptCheckout" | "scratch"> & {
    baseWorktree?: Pick<BaseWorktree, "ensure"> | null;
    /** The checkout the disprover read and the run's intent, for citations. */
    range?: Pick<RangeInfo, "repoPath">;
    intent?: RunIntent | undefined;
  },
): Promise<VerifyResult> {
  let tipRun: ScriptRun | null = null;
  let baseRun: ScriptRun | null = null;
  const script = answer.output.script;
  const rerun =
    script &&
    (answer.output.verdict === "confirmed" ||
      (answer.output.verdict === "disproved" && script.runsCode === true));
  if (script && rerun) {
    const area = deps.scratch;
    const writeScript = area
      ? (path: string, content: string) => area.writeScript(path, content)
      : undefined;
    const run = async (side: "tip" | "base"): Promise<ScriptRun> => {
      try {
        return await deps.inScriptCheckout(side, (dir) =>
          runReproScript(deps.runner, scratchDir, script, dir, undefined, deps.signal, writeScript),
        );
      } catch (error) {
        if (error instanceof ScriptEnvironmentError) {
          return { ...failedRun(error.message), environmentError: error.message };
        }
        return failedRun(`The engine couldn't run the script: ${(error as Error).message}`);
      } finally {
        throwIfAborted(deps.signal);
      }
    };
    tipRun = await run("tip");
    // The base comparison counts only after the script reproduced at the tip.
    if (
      answer.output.verdict === "confirmed" &&
      deps.baseWorktree !== null &&
      classifyRun(tipRun) === "reproduced"
    ) {
      baseRun = await run("base");
    }
  }
  let design: DecideOptions["design"];
  if (claimsByDesign(answer.output)) {
    const baseDir = deps.baseWorktree ? await deps.baseWorktree.ensure().catch(() => null) : null;
    design = {
      problem: await checkDesignCitation(answer.output, {
        intent: deps.intent,
        tipDir: deps.range?.repoPath ?? scratchDir,
        baseDir,
      }),
    };
  }
  return {
    findingId: finding.id,
    vendor: answer.vendor,
    model: answer.model,
    decision: decideVerdict(
      answer.output,
      tipRun,
      baseRun,
      answer.toolErrors ?? [],
      deps.baseWorktree === null,
      {
        behavior: isBehaviorImpact(finding.severityFields),
        ...(design ? { design } : {}),
      },
    ),
    tipRun,
    baseRun,
  };
}
