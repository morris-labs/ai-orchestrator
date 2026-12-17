// The Claude adapter: `claude -p` with `--output-format stream-json`. Flags
// and output shapes follow the Claude Code headless documentation, checked
// against Claude Code 2.1.310.
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageSample, UsageWindow } from "@aio/contracts";
import {
  AUTH_PATTERN,
  CliAdapter,
  detectLimitInText,
  limitFromError,
  epochToIso,
  tail,
  type CallContext,
  type CliAdapterOptions,
} from "./base.js";
import { parseStructured, parseStructuredText } from "./output.js";
import { ClaudeTokenSource, setupTokenName } from "./claude-token.js";
import { reviewRunner as engineReviewRunner, type ReviewRunner } from "./review-runner.js";
import { refuseScratchOnVolume } from "./isolation.js";
import { accountClaudeEffort, carriedClaudeSettings } from "./account-settings.js";
import { toolAnswerPrompt } from "../prompts/schema.js";
import type { ReviewPaths } from "../review-run/paths.js";
import { credentialNamed, credentialsFor } from "../process/credentials.js";
import { childEnv } from "../process/env.js";
import { isAllowedEnvName, type CallSecrets } from "../review-run/request.js";
import { runProcess, type ProcessResult } from "./process.js";
import {
  AdapterError,
  teamToolNames,
  type CliRequest,
  type CliResult,
  type CliLimitInfo,
  type TeamAttachment,
  type TokenCounts,
} from "./types.js";
import { InputTokenCap } from "./token-cap.js";
import { callTempPrefix } from "../process/temp-parent.js";

/**
 * The `--mcp-config` content that attaches the team chat bus: one HTTP
 * server that sends the agent's token. Checked against Claude Code 2.1.328.
 */
export function claudeMcpConfig(team: TeamAttachment): Record<string, unknown> {
  return {
    mcpServers: {
      [team.server]: {
        type: "http",
        url: team.url,
        headers: { Authorization: `Bearer ${team.token}` },
      },
    },
  };
}

/** Files a call writes for its CLI, which `buildArgs` names. */
export interface ClaudeCallFiles {
  /** The MCP config file of a call with `team`. */
  mcpConfig?: string;
}

/**
 * Whether a call as the container user runs on the account's carried
 * settings only (`sealedSettingArgs`): a read-only or confined call, whose
 * limits the account's own permission rules and hooks must not widen.
 */
function sealedCall(req: CliRequest<unknown>): boolean {
  return req.tools === "read-only" || req.tools === "confined";
}

/** Tools a read-only Claude role gets. */
export const CLAUDE_READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "Bash"];

/** The only commands a read-only role may run through `Bash`. */
export const CLAUDE_READ_ONLY_ALLOWED = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git diff *)",
  "Bash(git log *)",
  "Bash(git show *)",
  "Bash(git blame *)",
  "Bash(git status *)",
  "Bash(git ls-files *)",
  // `git check-ignore` only reads the ignore rules; it has no option that
  // writes a file or runs a program.
  "Bash(git check-ignore *)",
  // Claude Code's own check refuses a pattern that ends with `$`. `grep`
  // has no option that writes a file or runs a program, and Claude Code
  // still refuses substitutions, redirects, and paths outside the folders.
  "Bash(grep *)",
];

export const CLAUDE_WRITE_DENIED_FOR_READ_ONLY = [
  "Edit",
  "Write",
  "NotebookEdit",
  // `git diff`, `log`, and `show` write files with `--output`, and run
  // programs with `--ext-diff` or `--textconv`. A deny wins over the allows.
  "Bash(*--output*)",
  "Bash(*--ext-diff*)",
  "Bash(*--textconv*)",
];

/** The read-only Git subcommands a read-only role may run in another checkout with `git -C`. */
export const CLAUDE_READ_ONLY_GIT = [
  "diff",
  "log",
  "show",
  "blame",
  "status",
  "ls-files",
  "check-ignore",
];

/** What a read-only call may read besides its working folder. */
export interface ClaudeReadOnlyAccess {
  /**
   * The checkouts the call reads, such as its working folder and the base
   * checkout. Each gets `git -C DIR SUBCOMMAND` rules for the read-only Git
   * subcommands.
   */
  checkouts?: readonly string[];
  /** Folders the call may read through `Bash`, such as where `node_modules` links point. */
  readDirs?: readonly string[];
}

/**
 * The tool lists for a read-only call. With a scratch directory, `Write` is
 * available but allowed only under that directory: `dontAsk` denies every
 * call no allow rule covers. File-writing tools take their permission from
 * `Edit(...)` path rules (a `Write(...)` rule matches nothing), and a path
 * that starts with `//` is absolute. Checked against Claude Code 2.1.310.
 *
 * Claude Code allows read-only shell commands, such as `ls`, `cat`, `head`,
 * `grep`, `rg`, `sed -n`, `find` without `-exec` or `-delete`, and `cd`,
 * when every path they name is inside a working folder, and it checks each
 * part of a compound or piped command. So the list names no such command,
 * which keeps Claude Code's own checks for writes and program runs, except
 * `grep`, whose `$` anchor those checks refuse. Checked against Claude Code
 * 2.1.337 under `dontAsk`:
 *
 * - A path through a link that points outside the working folders, such as
 *   a linked `node_modules` folder, is denied unless a `Read(...)` rule
 *   covers the link's target, so `readDirs` gets such rules.
 * - `git -C DIR log` matches no `git log *` rule, so each checkout gets
 *   rules with its exact path. Git options before the subcommand, such as
 *   `-c`, match none of them.
 * - `cd DIR && git ...` into another folder is denied whatever the rules.
 * - A redirect or heredoc into the scratch directory with an absolute path
 *   passes the `Edit(...)` rule, but one after `cd` or into a path held in a
 *   variable is denied, and so is `mkdir`. The Write tool creates folders.
 * - An allowed run form followed by `; echo $?` is denied, even with a
 *   `Bash(echo $?)` rule, because Claude Code refuses the `$?` expansion.
 *   So no rule allows it; the Bash tool reports the exit status itself.
 * - Review runs show these forms denied as well: `cd DIR` before a read in
 *   another checkout, a `$(...)` substitution, a `for` loop, `xargs`, a
 *   process substitution, a redirect such as `2>/dev/null`, `file`, a
 *   package manager or build tool, and `node -e`. No rule allows them: each
 *   can write, run a program, or reach the network, or hides a command
 *   that could. The shared prompt rule (`READ_ONLY_TOOLS_RULE`) sends such
 *   reads to the Read, Grep, and Glob tools instead.
 */
export function claudeReadOnlyPolicy(
  scratchDir?: string,
  shellCommands: readonly string[] = [],
  access: ClaudeReadOnlyAccess = {},
): {
  tools: string[];
  allowed: string[];
  disallowed: string[];
} {
  const trim = (d: string) => d.replace(/\/+$/, "");
  // A comma would split the tool list, so such a command or path isn't allowed.
  const usable = (s: string) => s.trim() !== "" && !s.includes(",");
  const run = shellCommands.filter(usable).map((c) => `Bash(${c})`);
  const scratch = scratchDir ? trim(scratchDir) : null;
  const checkouts = [...new Set((access.checkouts ?? []).filter(usable).map(trim))].filter(
    (d) => d !== scratch,
  );
  const git = checkouts.flatMap((d) => CLAUDE_READ_ONLY_GIT.map((s) => `Bash(git -C ${d} ${s} *)`));
  const reads = (access.readDirs ?? []).filter(usable).map((d) => `Read(/${trim(d)}/**)`);
  const allowed = [...CLAUDE_READ_ONLY_ALLOWED, ...git, ...reads];
  if (!scratch) {
    return {
      tools: CLAUDE_READ_ONLY_TOOLS,
      allowed: [...allowed, ...run],
      disallowed: CLAUDE_WRITE_DENIED_FOR_READ_ONLY,
    };
  }
  return {
    tools: [...CLAUDE_READ_ONLY_TOOLS, "Write"],
    allowed: [...allowed, `Edit(/${scratch}/**)`, ...run],
    disallowed: CLAUDE_WRITE_DENIED_FOR_READ_ONLY.filter((t) => t !== "Write"),
  };
}

/** Tools a confined Claude call gets: no shell, so every read goes through a path rule. */
export const CLAUDE_CONFINED_TOOLS = ["Read", "Grep", "Glob", "Write", "Edit"];

/** Denied for a confined call besides its hidden folders. */
export const CLAUDE_CONFINED_DENIED = ["Bash", "NotebookEdit", "WebFetch", "WebSearch"];

/**
 * The tool lists for a confined call: reads and edits allowed only under
 * `cwd`, and the hidden folders denied as well. `dontAsk` denies every call
 * that no allow rule covers, and a deny wins over an allow. `Read(...)`
 * rules also apply to `Grep` and `Glob`. A path that starts with `//` is
 * absolute.
 */
export function claudeConfinedPolicy(
  cwd: string,
  hiddenDirs: readonly string[] = [],
): { tools: string[]; allowed: string[]; disallowed: string[] } {
  const rule = (dir: string) => `/${dir.replace(/\/+$/, "")}/**`;
  return {
    tools: CLAUDE_CONFINED_TOOLS,
    allowed: [`Read(${rule(cwd)})`, `Edit(${rule(cwd)})`],
    disallowed: [
      ...CLAUDE_CONFINED_DENIED,
      ...hiddenDirs.flatMap((dir) => [`Read(${rule(dir)})`, `Edit(${rule(dir)})`]),
    ],
  };
}

export interface ClaudeAdapterOptions extends CliAdapterOptions {
  /**
   * Pass `--bare`, which skips hooks, plugins, and CLAUDE.md discovery. It
   * also skips OAuth, so it works only with `ANTHROPIC_API_KEY`. Defaults to
   * true when the child's environment has that variable and false otherwise.
   */
  bare?: boolean;
  /** Permission mode for `tools: "write"`. Default `bypassPermissions`; the container is the sandbox. */
  writePermissionMode?: "acceptEdits" | "auto" | "bypassPermissions";
  /**
   * Whether Claude Code saves each session under `~/.claude/projects`.
   * Default true, which `sessionId` resumes need. False passes
   * `--no-session-persistence`, so a test leaves no transcript behind.
   */
  persistSessions?: boolean;
  /**
   * Run read-only calls without the team chat bus as the review user,
   * through the review runner, when the image has it. Off by default; the
   * engine turns it on, and each call's run decides through
   * `CliRequest.isolation` (the `reviewIsolation` setting). Calls stay as
   * the container user when the image has no review launcher, and fail
   * when it has one that doesn't work. A resumed session keeps the user it
   * started as.
   */
  reviewIsolation?: boolean;
  /** The review runner. Default: the engine's, from `reviewRunner()`. */
  reviewRunner?: ReviewRunner;
  /** The review volume and programs. Default: the image's. */
  reviewPaths?: ReviewPaths;
  /** Where calls as the review user get their access token. Default: a source of its own. */
  tokenSource?: ClaudeTokenSource;
}

/**
 * The settings that the launcher writes in the review user's
 * `settings.json` for each account, over the model settings carried from
 * the account's own file. Claude Code 2.1.316 asks to accept the bypass
 * permissions mode once per folder unless this setting is on.
 */
export const CLAUDE_REVIEW_SETTINGS = { skipDangerousModePermissionPrompt: true };

/**
 * The `RLIMIT_NPROC` of a Claude call as the review user. The kernel counts
 * every task, threads included, of the review uid across the host, so the
 * cap must hold every concurrent review call of every project container,
 * not one call. One `claude -p` call runs about 35 threads (an interactive
 * Claude Code 2.1 process shows 34), plus its tool processes: shells, git,
 * and ripgrep, which starts a thread per CPU. That is 60 to 100 tasks at
 * its peak on a 20-CPU host, so 4096 fits about 40 concurrent calls and
 * still stops a fork bomb well short of the host's limit. The launcher's
 * default of 512 would fit about five.
 */
export const CLAUDE_REVIEW_NPROC = 4096;

/** How a call runs: as the container user, or as the review user on one account. */
type CallUser = { isolated: false } | { isolated: true; account: string };

/** What the adapter learned from one stream. */
export interface ClaudeStreamSummary {
  sessionId: string | null;
  model: string | null;
  samples: UsageSample[];
  /** A `rate_limit_event` whose status was `rejected`. */
  rejected: CliLimitInfo | null;
  /** The `error` code of an API error message, such as `authentication_failed` or `rate_limit`. */
  apiError: string | null;
  apiErrorText: string | null;
  result: Record<string, unknown> | null;
  /** Lines that weren't JSON. */
  badLines: number;
  /** The text of each `tool_result` block marked `is_error`, cut to its last 300 characters. */
  toolErrors?: string[];
  /**
   * The tokens of this call's model responses in the stream, each counted
   * once, or `undefined` when the stream showed none. A call that stops
   * before its result line has only these.
   */
  streamTokens?: Required<TokenCounts>;
}

/** How many sessions' running totals an adapter keeps. */
const MAX_SESSION_TOTALS = 500;

export class ClaudeAdapter extends CliAdapter {
  readonly vendor = "claude" as const;
  private readonly claudeOptions: ClaudeAdapterOptions;
  /** The running total of each session this adapter called, by session ID. */
  private readonly sessionTotals = new Map<string, Required<TokenCounts>>();
  /** Whether each session this adapter saw runs as the review user, by session ID. */
  private readonly sessionUsers = new Map<string, boolean>();
  private readonly tokens: ClaudeTokenSource;

  constructor(options: ClaudeAdapterOptions = {}) {
    super(options);
    this.claudeOptions = options;
    this.tokens = options.tokenSource ?? new ClaudeTokenSource();
  }

  private runner(): ReviewRunner {
    return this.claudeOptions.reviewRunner ?? engineReviewRunner();
  }

  /**
   * The usage label: `options.account`, else the account id when the folder
   * the call uses is an account's (`claude/NAME`), else the email in that
   * folder's `.claude.json` (`CLAUDE_CONFIG_DIR`, else the home folder). The
   * id keeps a run on a non-default account from counting against the
   * default, which the server files an email under.
   */
  protected override accountFor(req?: CliRequest<unknown>): string {
    if (this.options.account !== undefined) return this.options.account;
    const dir = this.configDir(req);
    const id = this.accountIn(dir);
    if (id !== undefined) return id;
    return (dir ? claudeAccount(join(dir, ".claude.json")) : claudeAccount()) ?? "claude-default";
  }

  protected versionArgs(): string[] {
    return ["--version"];
  }

  /** The account folder whose settings a call reads. */
  private settingsDir(req: CliRequest<unknown>): string {
    return this.configDir(req) ?? join(homedir(), ".claude");
  }

  /**
   * The settings of a read-only or confined call as the container user. It
   * reads no user settings (`--setting-sources project,local`), so the
   * account's permission rules can't widen its tool limits and its hooks
   * don't run. It gets what a call as the review user gets instead: the
   * carried model settings (`carriedClaudeSettings`), and none of the
   * account's instructions, output style, plugins, or skills, which are
   * written for the owner's own sessions.
   */
  private sealedSettingArgs(req: CliRequest<unknown>): string[] {
    const carried = carriedClaudeSettings(this.settingsDir(req));
    return [
      "--setting-sources",
      "project,local",
      ...(Object.keys(carried).length > 0 ? ["--settings", JSON.stringify(carried)] : []),
    ];
  }

  /**
   * The effort a call runs at: the request's, else the account's for the
   * call's model (`accountClaudeEffort`), passed with `--effort`. Claude
   * Code 2.1.346 doesn't apply a top-level `effortLevel` from the user
   * settings file to Sonnet, so without the flag a Sonnet call ran at
   * medium whatever the account said, and a reviewer at medium answered
   * from its prompt without reading a file.
   */
  private effortFor(req: CliRequest<unknown>): string | undefined {
    return req.effort ?? accountClaudeEffort(this.settingsDir(req), req.model);
  }

  /**
   * The prompt a call sends: with an answer schema, it asks for the
   * `StructuredOutput` tool once instead of a JSON text answer
   * (`toolAnswerPrompt`).
   */
  private promptFor(req: CliRequest<unknown>): string {
    return req.textAnswer ? req.prompt : toolAnswerPrompt(req.prompt);
  }

  /**
   * The arguments for one call. The prompt goes on stdin. `credentials` are
   * the ones the broker gave for this call: an API key among them means
   * `--bare`.
   */
  buildArgs(
    req: CliRequest<unknown>,
    credentials: Record<string, string> = {},
    files: ClaudeCallFiles = {},
    mode: { isolated?: boolean } = {},
  ): string[] {
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    const bare =
      this.claudeOptions.bare ??
      Boolean(childEnv("vendor:claude", { ...credentials, ...this.options.env }).ANTHROPIC_API_KEY);
    if (bare) args.push("--bare");
    if (this.claudeOptions.persistSessions === false) args.push("--no-session-persistence");
    if (req.model) args.push("--model", req.model);
    const effort = this.effortFor(req);
    if (effort) args.push("--effort", effort);
    if (req.maxTurns !== undefined) args.push("--max-turns", String(req.maxTurns));
    if (req.maxBudgetUsd !== undefined) args.push("--max-budget-usd", String(req.maxBudgetUsd));
    if (req.sessionId) args.push("--resume", req.sessionId);
    if (req.systemPrompt) args.push("--append-system-prompt", req.systemPrompt);
    // A confined call reads nothing outside its working folder.
    if (req.tools !== "confined") for (const dir of req.addDirs ?? []) args.push("--add-dir", dir);
    // A prose answer gets no schema: Claude Code then answers in a message.
    if (!req.textAnswer) args.push("--json-schema", JSON.stringify(this.jsonSchemaFor(req)));
    if (mode.isolated) {
      // The review user's uid is the boundary: it can't write the checkout
      // or reach the container user's secrets, so the call gets no tool
      // lists. It never gets the team chat bus, whose socket refuses that
      // uid, or any MCP server: with bypassPermissions, an account's
      // claude.ai connectors would run without a check. It gets the same
      // tool set as a read-only call: without `--tools`, Claude Code also
      // offers web, agent, skill, and edit tools, whose definitions crowd
      // the context and which a review agent has no use for.
      const { tools } = claudeReadOnlyPolicy(req.scratchDir);
      args.push(
        "--tools",
        tools.join(","),
        "--strict-mcp-config",
        "--permission-mode",
        "bypassPermissions",
      );
      return args;
    }
    if (sealedCall(req)) args.push(...this.sealedSettingArgs(req));
    // The bus comes from the config file only: `--strict-mcp-config` keeps
    // out every other MCP server, and the token stays off the command line.
    const team =
      req.team && files.mcpConfig && req.tools !== "confined" ? teamToolNames(req.team) : [];
    if (team.length > 0)
      args.push("--mcp-config", files.mcpConfig as string, "--strict-mcp-config");
    // A read-only or confined call never gets the account's own MCP servers,
    // such as plugin and claude.ai connectors: dontAsk denies their tools,
    // but their definitions still fill most of each turn's context, and a
    // reviewer or disprover tries them. Checked against Claude Code 2.1.337.
    else if (req.tools === "read-only" || req.tools === "confined")
      args.push("--strict-mcp-config");
    if (req.tools === "confined") {
      // No team chat either: a message could carry what the folder hides.
      const policy = claudeConfinedPolicy(req.cwd, req.hiddenDirs);
      args.push(
        "--tools",
        policy.tools.join(","),
        "--allowedTools",
        policy.allowed.join(","),
        "--disallowedTools",
        policy.disallowed.join(","),
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
      );
    } else if (req.tools === "read-only") {
      const policy = claudeReadOnlyPolicy(req.scratchDir, req.shellCommands, {
        checkouts: [req.cwd, ...(req.addDirs ?? [])],
        ...(req.readDirs ? { readDirs: req.readDirs } : {}),
      });
      args.push(
        "--tools",
        policy.tools.join(","),
        "--allowedTools",
        [...policy.allowed, ...team].join(","),
        "--disallowedTools",
        policy.disallowed.join(","),
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
      );
    } else {
      if (team.length > 0) args.push("--allowedTools", team.join(","));
      args.push("--permission-mode", this.claudeOptions.writePermissionMode ?? "bypassPermissions");
    }
    return args;
  }

  protected async call<T>(req: CliRequest<T>, ctx: CallContext): Promise<CliResult<T>> {
    const user = await this.userFor(req);
    // A call that holds the review volume's scratch folder can't run as the
    // container user, which can't write there.
    if (!user.isolated) {
      refuseScratchOnVolume(this.vendor, req, ctx.role, this.claudeOptions.reviewPaths);
    }
    // A resumed session's `modelUsage` covers the whole session, so the
    // adapter needs the total from before this call to record the turn alone.
    const before = req.sessionId ? await this.totalBefore(req.sessionId, req, user) : undefined;
    const parser = new ClaudeStreamParser(this.accountFor(req), this.ceiling);
    const credentials = await credentialsFor(`vendor:${this.vendor}`, this.command);
    const cap = new InputTokenCap(req.maxInputTokens, req.signal);
    const onLine = (line: string) => {
      for (const sample of parser.push(line)) req.onUsage?.(sample);
      const read = parser.inputRead();
      cap.note(read.total, read.last);
    };
    let result: ProcessResult;
    let launcherError: string | null = null;
    if (user.isolated) {
      const isolated = await this.runIsolated(req, credentials, user.account, cap.signal, onLine);
      result = isolated;
      launcherError = isolated.launcherError;
    } else {
      // The bus's config holds the agent's token, so it goes in a file only
      // this user can read, removed when the call ends.
      const dir = req.team ? mkdtempSync(callTempPrefix("claude-mcp")) : null;
      try {
        const files: ClaudeCallFiles = {};
        if (dir && req.team) {
          files.mcpConfig = join(dir, "mcp.json");
          writeFileSync(files.mcpConfig, JSON.stringify(claudeMcpConfig(req.team)), {
            mode: 0o600,
          });
        }
        result = await runProcess({
          command: this.command,
          args: this.buildArgs(req, credentials, files),
          credentials,
          cwd: req.cwd,
          input: this.promptFor(req),
          env: this.envFor(req),
          envProfile: `vendor:${this.vendor}`,
          timeoutMs: req.timeoutMs,
          signal: cap.signal,
          onLine,
        });
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    }
    const summary = parser.summary();
    const session = summary.sessionId ?? req.sessionId;
    if (session) this.noteSessionUser(session, user.isolated);
    // A failed call spent tokens too, so the error carries what it spent.
    const spent = (error: unknown): unknown => {
      if (error instanceof AdapterError)
        error.tokens = this.turnTokens(summary, before, req) ?? summary.streamTokens;
      return error;
    };
    const failure = this.processFailure(result, req, cap);
    if (failure) throw spent(failure);
    if (launcherError !== null) {
      throw spent(
        new AdapterError(
          "claude",
          "unavailable",
          `The review launcher didn't run the Claude call: ${launcherError}`,
          { exitCode: result.exitCode, raw: result.stdout },
        ),
      );
    }
    let out: CliResult<T>;
    try {
      out = this.interpret(
        req,
        summary,
        result.stdout,
        result.stderr,
        result.exitCode,
        result.durationMs,
      );
    } catch (error) {
      throw spent(error);
    }
    return { ...out, tokens: this.turnTokens(summary, before, req) ?? out.tokens };
  }

  /**
   * The tokens of this call alone. A result's `modelUsage` covers the whole
   * session, so the adapter saves it as the session's total and subtracts
   * the total from `before`. `undefined` when the result has no
   * `modelUsage`, whose `usage` covers this call only.
   */
  private turnTokens(
    summary: ClaudeStreamSummary,
    before: Required<TokenCounts> | undefined,
    req: CliRequest<unknown>,
  ): Required<TokenCounts> | undefined {
    const res = summary.result;
    if (!res || !hasModelUsage(res)) return undefined;
    const total = claudeTokens(res, summary.model ?? req.model ?? null).tokens;
    const id = summary.sessionId ?? req.sessionId;
    if (id) {
      this.sessionTotals.delete(id);
      this.sessionTotals.set(id, total);
      if (this.sessionTotals.size > MAX_SESSION_TOTALS) {
        const oldest = this.sessionTotals.keys().next().value;
        if (oldest !== undefined) this.sessionTotals.delete(oldest);
      }
    }
    return before ? tokensSince(total, before) : total;
  }

  /**
   * Session `id`'s running total before a call that resumes it: the total
   * this adapter last saw, or, after an engine restart, the total of the
   * session's transcript in the call's config folder.
   */
  private async totalBefore(
    id: string,
    req: CliRequest<unknown>,
    user: CallUser,
  ): Promise<Required<TokenCounts> | undefined> {
    const known = this.sessionTotals.get(id);
    if (known) return known;
    if (user.isolated) {
      // The review user's transcripts are mode 0600: only the launcher reads them.
      const usage = await this.runner().sessionUsage(user.account, id);
      return usage.ok ? claudeUsageTotals(usage.lines) : undefined;
    }
    return claudeTranscriptTotals(sessionTranscriptFiles(this.projectsDir(req), id));
  }

  /** The `projects` folder of the container user's Claude folder for a call. */
  private projectsDir(req: CliRequest<unknown>): string {
    return join(this.configDir(req) ?? join(homedir(), ".claude"), "projects");
  }

  /** Records which user session `id` runs as, so a resume keeps it. */
  private noteSessionUser(id: string, isolated: boolean): void {
    this.sessionUsers.delete(id);
    this.sessionUsers.set(id, isolated);
    if (this.sessionUsers.size > MAX_SESSION_TOTALS) {
      const oldest = this.sessionUsers.keys().next().value;
      if (oldest !== undefined) this.sessionUsers.delete(oldest);
    }
  }

  /**
   * Which user runs a call. A resumed session keeps the user it started
   * as. Otherwise, with `reviewIsolation` on, a read-only call without the
   * team chat bus runs as the review user when the launcher works, as the
   * container user on an image without the launcher, and not at all when
   * the image has a launcher that fails: review calls must not fall back
   * to the container user there. After an engine restart, a session whose
   * transcript is in the container user's account folder started as that
   * user. Fixers, confined calls, and calls with the bus always run as the
   * container user: they write folders the review user can't write, must
   * not read folders that the review user can read, or talk to a socket
   * that refuses the review user.
   *
   * The run's isolation (`req.isolation`) decides a fresh call: a
   * `container-user` run's calls stay the container user, and a
   * `review-user` run's eligible calls run as the review user or fail.
   */
  private async userFor(req: CliRequest<unknown>): Promise<CallUser> {
    const id = req.sessionId;
    const pinned = id !== undefined ? this.sessionUsers.get(id) : undefined;
    if (pinned === false) return { isolated: false };
    const required = req.isolation === "review-user";
    if (pinned === undefined) {
      const eligible = req.tools === "read-only" && req.team === undefined;
      if (!eligible || req.isolation === "container-user") return { isolated: false };
      if (!this.claudeOptions.reviewIsolation) {
        if (!required) return { isolated: false };
        throw new AdapterError(
          "claude",
          "unavailable",
          "The call's run runs review roles as the review user, and this Claude adapter has no review isolation.",
        );
      }
    }
    const status = await this.runner().probe();
    if (!status.available) {
      if (
        pinned === undefined &&
        !required &&
        (status.kind === "off" || status.kind === "missing")
      ) {
        return { isolated: false };
      }
      throw new AdapterError(
        "claude",
        "unavailable",
        pinned
          ? `Session ${String(id)} runs as the review user, which can't run calls now: ${status.reason}`
          : `Review calls on this image run as the review user, which can't run calls now: ${status.reason}`,
      );
    }
    if (pinned === undefined && id !== undefined) {
      if (sessionTranscriptFiles(this.projectsDir(req), id).length > 0) return { isolated: false };
    }
    const account = this.accountIdFor(req);
    if (account === undefined || !account.startsWith("claude/")) {
      throw new AdapterError(
        "claude",
        "auth",
        "A Claude call as the review user needs an account, but this call's folder isn't an account's. Switch to account folders with \"aio accounts mode accounts\", or turn review isolation off.",
      );
    }
    return { isolated: true, account: account.slice("claude/".length) };
  }

  /**
   * Runs one call as the review user through the review runner. The
   * credential is a broker API key when there is one, else the account's
   * access token (see `claude-token.ts`); it travels only in the
   * launcher's request.
   */
  private async runIsolated(
    req: CliRequest<unknown>,
    credentials: Record<string, string>,
    account: string,
    signal: AbortSignal | undefined,
    onLine: (line: string) => void,
  ) {
    const env = childEnv(`vendor:${this.vendor}`, { ...credentials, ...this.envFor(req) });
    const apiKey = env.ANTHROPIC_API_KEY;
    let secrets: CallSecrets;
    if (apiKey) {
      secrets = { apiKey };
    } else {
      const dir = req.accountFolder;
      if (dir === undefined) {
        throw new AdapterError(
          "claude",
          "auth",
          `The Claude account claude/${account} has no folder in this container.`,
        );
      }
      secrets = {
        oauthToken: await this.tokens.accessToken({
          dir,
          account,
          callMs: req.timeoutMs,
          setupToken: () => credentialNamed(setupTokenName(account), this.command),
        }),
      };
    }
    // The launcher refuses a request with a variable outside its allowlist,
    // so only those go.
    const allowed: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
      if (value !== undefined && isAllowedEnvName(name, "claude")) allowed[name] = value;
    }
    return this.runner().call({
      kind: "claude",
      argv: this.buildArgs(req, credentials, {}, { isolated: true }),
      cwd: realPath(req.cwd),
      account,
      env: allowed,
      secrets,
      vendorFiles: {
        "settings.json": this.reviewSettings(req),
        // No instructions: the account's are written for the owner's own
        // sessions. The empty file replaces any that an earlier engine wrote.
        "CLAUDE.md": "",
      },
      input: this.promptFor(req),
      nproc: CLAUDE_REVIEW_NPROC,
      timeoutMs: req.timeoutMs,
      ...(signal ? { signal } : {}),
      onLine,
    });
  }

  /**
   * The review user's `settings.json` for one call: the model settings in
   * the account's own `settings.json` (see `carriedClaudeSettings`), so the
   * call runs at the effort and model it would run at as the container
   * user, then `CLAUDE_REVIEW_SETTINGS`, which win. The account's file is
   * the one a call as the container user reads: the call's
   * `CLAUDE_CONFIG_DIR`, else `~/.claude`.
   */
  private reviewSettings(req: CliRequest<unknown>): string {
    const dir = this.configDir(req) ?? join(homedir(), ".claude");
    const settings = { ...carriedClaudeSettings(dir), ...CLAUDE_REVIEW_SETTINGS };
    return `${JSON.stringify(settings, null, 2)}\n`;
  }

  /** Builds the result or the error from a finished stream. Exposed for fixture tests. */
  interpret<T>(
    req: CliRequest<T>,
    summary: ClaudeStreamSummary,
    stdout: string,
    stderr: string,
    exitCode: number | null,
    durationMs: number,
  ): CliResult<T> {
    const res = summary.result;
    const sessionId = summary.sessionId;
    const resultText = typeof res?.result === "string" ? res.result : "";
    const failed =
      !res || res.is_error === true || (res.subtype !== undefined && res.subtype !== "success");

    if (failed) {
      const errors = Array.isArray(res?.errors) ? (res.errors as unknown[]).join("; ") : "";
      const text = [summary.apiErrorText, resultText, errors, stderr].filter(Boolean).join("\n");
      // Limits come from the CLI's own error channels: the rate-limit event,
      // an API error, the error list, stderr, and the result text only when
      // the CLI marked it an error. A failed turn's text is the model's.
      const errorText = [
        summary.apiError ? summary.apiErrorText : null,
        res?.is_error === true ? resultText : null,
        errors,
        stderr,
      ]
        .filter(Boolean)
        .join("\n");
      const limit =
        summary.rejected ??
        (summary.apiError && /rate_limit|overage|usage/i.test(summary.apiError)
          ? (detectLimitInText(errorText, this.now()) ?? {
              kind: "rate_limit" as const,
              resetAt: null,
              message: errorText.slice(0, 300),
            })
          : detectLimitInText(errorText, this.now()));
      if (limit) {
        throw new AdapterError(
          "claude",
          "limit",
          limit.message || "Claude reported a usage limit.",
          {
            limit,
            exitCode,
            raw: stdout,
            sessionId,
          },
        );
      }
      // A call that reached its turn cap stopped before it answered, which
      // the engine records and retries as a call that hit a limit.
      if (res?.subtype === "error_max_turns" || res?.terminal_reason === "max_turns") {
        const cap = req.maxTurns !== undefined ? `its turn cap of ${req.maxTurns}` : "its turn cap";
        throw new AdapterError(
          "claude",
          "turn_limit",
          `The Claude call stopped at ${cap} (error_max_turns) before it answered.`,
          { exitCode, raw: stdout, sessionId },
        );
      }
      // Sign-in failures come from the same channels; a failed turn's text is
      // the model's, and a review of auth code says "401 Unauthorized" there.
      const auth = summary.apiError === "authentication_failed" || AUTH_PATTERN.test(errorText);
      const reason = res
        ? `${String(res.subtype)} (${String(res.terminal_reason ?? "unknown")})${text ? `: ${tail(text)}` : ""}`
        : `no result line; exit code ${String(exitCode)}${text ? `: ${tail(text)}` : ""}`;
      throw new AdapterError(
        "claude",
        auth ? "auth" : "process",
        `The Claude call failed: ${reason}`,
        {
          exitCode,
          raw: stdout,
          sessionId,
        },
      );
    }

    const output = req.textAnswer
      ? parseStructured("claude", req.outputSchema, resultText, stdout, sessionId)
      : res.structured_output !== undefined && res.structured_output !== null
        ? parseStructured("claude", req.outputSchema, res.structured_output, stdout, sessionId)
        : parseStructuredText("claude", req.outputSchema, resultText, stdout, sessionId);

    const { tokens, model } = claudeTokens(res, summary.model ?? req.model ?? null);
    return {
      output,
      sessionId,
      model,
      usage: summary.samples,
      tokens,
      costUsd: typeof res.total_cost_usd === "number" ? res.total_cost_usd : undefined,
      premiumRequests: 0,
      raw: stdout,
      durationMs,
      ...(summary.toolErrors?.length ? { toolErrors: summary.toolErrors } : {}),
    };
  }

  detectLimit(error: unknown): CliLimitInfo | null {
    return limitFromError(error, this.now());
  }
}

/** Reads `stream-json` lines one at a time. */
export class ClaudeStreamParser {
  private sessionId: string | null = null;
  private model: string | null = null;
  private readonly samples: UsageSample[] = [];
  private rejected: CliLimitInfo | null = null;
  private apiError: string | null = null;
  private apiErrorText: string | null = null;
  private result: Record<string, unknown> | null = null;
  private badLines = 0;
  private readonly toolErrors: string[] = [];
  /** Each model response's tokens, by message ID. */
  private readonly responses = new Map<string, Required<TokenCounts>>();

  constructor(
    private readonly account: string,
    private readonly ceiling: UsageSample["ceiling"],
  ) {}

  /** Consumes one line and returns the usage samples it carried. */
  push(line: string): UsageSample[] {
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
      event = parsed as Record<string, unknown>;
    } catch {
      this.badLines += 1;
      return [];
    }
    if (typeof event.session_id === "string" && !this.sessionId) this.sessionId = event.session_id;

    switch (event.type) {
      case "system":
        if (event.subtype === "init") {
          if (typeof event.session_id === "string") this.sessionId = event.session_id;
          if (typeof event.model === "string") this.model = event.model;
        }
        return [];
      case "assistant": {
        const message = event.message as Record<string, unknown> | undefined;
        if (typeof message?.model === "string" && message.model !== "<synthetic>")
          this.model = message.model;
        if (message) noteResponse(this.responses, message);
        if (typeof event.error === "string") {
          this.apiError = event.error;
          this.apiErrorText = assistantText(message);
        }
        return [];
      }
      case "user":
        this.collectToolErrors(event.message);
        return [];
      case "rate_limit_event":
        return this.rateLimit(event.rate_limit_info);
      case "result":
        this.result = event;
        if (typeof event.session_id === "string") this.sessionId = event.session_id;
        return [];
      default:
        return [];
    }
  }

  /** The input tokens of the responses so far, and of the last one to arrive. */
  inputRead(): { total: number; last: number } {
    let total = 0;
    let last = 0;
    for (const counts of this.responses.values()) {
      total += counts.input;
      last = counts.input;
    }
    return { total, last };
  }

  summary(): ClaudeStreamSummary {
    return {
      sessionId: this.sessionId,
      model: this.model,
      samples: [...this.samples],
      rejected: this.rejected,
      apiError: this.apiError,
      apiErrorText: this.apiErrorText,
      result: this.result,
      badLines: this.badLines,
      toolErrors: [...this.toolErrors],
      ...(this.responses.size > 0 ? { streamTokens: sumCounts(this.responses.values()) } : {}),
    };
  }

  private collectToolErrors(message: unknown): void {
    const content = (message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const part of content as unknown[]) {
      if (!part || typeof part !== "object") continue;
      const block = part as Record<string, unknown>;
      if (block.type !== "tool_result" || block.is_error !== true) continue;
      const text = toolResultText(block.content).trim();
      this.toolErrors.push(text.length > 300 ? text.slice(-300) : text || "A tool failed.");
    }
  }

  private rateLimit(info: unknown): UsageSample[] {
    if (info === null || typeof info !== "object") return [];
    const data = info as Record<string, unknown>;
    const out: UsageSample[] = [];
    const windows = data.unifiedWindows as Record<string, Record<string, unknown>> | undefined;
    const seen = new Set<UsageWindow>();
    if (windows && typeof windows === "object") {
      for (const [name, value] of Object.entries(windows)) {
        const window = CLAUDE_WINDOWS[name];
        if (!window || typeof value?.utilization !== "number") continue;
        seen.add(window);
        out.push(this.sample(window, value.utilization, epochToIso(value.resetsAt)));
      }
    }
    // Older CLIs report one window at the top level.
    const topWindow =
      typeof data.rateLimitType === "string" ? CLAUDE_WINDOWS[data.rateLimitType] : undefined;
    if (topWindow && !seen.has(topWindow) && typeof data.utilization === "number") {
      out.push(this.sample(topWindow, data.utilization, epochToIso(data.resetsAt)));
    }
    if (data.status === "rejected") {
      this.rejected = {
        kind: "usage_limit",
        resetAt: epochToIso(data.resetsAt),
        message: `Claude rejected the call: the ${String(data.rateLimitType ?? "usage")} limit is reached.`,
      };
    }
    this.samples.push(...out);
    return out;
  }

  private sample(window: UsageWindow, utilization: number, resetAt: string | null): UsageSample {
    return {
      vendor: "claude",
      account: this.account,
      window,
      utilization: Math.max(0, utilization),
      spendUsd: null,
      ceiling: this.ceiling,
      resetAt,
      sampleSource: "rate_limit_event",
    };
  }
}

const CLAUDE_WINDOWS: Record<string, UsageWindow | undefined> = {
  five_hour: "5h",
  seven_day: "7d",
};

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) =>
      part && typeof part === "object" && "text" in part ? String(part.text) : "",
    )
    .filter(Boolean)
    .join("\n");
}

function assistantText(message: Record<string, unknown> | undefined): string | null {
  const content = message?.content;
  if (!Array.isArray(content)) return null;
  const texts = content
    .map((part: unknown) =>
      part && typeof part === "object" && "text" in part ? String(part.text) : "",
    )
    .filter(Boolean);
  return texts.length ? texts.join("\n") : null;
}

/**
 * Totals tokens across `modelUsage`, which covers every model the call used,
 * subagents included. Input counts cache reads and writes, since they count
 * against the plan's limits too, and the breakdown keeps each kind apart,
 * since a cache read counts far less than fresh input.
 */
export function claudeTokens(
  result: Record<string, unknown>,
  fallbackModel: string | null,
): { tokens: Required<TokenCounts>; model: string | null } {
  const usageByModel = result.modelUsage as Record<string, Record<string, unknown>> | undefined;
  let fresh = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let output = 0;
  let model = fallbackModel;
  let topCost = -1;
  if (usageByModel && typeof usageByModel === "object" && Object.keys(usageByModel).length > 0) {
    for (const [name, u] of Object.entries(usageByModel)) {
      fresh += num(u.inputTokens);
      cacheRead += num(u.cacheReadInputTokens);
      cacheWrite += num(u.cacheCreationInputTokens);
      output += num(u.outputTokens);
      if (num(u.costUSD) > topCost) {
        topCost = num(u.costUSD);
        model = name;
      }
    }
  } else {
    const u = (result.usage ?? {}) as Record<string, unknown>;
    fresh = num(u.input_tokens);
    cacheRead = num(u.cache_read_input_tokens);
    cacheWrite = num(u.cache_creation_input_tokens);
    output = num(u.output_tokens);
  }
  return {
    tokens: { input: fresh + cacheWrite + cacheRead, output, fresh, cacheWrite, cacheRead },
    model,
  };
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Whether a result line carries `modelUsage`, the session's running total. */
function hasModelUsage(result: Record<string, unknown>): boolean {
  const usage = result.modelUsage;
  return usage !== null && typeof usage === "object" && Object.keys(usage).length > 0;
}

/** The change from `before` to `total`, never below zero. */
export function tokensSince(
  total: Required<TokenCounts>,
  before: Required<TokenCounts>,
): Required<TokenCounts> {
  const since = (key: keyof TokenCounts) => Math.max(0, total[key] - before[key]);
  return {
    input: since("input"),
    output: since("output"),
    fresh: since("fresh"),
    cacheWrite: since("cacheWrite"),
    cacheRead: since("cacheRead"),
  };
}

function names(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/**
 * The transcripts of session `id` under a Claude Code `projects` folder: its
 * `ID.jsonl` file in any working directory folder, and its subagents'.
 */
export function sessionTranscriptFiles(projects: string, id: string): string[] {
  const files: string[] = [];
  for (const folder of names(projects)) {
    const dir = join(projects, folder);
    if (!names(dir).includes(`${id}.jsonl`)) continue;
    files.push(join(dir, `${id}.jsonl`));
    const subagents = join(dir, id, "subagents");
    for (const name of names(subagents)) {
      if (name.endsWith(".jsonl")) files.push(join(subagents, name));
    }
  }
  return files;
}

/**
 * The tokens that `files` record, each model response counted once by its
 * message ID, or `undefined` when they record none. Claude Code writes a
 * line for each content block of a response, each with the response's usage.
 */
export function claudeTranscriptTotals(
  files: readonly string[],
): Required<TokenCounts> | undefined {
  const lines: string[] = [];
  for (const file of files) {
    try {
      lines.push(...readFileSync(file, "utf8").split("\n"));
    } catch {
      continue;
    }
  }
  return claudeUsageTotals(lines);
}

/**
 * The tokens that transcript `lines` record, each model response counted
 * once by its message ID, or `undefined` when they record none. Takes the
 * lines of transcript files or the launcher's `session-usage` lines.
 */
export function claudeUsageTotals(lines: Iterable<string>): Required<TokenCounts> | undefined {
  const responses = new Map<string, Required<TokenCounts>>();
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const message = entry.message as Record<string, unknown> | undefined;
    if (entry.type === "assistant" && message) noteResponse(responses, message);
  }
  return responses.size === 0 ? undefined : sumCounts(responses.values());
}

/** `path` with every link resolved, or `path` itself when it can't be resolved. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Notes the tokens of one assistant `message` in `responses`, by its ID.
 * Claude Code repeats a response's usage on each of its content blocks, so
 * a response counts once; `<synthetic>` messages spent nothing.
 */
function noteResponse(
  responses: Map<string, Required<TokenCounts>>,
  message: Record<string, unknown>,
): void {
  const usage = message.usage as Record<string, unknown> | undefined;
  if (!usage || message.model === "<synthetic>" || typeof message.id !== "string") return;
  const fresh = num(usage.input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  const counts = {
    input: fresh + cacheWrite + cacheRead,
    output: num(usage.output_tokens),
    fresh,
    cacheWrite,
    cacheRead,
  };
  // Lines of one response can differ while it streams: keep the largest.
  const seen = responses.get(message.id);
  responses.set(message.id, seen && seen.output > counts.output ? seen : counts);
}

function sumCounts(counts: Iterable<Required<TokenCounts>>): Required<TokenCounts> {
  const total = { input: 0, output: 0, fresh: 0, cacheWrite: 0, cacheRead: 0 };
  for (const c of counts) {
    for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += c[key];
  }
  return total;
}

const lastAccount = new Map<string, string>();

/**
 * The signed-in account's email from `file`, by default `~/.claude.json`,
 * or `null`. With `CLAUDE_CONFIG_DIR` set, Claude Code keeps the file in
 * that folder instead. Every
 * running `claude` rewrites that file, so a read can catch it half written;
 * a read that fails returns the last email this file gave, which keeps one
 * account's usage samples from splitting under a fallback name.
 */
export function claudeAccount(file = join(homedir(), ".claude.json")): string | null {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as {
      oauthAccount?: { emailAddress?: unknown };
    };
    const email = data.oauthAccount?.emailAddress;
    if (typeof email === "string" && email.length > 0) {
      lastAccount.set(file, email);
      return email;
    }
    return lastAccount.get(file) ?? null;
  } catch {
    return lastAccount.get(file) ?? null;
  }
}
