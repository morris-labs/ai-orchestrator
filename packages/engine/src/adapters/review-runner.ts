// The isolated run path: runs a vendor CLI call or an untrusted command as
// the review user, `aio-review`, through the review launcher.
//
// The engine runs `sudo -n -u aio-review /usr/local/libexec/aio-review-run
// MODE`, and the image's sudo rule allows exactly that (see "The review
// launcher" in docs/architecture.md and `src/review-run/launcher.ts`). For a
// `call`, the engine writes one JSON request line on the launcher's
// standard input, then the program's own input, and streams the program's
// output back through `superviseProcess`, as `runProcess` does.
//
// The engine can signal `sudo`, whose real uid is the engine's, but not the
// review user's processes. So a stop sends SIGTERM to `sudo`, which relays
// it to the launcher; the second stage runs the launcher's `kill CALL_ID`,
// then kills `sudo` if it still runs. The launcher runs under a
// parent-death signal, so it stops its program when `sudo` dies.
//
// Secrets travel only in the request line on standard input. The command
// line and the environment of `sudo` are fixed and hold none, and the
// result's output and errors have every secret value replaced, in case a
// program or an error message repeats one.
import type { ReviewLauncherProbe } from "@aio/contracts";
import { existsSync } from "node:fs";
import { z } from "zod";
import { ulid } from "../build/ids.js";
import { runningEngineVersion } from "../main/version.js";
import { LAUNCHER_FAILED } from "../review-run/launcher.js";
import { REVIEW_LAUNCHER, REVIEW_USER } from "../review-run/paths.js";
import type { CallKind, CallSecrets } from "../review-run/request.js";
import {
  signalTree,
  superviseProcess,
  type ProcessResult,
  type RunProcessOptions,
} from "./process.js";

export type { CallKind, CallSecrets } from "../review-run/request.js";
export { LAUNCHER_FAILED } from "../review-run/launcher.js";

/** The `sudo` the image pins. */
export const SUDO = "/usr/bin/sudo";

/** The time limit of `probe`, `kill`, `reap`, `cleanup`, and the other short modes. */
const MODE_TIMEOUT_MS = 30_000;

/** The time limit of `clone`, which checks out a whole tree. */
const CLONE_TIMEOUT_MS = 10 * 60_000;

/** The longest time limit the launcher accepts, and the one it gets for a call without one. */
const MAX_LAUNCHER_TIMEOUT_MS = 86_400_000;

/**
 * How much longer the launcher's own time limit runs than the engine's, so
 * the engine's limit fires first and the result says `timedOut`.
 */
const LAUNCHER_TIMEOUT_MARGIN_MS = 60_000;

/** The environment of `sudo`. Its rule resets the environment anyway. */
const SUDO_ENV = Object.freeze({ PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" });

/** What replaces a secret value in output and errors. */
export const REDACTED = "[redacted]";

/** A secret value shorter than this isn't replaced: it would match ordinary text. */
const MIN_SECRET_LENGTH = 8;

export interface ReviewRunnerOptions {
  /**
   * False turns isolation off: `probe()` reports `off` and runs nothing.
   * Tests and hand-started engines use it; the `reviewIsolation` setting
   * decides per run instead. Default true.
   */
  enabled?: boolean;
  /** The `sudo` program. Default `/usr/bin/sudo`. */
  sudo?: string;
  /** The launcher that the sudo rule names. Default `/usr/local/libexec/aio-review-run`. */
  launcher?: string;
  /** The review user. Default `aio-review`. */
  user?: string;
  /** The engine identity the launcher must report. Default: this engine's. */
  engineVersion?: string;
}

/** Whether calls can run isolated, from `probe()`. */
export type ReviewIsolationStatus =
  | {
      available: true;
      /** The engine identity the launcher reported. */
      engine: string;
      /** The review user's uid. */
      reviewUid: number;
    }
  | {
      available: false;
      /**
       * - `off`: the engine was told not to isolate.
       * - `missing`: the launcher isn't installed, as in an older image.
       * - `refused`: sudo or the launcher refused, or the launcher failed.
       * - `mismatch`: the launcher belongs to another engine build.
       */
      kind: "off" | "missing" | "refused" | "mismatch";
      reason: string;
    };

const SessionLogEntrySchema = z.discriminatedUnion("vendor", [
  z.object({
    vendor: z.literal("claude"),
    account: z.string(),
    folder: z.string(),
    mtimeMs: z.number(),
    sessions: z.array(z.object({ id: z.string(), mtimeMs: z.number() })),
  }),
  z.object({
    vendor: z.literal("codex"),
    account: z.string(),
    file: z.string(),
    cwd: z.string().nullable(),
    mtimeMs: z.number(),
  }),
]);

/**
 * One line of the launcher's `session-logs`: a Claude project folder, named
 * after the calls' working folder, with its sessions, or a Codex rollout,
 * with the working folder its first line names (`null` when it names
 * none). `file` is the rollout's path under the account's `sessions`
 * folder. Times are in milliseconds.
 */
export type SessionLogEntry = z.infer<typeof SessionLogEntrySchema>;

/** The result of `probe`'s sibling modes: `kill`, `reap`, and `cleanup`. */
export type LauncherModeResult = { ok: true } | { ok: false; error: string };

export interface IsolatedCallOptions extends Pick<
  RunProcessOptions,
  "cwd" | "timeoutMs" | "signal" | "onLine" | "killGraceMs" | "exitDrainMs"
> {
  /** `claude` and `codex` run the image's CLI; `command` runs `argv[0]`. */
  kind: CallKind;
  /** The CLI's arguments, or the command with its program first. */
  argv: string[];
  /** The account folder's name, such as `personal`; required for `claude` and `codex`. */
  account?: string;
  /** Variables for the program; the launcher allows only its list. */
  env?: Record<string, string>;
  /** The call's credential. Only the request line on standard input carries it. */
  secrets?: CallSecrets;
  /** Files the launcher writes into the call's own folder. */
  files?: Record<string, string>;
  /** Configuration the launcher writes into the account's vendor folder. */
  vendorFiles?: Record<string, string>;
  /** The program's standard input. */
  input?: string;
  /** The `RLIMIT_NPROC` of the call. Default: the launcher's, 512. */
  nproc?: number;
  /** The call's ULID. Default: a new one. */
  callId?: string;
}

export interface IsolatedProcessResult extends ProcessResult {
  /** The call's ULID, which `kill()` takes. */
  callId: string;
  /**
   * Set when sudo or the launcher failed or refused the call, so the
   * program didn't run or didn't finish: exit 125 with an
   * `aio-review-run: ` line, or sudo's own refusal. `null` when the exit
   * code is the program's.
   */
  launcherError: string | null;
}

/** Runs review work as the review user through the launcher. */
export class ReviewRunner {
  private readonly enabled: boolean;
  private readonly sudo: string;
  private readonly launcher: string;
  private readonly user: string;
  private readonly engineVersion: string;
  private probed: Promise<ReviewIsolationStatus> | null = null;

  constructor(opts: ReviewRunnerOptions = {}) {
    this.enabled = opts.enabled ?? true;
    this.sudo = opts.sudo ?? SUDO;
    this.launcher = opts.launcher ?? REVIEW_LAUNCHER;
    this.user = opts.user ?? REVIEW_USER;
    this.engineVersion = opts.engineVersion ?? runningEngineVersion();
  }

  /**
   * Whether calls can run isolated. Runs the launcher's `probe` the first
   * time and returns the same answer after that.
   */
  probe(): Promise<ReviewIsolationStatus> {
    this.probed ??= this.runProbe();
    return this.probed;
  }

  /**
   * What the engine does at startup: probes, and when isolation is
   * available, runs `reap`. Only the engine starts the review user's
   * processes, so at startup none of them can belong to a live call.
   */
  async start(): Promise<{ isolation: ReviewIsolationStatus; reap: LauncherModeResult | null }> {
    const isolation = await this.probe();
    const reap = isolation.available ? await this.reap() : null;
    return { isolation, reap };
  }

  /**
   * Runs one call as the review user. Never rejects; inspect the result.
   * Cancel and the time limit stop the call through `sudo` and the
   * launcher's `kill`. The caller checks `probe()` first.
   */
  async call(opts: IsolatedCallOptions): Promise<IsolatedProcessResult> {
    const callId = opts.callId ?? ulid();
    const secrets = opts.secrets ?? {};
    const redact = redactor(secretValues(secrets));
    const request: Record<string, unknown> = {
      v: 1,
      callId,
      kind: opts.kind,
      argv: opts.argv,
      cwd: opts.cwd,
      env: opts.env ?? {},
      secrets,
      files: opts.files ?? {},
      vendorFiles: opts.vendorFiles ?? {},
      timeoutMs: launcherTimeout(opts.timeoutMs),
    };
    if (opts.kind !== "command" && opts.account !== undefined) {
      request.account = `${opts.kind}/${opts.account}`;
    }
    if (opts.nproc !== undefined) request.nproc = opts.nproc;
    const input = Buffer.concat([
      Buffer.from(`${JSON.stringify(request)}\n`, "utf8"),
      Buffer.from(opts.input ?? "", "utf8"),
    ]);
    const grace = opts.killGraceMs ?? 3000;
    const onLine = opts.onLine;
    const result = await superviseProcess(
      {
        // The launcher checks the request's folder and changes to it as the
        // review user; sudo itself starts from a folder every user can reach.
        cwd: "/",
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        ...(onLine ? { onLine: (line: string) => onLine(redact(line)) } : {}),
        killGraceMs: grace,
        ...(opts.exitDrainMs !== undefined ? { exitDrainMs: opts.exitDrainMs } : {}),
      },
      {
        command: this.sudo,
        args: this.argv("call"),
        env: { ...SUDO_ENV },
        input,
        // sudo relays SIGTERM to the launcher, which relays it to the program's group.
        terminate: (pid, alive) => signalTree(pid, "SIGTERM", alive),
        forceKill: async (pid, _alive, leaderExit) => {
          await this.kill(callId);
          await Promise.race([leaderExit, delay(grace)]);
          // sudo leads its own group; the launcher dies with it by its parent-death signal.
          signalTree(pid, "SIGKILL", false);
        },
      },
    );
    const stderr = redact(result.stderr);
    const failure = launcherFailure(result.exitCode, stderr, result.spawnError);
    return {
      ...result,
      stdout: redact(result.stdout),
      stderr,
      callId,
      launcherError: failure,
    };
  }

  /** Sends SIGKILL to the process group of call `callId`. Never rejects. */
  kill(callId: string): Promise<LauncherModeResult> {
    return this.runMode(["kill", callId]);
  }

  /** Kills every process of the review user and clears call leftovers. Never rejects. */
  reap(): Promise<LauncherModeResult> {
    return this.runMode(["reap"]);
  }

  /**
   * Removes `paths`: run folders or paths inside them, Claude project
   * folders and session logs, and Codex rollouts on the review volume. The
   * launcher refuses them all when one is none of these or goes through a
   * link. Never rejects.
   */
  cleanup(...paths: string[]): Promise<LauncherModeResult> {
    return this.runMode(["cleanup", ...paths]);
  }

  /**
   * The review user's session logs: each Claude project folder with its
   * sessions, and each Codex rollout with its working folder, with when
   * each last changed. The Claude folders are mode 0700, so only the
   * launcher can list them. Lines that don't have the expected shape are
   * left out. Never rejects.
   */
  async sessionLogs(): Promise<
    { ok: true; entries: SessionLogEntry[] } | { ok: false; error: string }
  > {
    const result = await this.runRaw(["session-logs"]);
    const error = modeFailure("session-logs", result);
    if (error !== null) return { ok: false, error };
    const entries: SessionLogEntry[] = [];
    for (const line of result.stdout.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = SessionLogEntrySchema.safeParse(JSON.parse(line));
        if (parsed.success) entries.push(parsed.data);
      } catch {
        // Not a JSON line.
      }
    }
    return { ok: true, entries };
  }

  /**
   * The usage lines of Claude session `sessionId` in the review user's
   * folder of account `account` (a name, such as `personal`): one JSON line
   * per response with its message ID, model, and token counts, which
   * `claudeTranscriptTotals` reads. The transcripts are mode 0600, so only
   * the launcher can read them. Never rejects.
   */
  async sessionUsage(
    account: string,
    sessionId: string,
  ): Promise<{ ok: true; lines: string[] } | { ok: false; error: string }> {
    const mode = ["session-usage", "claude", account, sessionId];
    const result = await this.runRaw(mode);
    const error = modeFailure("session-usage", result);
    if (error !== null) return { ok: false, error };
    return { ok: true, lines: result.stdout.split("\n").filter((l) => l.trim() !== "") };
  }

  /**
   * Makes a checkout at `dest`, under the review user's runs folder, that
   * the review user owns: a shared clone of the repository whose Git folder
   * is `gitDir`, at `commit`, with `HEAD` at `head`. On failure the launcher
   * removes what it made, and the error ends with git's last lines. Never
   * rejects.
   */
  async clone(
    gitDir: string,
    commit: string,
    head: string,
    dest: string,
  ): Promise<LauncherModeResult> {
    const result = await this.runRaw(["clone", gitDir, commit, head, dest], CLONE_TIMEOUT_MS);
    const error = modeFailure("clone", result);
    if (error === null) return { ok: true };
    if (error.startsWith("aio-review-run: ") || error.startsWith("sudo")) {
      return { ok: false, error };
    }
    const tail = result.stderr.trim().split("\n").slice(-5).join(" ").slice(-600);
    return { ok: false, error: tail === "" ? error : `${error} ${tail}` };
  }

  private argv(...mode: string[]): string[] {
    return ["-n", "-u", this.user, this.launcher, ...mode];
  }

  private async runRaw(mode: string[], timeoutMs = MODE_TIMEOUT_MS): Promise<ProcessResult> {
    return superviseProcess(
      { cwd: "/", timeoutMs, killGraceMs: 1000 },
      { command: this.sudo, args: this.argv(...mode), env: { ...SUDO_ENV } },
    );
  }

  private async runMode(mode: string[]): Promise<LauncherModeResult> {
    const result = await this.runRaw(mode);
    const error = modeFailure(mode[0] as string, result);
    return error === null ? { ok: true } : { ok: false, error };
  }

  private async runProbe(): Promise<ReviewIsolationStatus> {
    if (!this.enabled) {
      return { available: false, kind: "off", reason: "Review isolation is off." };
    }
    if (!existsSync(this.launcher)) {
      return {
        available: false,
        kind: "missing",
        reason: `The review launcher ${this.launcher} isn't installed; the image predates review isolation.`,
      };
    }
    const result = await this.runRaw(["probe"]);
    const error = modeFailure("probe", result);
    if (error !== null) return { available: false, kind: "refused", reason: error };
    const line = result.stdout.trim().split("\n").pop() ?? "";
    let probe: Record<string, unknown>;
    try {
      probe = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return {
        available: false,
        kind: "refused",
        reason: "The review launcher's probe printed no JSON line.",
      };
    }
    const modes = Array.isArray(probe.modes) ? probe.modes : [];
    if (
      probe.v !== 1 ||
      probe.launcher !== "aio-review-run" ||
      typeof probe.engine !== "string" ||
      typeof probe.uid !== "number" ||
      !["call", "kill", "reap", "cleanup"].every((m) => modes.includes(m))
    ) {
      return {
        available: false,
        kind: "refused",
        reason: "The review launcher's probe line doesn't have the expected fields.",
      };
    }
    if (probe.engine !== this.engineVersion) {
      return {
        available: false,
        kind: "mismatch",
        reason: `The review launcher runs engine ${probe.engine}, but this engine is ${this.engineVersion}; rebuild the image.`,
      };
    }
    return { available: true, engine: probe.engine, reviewUid: probe.uid };
  }
}

/** The error of a failed launcher mode, or `null` when it succeeded. */
function modeFailure(mode: string, result: ProcessResult): string | null {
  if (result.spawnError) {
    return `sudo couldn't start: ${result.spawnError.code ?? result.spawnError.message}`;
  }
  if (result.timedOut) return `The review launcher's ${mode} ran past its time limit.`;
  if (result.exitCode === 0) return null;
  return (
    launcherFailure(result.exitCode, result.stderr, null) ??
    `The review launcher's ${mode} exited with code ${String(result.exitCode)}.`
  );
}

/**
 * Sudo's or the launcher's own failure, told apart from the program's exit:
 * the launcher exits 125 with an `aio-review-run: ` line, and `sudo -n`
 * exits 1 with only `sudo: ` lines when its rule doesn't allow the command.
 */
function launcherFailure(
  exitCode: number | null,
  stderr: string,
  spawnError: NodeJS.ErrnoException | null,
): string | null {
  if (spawnError) return `sudo couldn't start: ${spawnError.code ?? spawnError.message}`;
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (exitCode === LAUNCHER_FAILED) {
    const line = lines.find((l) => l.startsWith("aio-review-run: "));
    if (line !== undefined) return line;
  }
  if (exitCode === 1 && lines.length > 0 && lines.every((l) => l.startsWith("sudo: "))) {
    return lines.join(" ");
  }
  return null;
}

/** The launcher's time limit for a call whose engine limit is `timeoutMs`. */
function launcherTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return MAX_LAUNCHER_TIMEOUT_MS;
  }
  return Math.min(Math.ceil(timeoutMs) + LAUNCHER_TIMEOUT_MARGIN_MS, MAX_LAUNCHER_TIMEOUT_MS);
}

/** Every secret string in `secrets`, the strings inside a Codex sign-in included. */
export function secretValues(secrets: CallSecrets): string[] {
  const out: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      if (value.length >= MIN_SECRET_LENGTH) out.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) visit(v);
    } else if (value !== null && typeof value === "object") {
      for (const v of Object.values(value)) visit(v);
    }
  };
  visit(secrets.oauthToken);
  visit(secrets.apiKey);
  // A sign-in's other fields, such as `last_refresh`, aren't secret.
  visit(secrets.codexAuth?.tokens);
  visit(secrets.codexAuth?.OPENAI_API_KEY);
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

/** A function that replaces each of `values` in a text with `[redacted]`. */
function redactor(values: string[]): (text: string) => string {
  if (values.length === 0) return (text) => text;
  return (text) => {
    let out = text;
    for (const v of values) if (out.includes(v)) out = out.split(v).join(REDACTED);
    return out;
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

let active: ReviewRunner | null = null;

/** Sets the runner that `reviewRunner()` returns; the engine sets it at startup. */
export function setReviewRunner(runner: ReviewRunner | null): void {
  active = runner;
}

/** The engine's review runner. Without one set, a default runner. */
export function reviewRunner(): ReviewRunner {
  active ??= new ReviewRunner();
  return active;
}

/** The probe's answer as the engine's health route reports it. */
export function launcherProbe(status: ReviewIsolationStatus): ReviewLauncherProbe {
  return status.available
    ? {
        kind: "available",
        reason: `The launcher answered for engine ${status.engine}.`,
        reviewUid: status.reviewUid,
      }
    : { kind: status.kind, reason: status.reason };
}
