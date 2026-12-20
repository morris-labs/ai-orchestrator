// The Codex adapter: `codex exec --json`. The Codex CLI isn't installed where
// this was written; the flags and event shapes it relies on come from the
// Codex CLI's documentation and are checked against the sample fixtures.
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_DIR_ENV, type UsageSample, type UsageWindow } from "@aio/contracts";
import {
  CliAdapter,
  VENDOR_ENV,
  limitFromError,
  epochToIso,
  type CallContext,
  type CliAdapterOptions,
} from "./base.js";
import {
  NULL_FOR_ABSENT,
  parseStructured,
  parseStructuredText,
  toStrictJsonSchema,
} from "./output.js";
import { runProcess, type ProcessResult } from "./process.js";
import { CALL_MARGIN_MS, codexAuthForCall } from "./codex-auth.js";
import { carriedCodexConfig } from "./account-settings.js";
import {
  planIsolation,
  refuseScratchOnVolume,
  type IsolationPlan,
  type ReviewIsolationOptions,
} from "./isolation.js";
import {
  AdapterError,
  TEAM_TOKEN_ENV,
  unconfinedMessage,
  type CliRequest,
  type CliResult,
  type CliLimitInfo,
  type TokenCounts,
} from "./types.js";
import { InputTokenCap } from "./token-cap.js";
import { callTempPrefix } from "../process/temp-parent.js";
import { ulid } from "../build/ids.js";
import { readOwnFile } from "../review-run/files.js";
import { callFilesDir, vendorDir } from "../review-run/paths.js";
import { isAllowedEnvName } from "../review-run/request.js";

export interface CodexAdapterOptions extends CliAdapterOptions {
  /**
   * Which sandbox confines Codex. `container` (the default) passes
   * `--sandbox danger-full-access` to every call: the project container is
   * the sandbox, since Codex's own sandbox can't start in it (bubblewrap
   * needs user namespaces that the host refuses). The engine then checks
   * after each read-only call that the worktree didn't change. `codex` uses
   * Codex's own sandbox: `read-only`, or `workspace-write` for a write call
   * and for a read-only call with a scratch directory.
   */
  sandbox?: "container" | "codex";
  /**
   * `CODEX_HOME`, where the session rollout files live. Default: the
   * `CODEX_HOME` the child gets (from `env`, `accountDir`, or the engine's
   * environment), or `~/.codex`.
   */
  codexHome?: string;
  /**
   * Runs review roles as the review user through the review launcher (see
   * `isolation.ts`). Absent, every call runs as the engine's user. The
   * engine sets it, and each call's run decides through
   * `CliRequest.isolation` (the `reviewIsolation` setting).
   */
  reviewIsolation?: CodexIsolationOptions;
  /** How often a call with an input token cap reads its rollout file. Default: `TOKEN_POLL_MS`. */
  tokenPollMs?: number;
}

/** How often, in milliseconds, a call with an input token cap reads its tokens from its rollout file. */
export const TOKEN_POLL_MS = 5_000;

export interface CodexIsolationOptions extends ReviewIsolationOptions {
  /**
   * Refreshes an account's main sign-in in `folder` as the engine's user.
   * Default: `codex login status` with `CODEX_HOME` set to the folder.
   */
  refreshAuth?: (folder: string) => Promise<void>;
  /** The `RLIMIT_NPROC` of an isolated call. Default: the launcher's. */
  nproc?: number;
}

/**
 * The `config.toml` of the review user's `CODEX_HOME`: no MCP servers, no
 * `notify` hooks, and no profiles from the account. Each call adds the
 * model settings of the account's own `config.toml` (see
 * `carriedCodexConfig`), and a call's own model and effort go on the
 * command line, which wins. Under the uid boundary
 * the container is the sandbox, as for the engine's user, since Codex's own
 * sandbox can't start in it, and `codex exec` never waits for an approval.
 * The sign-in is the launcher's `auth.json`, never a keyring.
 */
export const ISOLATED_CODEX_CONFIG = `# Written by the AI Orchestrator engine for each review call. Changes are lost.
approval_policy = "never"
sandbox_mode = "danger-full-access"
cli_auth_credentials_store = "file"
`;

/** Where a call's rollout files are and how to read them. */
interface RolloutSource {
  sessions: string;
  read: RolloutReader;
}

/**
 * The note a Codex prompt gets when its answer's schema has optional
 * fields: Codex's strict schema requires every field.
 */
export const STRICT_ANSWER_NOTE =
  "Your answer's JSON schema requires every field. Where these instructions say to leave a field out, give it as null, and end the JSON object right after its last field.";

export interface CodexStreamSummary {
  threadId: string | null;
  /** The text of the last `agent_message` item. */
  lastMessage: string | null;
  /**
   * Commands that failed or were declined, as `command: output` (the output
   * cut to its last 300 characters). A failing test is in here as well as
   * a sandbox that couldn't start the command.
   */
  toolErrors: string[];
  tokens: TokenCounts;
  /** Messages from `turn.failed` and top-level `error` events. */
  errors: string[];
  turnsCompleted: number;
  badLines: number;
}

export class CodexAdapter extends CliAdapter {
  readonly vendor = "codex" as const;
  private readonly codexOptions: CodexAdapterOptions;

  constructor(options: CodexAdapterOptions = {}) {
    super(options);
    this.codexOptions = options;
  }

  protected versionArgs(): string[] {
    return ["--version"];
  }

  /** `codexHome` takes the account folder's place, so the child and the rollout lookup agree. */
  protected override accountDir(account?: string): string | undefined {
    if (account !== undefined) return super.accountDir(account);
    return this.codexOptions.codexHome ?? super.accountDir();
  }

  private homeFor(req?: CliRequest<unknown>): string {
    return this.configDir(req) ?? join(homedir(), ".codex");
  }

  /**
   * Where Codex runs: the scratch directory for a read-only call that has
   * one, since `workspace-write` makes the working directory writable, and
   * the repository otherwise. The prompt names the repository's path.
   */
  workingDir(req: CliRequest<unknown>): string {
    return req.tools === "read-only" && req.scratchDir ? req.scratchDir : req.cwd;
  }

  private get containerSandbox(): boolean {
    return this.codexOptions.sandbox !== "codex";
  }

  /**
   * The arguments for one call; the prompt goes on stdin through the `-`
   * positional. An isolated call always has the container as its sandbox.
   */
  buildArgs(req: CliRequest<unknown>, schemaFile: string, isolated = false): string[] {
    // Codex's sandboxes limit writes, never reads.
    if (req.tools === "confined") {
      throw new AdapterError(this.vendor, "unavailable", unconfinedMessage(this.vendor));
    }
    const args = ["exec"];
    // A read-only call with a scratch directory runs in that directory, so
    // under Codex's own sandbox `workspace-write` makes the scratch directory
    // the only writable root; the temporary directories are excluded so the
    // base checkout stays read-only too.
    const scratch = req.tools === "read-only" && req.scratchDir !== undefined;
    const container = isolated || this.containerSandbox;
    // `--sandbox` isn't a global flag, so it goes before `resume`.
    if (container) args.push("--sandbox", "danger-full-access");
    else args.push("--sandbox", req.tools === "write" || scratch ? "workspace-write" : "read-only");
    if (req.sessionId) args.push("resume", req.sessionId);
    args.push("--json", "--skip-git-repo-check");
    // A prose answer (`textAnswer`) gets no schema.
    if (!req.textAnswer) args.push("--output-schema", schemaFile);
    if (scratch && !container) {
      args.push(
        "-c",
        "sandbox_workspace_write.exclude_slash_tmp=true",
        "-c",
        "sandbox_workspace_write.exclude_tmpdir_env_var=true",
        "-c",
        "sandbox_workspace_write.network_access=false",
      );
    }
    if (req.model) args.push("--model", req.model);
    if (req.effort) args.push("-c", `model_reasoning_effort="${req.effort}"`);
    if (req.team) {
      // Codex reads the server from each call's own configuration, a resume
      // included, and refuses every tool call that needs approval under
      // `codex exec` unless the server approves its tools. The token comes
      // from the child's environment (see `vendor-cli-facts.md`).
      const key = `mcp_servers.${req.team.server}`;
      args.push(
        "-c",
        `${key}.url=${JSON.stringify(req.team.url)}`,
        "-c",
        `${key}.bearer_token_env_var=${JSON.stringify(TEAM_TOKEN_ENV)}`,
        "-c",
        `${key}.default_tools_approval_mode="approve"`,
      );
    }
    args.push("-");
    return args;
  }

  protected async call<T>(req: CliRequest<T>, ctx: CallContext): Promise<CliResult<T>> {
    let plan = await planIsolation(this.vendor, this.codexOptions.reviewIsolation, req, ctx.role);
    // A session started as the engine's user resumes as the engine's user,
    // unless the call's scratch folder is on the review volume, which that
    // user can't write.
    if (plan.isolated && req.sessionId && this.startedPlain(req, plan)) {
      refuseScratchOnVolume(this.vendor, req, ctx.role, plan.paths);
      plan = { isolated: false };
    }
    const rollouts: RolloutSource = plan.isolated
      ? {
          sessions: join(vendorDir(plan.paths, "codex", this.isolatedAccount(req)), "sessions"),
          read: reviewRolloutReader(plan.paths.root, plan.reviewUid),
        }
      : { sessions: join(this.homeFor(req), "sessions"), read: plainRolloutReader };
    const strict = JSON.stringify(toStrictJsonSchema(this.jsonSchemaFor(req)));
    // A resumed call's `turn.completed` reports the whole thread's total, so
    // the parser needs the total from before this call to isolate the turn.
    const beforeRollout = req.sessionId ? readRolloutIn(rollouts, req.sessionId) : null;
    const before = beforeRollout ? codexRolloutTotals(beforeRollout) : undefined;
    const parser = new CodexStreamParser(before);
    // The prompt's own schema can say to leave a field out, which the
    // strict schema forbids; a model caught between the two has written
    // whitespace until its output limit.
    const asked = strict.includes(NULL_FOR_ABSENT)
      ? `${req.prompt}\n\n${STRICT_ANSWER_NOTE}`
      : req.prompt;
    const prompt = req.systemPrompt ? `${req.systemPrompt}\n\n${asked}` : asked;
    const startedMs = Date.now();
    const onLine = (line: string) => parser.push(line);
    const cap = new InputTokenCap(req.maxInputTokens, req.signal);
    const watch = this.watchTokens(
      cap,
      rollouts,
      before,
      startedMs,
      () => req.sessionId ?? parser.summary().threadId,
    );
    let result: ProcessResult;
    try {
      const run = { ...req, signal: cap.signal };
      result = plan.isolated
        ? await this.runIsolated(run, plan, strict, prompt, onLine)
        : await this.runPlain(run, strict, prompt, onLine);
    } finally {
      clearInterval(watch);
    }
    const summary = parser.summary();
    const sessionId = summary.threadId ?? req.sessionId ?? null;
    // Read before any failure check: a failed or limited call's reading is
    // the freshest usage there is, and the only way to learn a limit reset.
    const rollout = sessionId ? readRolloutIn(rollouts, sessionId) : null;
    const usage = rollout ? codexRateLimitSamples(rollout, this.accountFor(req), this.ceiling) : [];
    for (const sample of usage) req.onUsage?.(sample);
    // The thread's own counts leave out the subagents it spawned.
    const subagents = sessionId
      ? codexSubagentTokens(rollouts.sessions, sessionId, startedMs, rollouts.read)
      : undefined;
    const withSubagents = (tokens: TokenCounts | undefined): TokenCounts | undefined =>
      subagents ? (tokens ? addTokenCounts(tokens, subagents) : subagents) : tokens;
    // A failed or stopped call spent tokens too, so its error carries what
    // the rollout says it spent.
    const spent = (error: unknown): unknown => {
      if (error instanceof AdapterError)
        error.tokens = withSubagents(failedCallTokens(rollout, before, summary.tokens));
      return error;
    };
    const failure = this.processFailure(result, req, cap);
    if (failure) throw spent(failure);

    // `turn.failed` and top-level `error` events are fatal; item-level errors aren't collected.
    if (result.exitCode !== 0 || summary.errors.length > 0 || summary.lastMessage === null) {
      throw spent(
        this.exitFailure(
          result,
          sessionId,
          summary.errors.join("\n") || "Codex returned no agent message.",
        ),
      );
    }

    let output: T;
    try {
      output = req.textAnswer
        ? parseStructured(
            "codex",
            req.outputSchema,
            summary.lastMessage ?? "",
            result.stdout,
            sessionId,
          )
        : parseStructuredText(
            "codex",
            req.outputSchema,
            summary.lastMessage ?? "",
            result.stdout,
            sessionId,
          );
    } catch (error) {
      throw spent(error);
    }
    const actual = rollout ? codexRolloutModel(rollout) : null;
    return {
      output,
      sessionId,
      model: actual ?? req.model ?? null,
      usage,
      tokens: withSubagents(summary.tokens) ?? summary.tokens,
      toolErrors: summary.toolErrors,
      premiumRequests: 0,
      raw: result.stdout,
      durationMs: result.durationMs,
    };
  }

  /**
   * Reads the call's tokens from its rollout file while it runs, for a call
   * with an input token cap: `codex exec --json` reports tokens only when the
   * turn ends, but Codex writes a `token_count` event to the rollout after
   * each model response. Subagents count too. Returns the timer, or
   * `undefined` for a call without a cap.
   */
  private watchTokens(
    cap: InputTokenCap,
    rollouts: RolloutSource,
    before: CodexTotals | undefined,
    sinceMs: number,
    thread: () => string | null,
  ): NodeJS.Timeout | undefined {
    if (cap.limit === undefined) return undefined;
    const timer = setInterval(() => {
      const id = thread();
      const rollout = id === null ? null : readRolloutIn(rollouts, id);
      if (id === null || rollout === null) return;
      const total = codexRolloutTotals(rollout);
      if (!total) return;
      const subagents = codexSubagentTokens(rollouts.sessions, id, sinceMs, rollouts.read);
      const spent = Math.max(0, total.input - (before?.input ?? 0)) + (subagents?.input ?? 0);
      cap.note(spent, total.last ?? 0);
    }, this.codexOptions.tokenPollMs ?? TOKEN_POLL_MS);
    timer.unref();
    return timer;
  }

  /** Runs the CLI as the engine's user, with the schema in a temporary folder of its own. */
  private async runPlain(
    req: CliRequest<unknown>,
    strict: string,
    prompt: string,
    onLine: (line: string) => void,
  ): Promise<ProcessResult> {
    const dir = mkdtempSync(callTempPrefix("codex"));
    try {
      const schemaFile = join(dir, "schema.json");
      writeFileSync(schemaFile, strict);
      return await runProcess({
        command: this.command,
        args: this.buildArgs(req, schemaFile),
        cwd: this.workingDir(req),
        input: prompt,
        env: req.team
          ? { ...this.envFor(req), [TEAM_TOKEN_ENV]: req.team.token }
          : this.envFor(req),
        envProfile: `vendor:${this.vendor}`,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        onLine,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The account folder name of an isolated call, from its account id.
   * Throws an `unavailable` error for a call without a Codex account: the
   * launcher keeps one `CODEX_HOME` per account, and a call must never run
   * on another account's.
   */
  private isolatedAccount(req: CliRequest<unknown>): string {
    const id = this.accountIdFor(req);
    if (id === undefined || !id.startsWith("codex/") || req.accountFolder === undefined) {
      throw new AdapterError(
        this.vendor,
        "unavailable",
        "A Codex call that runs as the review user needs a Codex account, and this call runs on a folder that isn't one. Add a Codex account with the aio accounts command, or choose one for the run.",
      );
    }
    return id.slice("codex/".length);
  }

  /** True when the engine's user, not the review user, holds the rollout of `req.sessionId`. */
  private startedPlain(
    req: CliRequest<unknown>,
    plan: Extract<IsolationPlan, { isolated: true }>,
  ): boolean {
    const id = req.sessionId as string;
    const review = join(vendorDir(plan.paths, "codex", this.isolatedAccount(req)), "sessions");
    return (
      findRolloutFile(join(this.homeFor(req), "sessions"), id) !== null &&
      findRolloutFile(review, id) === null
    );
  }

  /**
   * Runs the CLI as the review user. The launcher writes the schema into
   * the call's own folder, `config.toml` and the sign-in copy (without its
   * refresh token) into the account's `CODEX_HOME` on the review volume.
   * Throws an `isolation` error, which moves the call to Claude, when the
   * sign-in can't last the call.
   */
  private async runIsolated(
    req: CliRequest<unknown>,
    plan: Extract<IsolationPlan, { isolated: true }>,
    strict: string,
    prompt: string,
    onLine: (line: string) => void,
  ): Promise<ProcessResult> {
    const account = this.isolatedAccount(req);
    const options = this.codexOptions.reviewIsolation ?? {};
    const signIn = await codexAuthForCall({
      folder: req.accountFolder as string,
      mustLastMs: req.timeoutMs + CALL_MARGIN_MS,
      refresh: options.refreshAuth ?? ((folder) => this.refreshSignIn(folder)),
    });
    if (!signIn.ok) throw new AdapterError(this.vendor, "isolation", signIn.reason);
    const callId = ulid();
    const schemaFile = join(callFilesDir(plan.paths, callId), "schema.json");
    const result = await plan.runner.call({
      kind: "codex",
      callId,
      argv: this.buildArgs(req, schemaFile, true),
      cwd: this.workingDir(req),
      account,
      env: this.isolatedEnv(),
      secrets: { codexAuth: signIn.auth },
      files: { "schema.json": strict },
      vendorFiles: { "config.toml": ISOLATED_CODEX_CONFIG + carriedCodexConfig(this.homeFor(req)) },
      input: prompt,
      timeoutMs: req.timeoutMs,
      ...(req.signal ? { signal: req.signal } : {}),
      ...(options.nproc !== undefined ? { nproc: options.nproc } : {}),
      onLine,
    });
    if (result.launcherError !== null) {
      throw new AdapterError(
        this.vendor,
        "unavailable",
        `The review launcher couldn't run the Codex call as the review user: ${result.launcherError}`,
        { raw: result.stdout },
      );
    }
    return result;
  }

  /**
   * The variables an isolated call gets: the engine's vendor defaults and
   * this adapter's own, limited to the launcher's allowlist. The launcher
   * sets `CODEX_HOME` itself.
   */
  private isolatedEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries({ ...VENDOR_ENV, ...this.options.env })) {
      if (value !== undefined && isAllowedEnvName(name, "codex")) env[name] = value;
    }
    return env;
  }

  /**
   * Asks the Codex CLI, as the engine's user, to load the sign-in in
   * `folder`, which refreshes a token near expiry if the CLI does that
   * without a model call. Whether `codex login status` refreshes is checked
   * only on an installed image; when it doesn't, the call moves to Claude
   * once the token can't last it.
   */
  private async refreshSignIn(folder: string): Promise<void> {
    const result = await runProcess({
      command: this.command,
      args: ["login", "status"],
      cwd: folder,
      env: { [ACCOUNT_DIR_ENV.codex]: folder },
      envProfile: `vendor:${this.vendor}`,
      timeoutMs: 60_000,
    });
    if (result.spawnError || result.timedOut || result.exitCode !== 0) {
      throw new Error(`codex login status failed with exit code ${String(result.exitCode)}.`);
    }
  }

  /** The thread's rollout file, or `null` when Codex wrote none that can be read. */
  private readRollout(threadId: string, req?: CliRequest<unknown>): string | null {
    const file = findRolloutFile(join(this.homeFor(req), "sessions"), threadId);
    if (!file) return null;
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }

  /** The model the CLI says it used, from the thread's rollout file. */
  rolloutModel(threadId: string): string | null {
    const rollout = this.readRollout(threadId);
    return rollout === null ? null : codexRolloutModel(rollout);
  }

  /** Reads the newest rate-limit reading from the thread's rollout file. */
  rateLimitSamples(threadId: string): UsageSample[] {
    const rollout = this.readRollout(threadId);
    return rollout === null ? [] : codexRateLimitSamples(rollout, this.account, this.ceiling);
  }

  detectLimit(error: unknown): CliLimitInfo | null {
    return limitFromError(error, this.now());
  }
}

/**
 * The tokens a failed or stopped call spent: the change in the thread's
 * rollout total since `before`, or, without a rollout total, the turns that
 * the stream completed. `undefined` when neither shows any.
 */
export function failedCallTokens(
  rollout: string | null,
  before: CodexTotals | undefined,
  streamed: TokenCounts,
): TokenCounts | undefined {
  const total = rollout ? codexRolloutTotals(rollout) : undefined;
  if (!total) return streamed.input > 0 || streamed.output > 0 ? streamed : undefined;
  const input = Math.max(0, total.input - (before?.input ?? 0));
  const cached = Math.min(input, Math.max(0, total.cached - (before?.cached ?? 0)));
  return {
    input,
    output: Math.max(0, total.output - (before?.output ?? 0)),
    // `input_tokens` includes `cached_input_tokens`, which are cache reads.
    fresh: input - cached,
    cacheWrite: 0,
    cacheRead: cached,
  };
}

/** The model of the last `turn_context` line in a rollout file, or `null`. */
export function codexRolloutModel(rollout: string): string | null {
  let model: string | null = null;
  for (const line of rollout.split("\n")) {
    if (!line.includes('"turn_context"')) continue;
    try {
      const event = JSON.parse(line) as { type?: string; payload?: { model?: unknown } };
      if (event.type === "turn_context" && typeof event.payload?.model === "string") {
        model = event.payload.model;
      }
    } catch {
      // A torn line says nothing about the model.
    }
  }
  return model;
}

/** Cumulative token counts for a thread, as Codex reports them. */
export interface CodexTotals {
  input: number;
  output: number;
  cached: number;
  /** The input tokens of the thread's last model response, when the event gives them. */
  last?: number;
}

/**
 * Reads the thread's cumulative token counts from the last `token_count`
 * event in a rollout file, or `undefined` when the file holds none. With
 * `beforeMs`, only the events stamped before that time count.
 */
export function codexRolloutTotals(rollout: string, beforeMs?: number): CodexTotals | undefined {
  let totals: CodexTotals | undefined;
  for (const line of rollout.split("\n")) {
    if (!line.includes("total_token_usage")) continue;
    try {
      const entry = JSON.parse(line) as {
        timestamp?: unknown;
        payload?: {
          type?: unknown;
          info?: {
            total_token_usage?: Record<string, unknown>;
            last_token_usage?: Record<string, unknown>;
          } | null;
        };
      };
      if (beforeMs !== undefined) {
        const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
        if (!(at < beforeMs)) continue;
      }
      const usage = entry.payload?.info?.total_token_usage;
      const last = entry.payload?.info?.last_token_usage;
      if (entry.payload?.type === "token_count" && usage) {
        totals = {
          input: num(usage.input_tokens),
          output: num(usage.output_tokens),
          cached: num(usage.cached_input_tokens),
          ...(typeof last?.input_tokens === "number" ? { last: num(last.input_tokens) } : {}),
        };
      }
    } catch {
      // Skip a torn line; the file can be mid-write.
    }
  }
  return totals;
}

/**
 * Reads `codex exec --json` lines one at a time.
 *
 * The usage in each `turn.completed` event is the thread's running total, so
 * the parser reports the change since the previous total. Pass the thread's
 * total from before the call as `before` when the call resumes a session.
 */
export class CodexStreamParser {
  constructor(before?: CodexTotals) {
    if (before) this.previous = before;
  }

  private previous: CodexTotals = { input: 0, output: 0, cached: 0 };
  private threadId: string | null = null;
  private lastMessage: string | null = null;
  private readonly toolErrors: string[] = [];
  private input = 0;
  private output = 0;
  private cached = 0;
  /** Whether some turn left out `cached_input_tokens`, so the cache split is unknown. */
  private cacheUnknown = false;
  private readonly errors: string[] = [];
  private turnsCompleted = 0;
  private badLines = 0;

  push(line: string): void {
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
      event = parsed as Record<string, unknown>;
    } catch {
      this.badLines += 1;
      return;
    }
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string") this.threadId = event.thread_id;
        break;
      case "turn.completed": {
        this.turnsCompleted += 1;
        const usage = (event.usage ?? {}) as Record<string, unknown>;
        const total = {
          input: num(usage.input_tokens),
          output: num(usage.output_tokens),
          cached: num(usage.cached_input_tokens),
        };
        this.input += Math.max(0, total.input - this.previous.input);
        this.output += Math.max(0, total.output - this.previous.output);
        // `input_tokens` includes `cached_input_tokens`, which are cache reads.
        if (typeof usage.cached_input_tokens === "number") {
          this.cached += Math.max(0, total.cached - this.previous.cached);
        } else {
          this.cacheUnknown = true;
        }
        this.previous = total;
        break;
      }
      case "turn.failed": {
        const error = event.error as { message?: unknown } | undefined;
        this.errors.push(typeof error?.message === "string" ? error.message : "The turn failed.");
        break;
      }
      case "error":
        this.errors.push(
          typeof event.message === "string" ? event.message : "Codex reported an error.",
        );
        break;
      case "item.completed": {
        const item = event.item as Record<string, unknown> | undefined;
        if (item?.type === "agent_message" && typeof item.text === "string")
          this.lastMessage = item.text;
        else if (
          item?.type === "command_execution" &&
          (item.status === "failed" || item.status === "declined")
        ) {
          const command = typeof item.command === "string" ? item.command : "a command";
          const output =
            typeof item.aggregated_output === "string" ? item.aggregated_output.trim() : "";
          this.toolErrors.push(
            `${command}: ${output.length > 300 ? output.slice(-300) : output || String(item.status)}`,
          );
        } else if (item?.type === "mcp_tool_call" && item.status === "failed") {
          const error = item.error as { message?: unknown } | undefined;
          const message =
            typeof error?.message === "string" ? error.message : "the tool call failed";
          this.toolErrors.push(
            `${String(item.server)}.${String(item.tool)}: ${message.slice(-300)}`,
          );
        }
        break;
      }
      default:
        break;
    }
  }

  summary(): CodexStreamSummary {
    return {
      threadId: this.threadId,
      lastMessage: this.lastMessage,
      toolErrors: [...this.toolErrors],
      // Without a cache count, a breakdown would claim every input token
      // is fresh, so the summary reports only the totals.
      tokens: this.cacheUnknown
        ? { input: this.input, output: this.output }
        : {
            input: this.input,
            output: this.output,
            fresh: Math.max(0, this.input - this.cached),
            cacheWrite: 0,
            cacheRead: Math.min(this.cached, this.input),
          },
      errors: [...this.errors],
      turnsCompleted: this.turnsCompleted,
      badLines: this.badLines,
    };
  }
}

/**
 * Converts the last `token_count` event with `rate_limits` in a rollout file
 * into usage samples. A 300-minute window maps to `5h` and a 10080-minute
 * window to `7d`; other windows are skipped.
 */
export function codexRateLimitSamples(
  rollout: string,
  account: string,
  ceiling: UsageSample["ceiling"],
): UsageSample[] {
  let limits: Record<string, unknown> | null = null;
  for (const line of rollout.split("\n")) {
    if (!line.includes("rate_limits")) continue;
    try {
      const entry = JSON.parse(line) as { payload?: { type?: unknown; rate_limits?: unknown } };
      const payload = entry.payload;
      if (
        payload?.type === "token_count" &&
        payload.rate_limits &&
        typeof payload.rate_limits === "object"
      ) {
        limits = payload.rate_limits as Record<string, unknown>;
      }
    } catch {
      // Skip a torn line; the file can be mid-write.
    }
  }
  if (!limits) return [];
  const samples: UsageSample[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = limits[key] as Record<string, unknown> | null | undefined;
    if (!w || typeof w.used_percent !== "number") continue;
    const window = windowFor(num(w.window_minutes));
    if (!window) continue;
    samples.push({
      vendor: "codex",
      account,
      window,
      utilization: Math.max(0, w.used_percent / 100),
      spendUsd: null,
      ceiling,
      resetAt: epochToIso(w.resets_at),
      sampleSource: "codex_session",
    });
  }
  return samples;
}

/** The rollout of thread `threadId` in `source`, or `null` when there is none to read. */
function readRolloutIn(source: RolloutSource, threadId: string): string | null {
  const file = findRolloutFile(source.sessions, threadId);
  return file === null ? null : source.read(file);
}

/** Reads a rollout file's text, or returns `null` when it can't or mustn't. */
export type RolloutReader = (file: string) => string | null;

/** Reads a rollout file the engine's own user wrote. */
export const plainRolloutReader: RolloutReader = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** The largest rollout file the engine reads from the review user's volume. */
export const MAX_REVIEW_ROLLOUT_BYTES = 256 * 1024 * 1024;

/**
 * Reads rollout files that the review user wrote, under the review volume
 * `root`, as untrusted data: the real path must stay under `root`, the
 * last component must not be a link, and the file must be a regular file of
 * at most `maxBytes` that `uid` owns. Any other file reads as `null`. The
 * review user can plant links in its own folders; these checks keep such a
 * link from making the engine read one of its own files.
 */
export function reviewRolloutReader(
  root: string,
  uid: number,
  maxBytes = MAX_REVIEW_ROLLOUT_BYTES,
): RolloutReader {
  return (file) => {
    try {
      const realRoot = realpathSync(root);
      const real = realpathSync(file);
      if (!real.startsWith(`${realRoot}/`)) return null;
      return readOwnFile(file, uid, maxBytes).toString("utf8");
    } catch {
      return null;
    }
  };
}

/** The most of a rollout file's first line that `sessionMeta()` reads. */
const SESSION_META_LIMIT = 4 * 1024 * 1024;

/** The `session_meta` payload on a rollout file's first line, or `null`. */
function sessionMeta(file: string, read?: RolloutReader): Record<string, unknown> | null {
  if (read) {
    const text = read(file);
    if (text === null) return null;
    const end = text.indexOf("\n");
    return metaOf(end === -1 ? text : text.slice(0, end));
  }
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    const chunk = Buffer.alloc(64 * 1024);
    while (size < SESSION_META_LIMIT) {
      const n = readSync(fd, chunk, 0, chunk.length, size);
      if (n === 0) break;
      const end = chunk.subarray(0, n).indexOf(10);
      chunks.push(Buffer.from(chunk.subarray(0, end === -1 ? n : end)));
      size += n;
      if (end !== -1) break;
    }
    return metaOf(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The `session_meta` payload of a rollout's first line, or `null`. */
function metaOf(line: string): Record<string, unknown> | null {
  try {
    const entry = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
    return entry.type === "session_meta" && entry.payload ? entry.payload : null;
  } catch {
    return null;
  }
}

/** The thread that spawned a subagent's rollout, from its `session_meta` payload, or `null`. */
function subagentParent(meta: Record<string, unknown>): string | null {
  if (meta.thread_source !== "subagent") return null;
  return typeof meta.parent_thread_id === "string" ? meta.parent_thread_id : null;
}

/**
 * The tokens that the subagents of thread `threadId` spent since `sinceMs`,
 * or `undefined` when none did. A large-tier Codex call can spawn
 * subagents: each writes a rollout of its own, with `thread_source:
 * subagent` and the spawning thread's id in `parent_thread_id`, and token
 * totals that start at zero. The thread's own totals leave them out. A
 * subagent's subagents count too. Only rollout files written since
 * `sinceMs` are read, and of each, only the part of its total after
 * `sinceMs`, so a resumed call doesn't count an earlier call's subagents.
 */
export function codexSubagentTokens(
  sessionsDir: string,
  threadId: string,
  sinceMs: number,
  read?: RolloutReader,
): TokenCounts | undefined {
  const candidates: { file: string; parent: string; id: string }[] = [];
  for (const dir of recentDayDirs(sessionsDir)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < sinceMs) continue;
      } catch {
        continue;
      }
      const meta = sessionMeta(file, read);
      const parent = meta ? subagentParent(meta) : null;
      if (meta && parent && typeof meta.id === "string")
        candidates.push({ file, parent, id: meta.id });
    }
  }
  const threads = new Set([threadId]);
  const counted = new Set<string>();
  let total: CodexTotals | undefined;
  for (let grew = true; grew;) {
    grew = false;
    for (const c of candidates) {
      if (counted.has(c.file) || !threads.has(c.parent)) continue;
      counted.add(c.file);
      threads.add(c.id);
      grew = true;
      const text = (read ?? plainRolloutReader)(c.file);
      if (text === null) continue;
      const after = codexRolloutTotals(text);
      if (!after) continue;
      const before = codexRolloutTotals(text, sinceMs);
      total ??= { input: 0, output: 0, cached: 0 };
      total.input += Math.max(0, after.input - (before?.input ?? 0));
      total.output += Math.max(0, after.output - (before?.output ?? 0));
      total.cached += Math.max(0, after.cached - (before?.cached ?? 0));
    }
  }
  if (!total || (total.input === 0 && total.output === 0)) return undefined;
  const cached = Math.min(total.cached, total.input);
  return {
    input: total.input,
    output: total.output,
    // `input_tokens` includes `cached_input_tokens`, which are cache reads.
    fresh: total.input - cached,
    cacheWrite: 0,
    cacheRead: cached,
  };
}

/**
 * `a` plus `b`. The sum keeps a breakdown only when both have one: without
 * it, a breakdown would understate the fresh or cached tokens.
 */
export function addTokenCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  const sum: TokenCounts = { input: a.input + b.input, output: a.output + b.output };
  if (a.fresh === undefined || b.fresh === undefined) return sum;
  return {
    ...sum,
    fresh: a.fresh + b.fresh,
    cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
    cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
  };
}

function windowFor(minutes: number): UsageWindow | null {
  if (minutes >= 240 && minutes <= 360) return "5h";
  if (minutes >= 9000 && minutes <= 11000) return "7d";
  return null;
}

/**
 * Finds `rollout-*<threadId>.jsonl` under `sessions/YYYY/MM/DD`, searching
 * the newest day directories first and stopping after a week of them.
 */
export function findRolloutFile(sessionsDir: string, threadId: string): string | null {
  for (const dir of recentDayDirs(sessionsDir)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    const name = names.find((n) => n.startsWith("rollout-") && n.endsWith(`${threadId}.jsonl`));
    if (name) return join(dir, name);
  }
  return null;
}

/** The `sessions/YYYY/MM/DD` directories, newest first, at most a week of them. */
function recentDayDirs(sessionsDir: string): string[] {
  const days: string[] = [];
  for (const year of listDirs(sessionsDir)) {
    for (const month of listDirs(join(sessionsDir, year))) {
      for (const day of listDirs(join(sessionsDir, year, month)))
        days.push(join(sessionsDir, year, month, day));
    }
  }
  return days.sort().reverse().slice(0, 7);
}

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => {
      try {
        return statSync(join(dir, name)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
