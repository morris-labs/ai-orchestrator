// The review launcher: what `aio-review-run` does as the review user.
//
// The engine, as the container user, runs
// `sudo -n -u aio-review /usr/local/libexec/aio-review-run MODE [ARGUMENT...]`.
// The image's wrapper starts `src/review-run-main.ts` under
// `setpriv --pdeathsig TERM`, which calls `runLauncher()` with the fixed
// paths in `paths.ts`. Tests call it with paths under a temporary folder.
//
// Modes:
//
// | Mode | Does |
// | :--- | :--- |
// | `probe` | Prints one JSON line with the launcher's version. |
// | `call` | Runs one vendor CLI call or one command from a request on standard input. |
// | `kill CALL_ID` | Sends SIGKILL to the process group recorded for the call. |
// | `reap` | Kills every process of the review user but itself, clears call leftovers, and trims Claude accounts. |
// | `cleanup PATH...` | Removes paths under the runs folder, Claude project folders and session logs, and Codex rollouts. |
// | `session-usage claude ACCOUNT_NAME SESSION_ID` | Prints the usage of a Claude session's transcripts. |
// | `session-logs` | Lists the Claude project folders and Codex rollouts, with when each last changed. |
// | `clone SRC_GIT_DIR COMMIT HEAD DEST` | Makes a checkout of a snapshot for script reruns. |
//
// The launcher's own failures, a refused caller or request included, exit
// 125 with one `aio-review-run: ` line on standard error. Otherwise `call`
// and `clone` exit with the program's code, or 128 plus the signal that
// ended it, and the other modes exit 0.
import { spawn, type StdioOptions } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { parseStat } from "../process/children.js";
import { buildBaseEnv, buildCallEnv } from "./environment.js";
import {
  ensureOwnDir,
  readOwnFile,
  readOwnFilePrefix,
  replaceFile,
  writeNewFile,
} from "./files.js";
import { RefusedError, type Caller } from "./identity.js";
import {
  callFilesDir,
  callGroupFile,
  callsDir,
  callTmpDir,
  reviewHome,
  runsDir,
  tmpRoot,
  vendorDir,
  type ReviewPaths,
} from "./paths.js";
import {
  MAX_HEADER_BYTES,
  parseCallRequest,
  parseCleanupArgs,
  parseCloneArgs,
  parseKillArgs,
  parseSessionUsageArgs,
  MONTH_OR_DAY,
  NAME,
  PROJECT_FOLDER,
  ROLLOUT,
  YEAR,
  type CallRequest,
  type CleanupTarget,
} from "./request.js";

export const MODES = [
  "probe",
  "call",
  "kill",
  "reap",
  "cleanup",
  "session-usage",
  "session-logs",
  "clone",
] as const;

/** The exit code of a launcher failure, as `env` and `docker run` use it. */
export const LAUNCHER_FAILED = 125;

/** The largest transcript file `session-usage` reads. */
const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

/** How long a Codex sign-in lock may stand before another call breaks it. */
const STALE_LOCK_MS = 30_000;

const RELAYED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

export interface LauncherDeps {
  paths: ReviewPaths;
  /** The review user's uid: this process's uid. */
  uid: number;
  /** The engine identity `probe` reports. */
  version: string;
  /** Time between relaying a stop signal and SIGKILL to the program's group. */
  graceMs: number;
  /** Checks who started the launcher; throws `RefusedError` to refuse. */
  verifyCaller: () => Caller;
  /** Kills every process the review user can signal: `kill(-1, SIGKILL)`. */
  killAll: () => void;
  stdin?: NodeJS.ReadableStream;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

/** Runs one mode and returns the exit code. Never throws. */
export async function runLauncher(argv: readonly string[], deps: LauncherDeps): Promise<number> {
  const stderr = deps.stderr ?? ((t: string) => void process.stderr.write(t));
  const [mode, ...args] = argv;
  try {
    // Files the program makes stay readable by the engine; sudo's 0077 would hide them.
    process.umask(0o022);
    const caller = deps.verifyCaller();
    ensureOwnDir(deps.paths.root, 0o755, deps.uid);
    process.chdir(deps.paths.root);
    switch (mode) {
      case "probe":
        if (args.length !== 0) throw new RefusedError("Usage: probe.");
        return probe(deps, caller);
      case "call":
        if (args.length !== 0)
          throw new RefusedError("Usage: call, with the request on standard input.");
        return await call(deps, caller);
      case "kill":
        return kill(deps, args);
      case "reap":
        if (args.length !== 0) throw new RefusedError("Usage: reap.");
        return reap(deps);
      case "cleanup":
        return cleanup(deps, args);
      case "session-usage":
        return sessionUsage(deps, args);
      case "session-logs":
        if (args.length !== 0) throw new RefusedError("Usage: session-logs.");
        return sessionLogs(deps);
      case "clone":
        return await clone(deps, caller, args);
      default:
        throw new RefusedError(`Usage: aio-review-run ${MODES.join("|")} [ARGUMENT...].`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`aio-review-run: ${message.split("\n")[0]}\n`);
    return LAUNCHER_FAILED;
  }
}

function write(deps: LauncherDeps, text: string): void {
  if (deps.stdout) deps.stdout(text);
  else process.stdout.write(text);
}

function probe(deps: LauncherDeps, caller: Caller): number {
  write(
    deps,
    `${JSON.stringify({
      v: 1,
      launcher: "aio-review-run",
      engine: deps.version,
      uid: deps.uid,
      caller: caller.uid,
      modes: MODES,
    })}\n`,
  );
  return 0;
}

/** Reads standard input up to the first newline: the request header and what followed it. */
function readHeader(stdin: NodeJS.ReadableStream): Promise<{ header: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (error: Error | null, value?: { header: string; rest: Buffer }) => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("error", onError);
      stdin.pause();
      if (error) reject(error);
      else resolve(value as { header: string; rest: Buffer });
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        chunks.push(buf);
        size += buf.length;
        if (size > MAX_HEADER_BYTES) done(new RefusedError("The request header is too long."));
        return;
      }
      chunks.push(buf.subarray(0, nl));
      done(null, {
        header: Buffer.concat(chunks).toString("utf8"),
        rest: Buffer.from(buf.subarray(nl + 1)),
      });
    };
    const onEnd = () => done(new RefusedError("Standard input ended before a request line."));
    const onError = (error: Error) => done(error);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    stdin.resume();
  });
}

function signalNumber(signal: NodeJS.Signals): number {
  return osConstants.signals[signal] ?? 15;
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group is gone.
  }
}

interface ChildSpec {
  program: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdio: StdioOptions;
  timeoutMs?: number;
  /**
   * Copies the child's piped standard output and error to the launcher's
   * own, byte for byte, and waits for them to drain before resolving.
   */
  relayOutput?: boolean;
  /** Runs once the child has a pid, before any other step. */
  onSpawn?: (pid: number, child: ReturnType<typeof spawn>) => void;
}

/** `program` with `args` under `setpriv --pdeathsig KILL`, so it dies with the launcher. */
function withDeathSignal(paths: ReviewPaths, program: string, args: string[]): string[] {
  return [paths.programs.setpriv, "--pdeathsig", "KILL", "--", program, ...args];
}

/**
 * Starts a program in a new session and process group. Relays SIGTERM,
 * SIGINT, and SIGHUP to the group, sends SIGTERM at the time limit, then
 * SIGKILL after the grace period. When the program exits, kills what is left
 * of its group. Resolves to its exit code, or 128 plus the signal.
 */
function runChild(deps: LauncherDeps, spec: ChildSpec): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.program, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: spec.stdio,
      detached: true,
    });
    let stopping = false;
    let killTimer: NodeJS.Timeout | undefined;
    let limitTimer: NodeJS.Timeout | undefined;
    const stop = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      signalGroup(child.pid, signal);
      if (stopping) return;
      stopping = true;
      killTimer = setTimeout(() => signalGroup(child.pid as number, "SIGKILL"), deps.graceMs);
    };
    const handlers = RELAYED_SIGNALS.map((s) => {
      const h = () => stop(s);
      process.on(s, h);
      return [s, h] as const;
    });
    const settle = () => {
      for (const [s, h] of handlers) process.removeListener(s, h);
      clearTimeout(killTimer);
      clearTimeout(limitTimer);
    };
    child.once("error", (error) => {
      settle();
      reject(new Error(`Couldn't start ${spec.program}: ${error.message}`));
    });
    child.once("spawn", () => {
      const pid = child.pid as number;
      try {
        spec.onSpawn?.(pid, child);
      } catch (error) {
        signalGroup(pid, "SIGKILL");
        settle();
        reject(error);
        return;
      }
      if (spec.timeoutMs !== undefined)
        limitTimer = setTimeout(() => stop("SIGTERM"), spec.timeoutMs);
    });
    // While output still flows, the relay waits for it. It gives up on pipes
    // that a process outside the group holds once nothing has flowed for
    // the grace period.
    let idleTimer: NodeJS.Timeout | undefined;
    let onIdle: (() => void) | undefined;
    const touch = () => {
      if (onIdle === undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdle, deps.graceMs);
    };
    if (spec.relayOutput) {
      const relays: Array<[NodeJS.ReadableStream | null, NodeJS.WritableStream]> = [
        [child.stdout, process.stdout],
        [child.stderr, process.stderr],
      ];
      for (const [from, to] of relays) {
        if (!from) continue;
        from.on("data", touch);
        to.on("drain", touch);
        from.pipe(to, { end: false });
      }
    }
    child.once("exit", (code, signal) => {
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      settle();
      const status = code ?? 128 + signalNumber(signal ?? "SIGTERM");
      if (!spec.relayOutput) {
        resolve(status);
        return;
      }
      const finish = () => {
        clearTimeout(idleTimer);
        onIdle = undefined;
        resolve(status);
      };
      onIdle = () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      };
      child.once("close", finish);
      touch();
    });
  });
}

async function call(deps: LauncherDeps, caller: Caller): Promise<number> {
  const stdin = deps.stdin ?? process.stdin;
  const { header, rest } = await readHeader(stdin);
  const parsed = parseCallRequest(header);
  if (!parsed.ok) throw new RefusedError(parsed.error);
  const req = parsed.request;
  checkCwd(req.cwd);

  const { paths, uid } = deps;
  ensureOwnDir(callsDir(paths), 0o755, uid);
  ensureOwnDir(tmpRoot(paths), 0o700, uid);
  ensureOwnDir(reviewHome(paths), 0o700, uid);
  const filesDir = callFilesDir(paths, req.callId);
  const tmp = callTmpDir(paths, req.callId);
  const groupFile = callGroupFile(paths, req.callId);
  try {
    mkdirSync(filesDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new RefusedError(`Call ${req.callId} is in use.`);
    }
    throw error;
  }
  let releaseAuth: (() => void) | undefined;
  try {
    ensureOwnDir(filesDir, 0o700, uid);
    mkdirSync(tmp, { mode: 0o700 });
    for (const [name, content] of Object.entries(req.files)) {
      writeNewFile(join(filesDir, name), content, 0o600);
    }
    releaseAuth = prepareVendor(deps, req);
    const program = req.kind === "command" ? (req.argv[0] as string) : paths.programs[req.kind];
    const args = req.kind === "command" ? req.argv.slice(1) : req.argv;
    const token = req.secrets.oauthToken;
    // The program gets its own output pipes, which the launcher relays: Node
    // makes the launcher's standard output and error nonblocking, and a
    // program that inherited them would get EAGAIN from a slow reader.
    const stdio: StdioOptions =
      token === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"];
    return await runChild(deps, {
      relayOutput: true,
      program: paths.programs.prlimit,
      args: [
        `--nproc=${req.nproc}:${req.nproc}`,
        "--core=0:0",
        "--",
        ...withDeathSignal(paths, program, args),
      ],
      cwd: req.cwd,
      env: buildCallEnv(req, paths, caller),
      stdio,
      timeoutMs: req.timeoutMs,
      onSpawn: (pid, child) => {
        const stat = readProcStat(pid);
        writeNewFile(groupFile, `${pid} ${stat?.start ?? 0}\n`, 0o644);
        const tokenPipe = child.stdio[3] as NodeJS.WritableStream | null | undefined;
        if (token !== undefined && tokenPipe) {
          tokenPipe.on("error", () => {});
          tokenPipe.end(token);
        }
        const input = child.stdin;
        if (input) {
          input.on("error", () => {});
          input.write(rest);
          stdin.pipe(input);
          stdin.resume();
        }
      },
    });
  } finally {
    const input = stdin as NodeJS.ReadableStream & { destroy?: () => void };
    input.unpipe();
    input.destroy?.();
    rmSync(groupFile, { force: true });
    rmSync(filesDir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
    releaseAuth?.();
  }
}

/** Refuses a working folder that isn't a real folder reached without links. */
function checkCwd(cwd: string): void {
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    throw new RefusedError(`cwd: ${cwd} doesn't exist.`);
  }
  if (real !== cwd) throw new RefusedError(`cwd: ${cwd} goes through a symbolic link.`);
  if (!statSync(cwd).isDirectory()) throw new RefusedError(`cwd: ${cwd} isn't a folder.`);
}

/**
 * Creates the account's vendor folder, writes its configuration, and, for
 * Codex with a sign-in copy, writes `auth.json` without the refresh token.
 * Returns a function that gives the sign-in copy up when the call ends.
 */
function prepareVendor(deps: LauncherDeps, req: CallRequest): (() => void) | undefined {
  if (req.kind === "command" || req.account === undefined) return undefined;
  const { paths, uid } = deps;
  ensureOwnDir(join(paths.root, req.kind), req.kind === "claude" ? 0o700 : 0o755, uid);
  const dir = vendorDir(paths, req.kind, req.account);
  ensureOwnDir(dir, req.kind === "claude" ? 0o700 : 0o755, uid);
  for (const [name, content] of Object.entries(req.vendorFiles)) {
    replaceFile(dir, name, content, 0o600, req.callId);
  }
  const auth = req.secrets.codexAuth;
  if (req.kind !== "codex" || auth === undefined) return undefined;
  const copy: Record<string, unknown> = { ...auth };
  const tokens = auth.tokens;
  if (tokens !== null && typeof tokens === "object" && !Array.isArray(tokens)) {
    copy.tokens = { ...(tokens as Record<string, unknown>), refresh_token: "" };
  }
  const leases = join(dir, ".auth-leases");
  ensureOwnDir(leases, 0o700, uid);
  const lease = join(leases, req.callId);
  withAuthLock(dir, () => {
    writeNewFile(lease, "", 0o600);
    replaceFile(dir, "auth.json", `${JSON.stringify(copy, null, 2)}\n`, 0o600, req.callId);
  });
  // Concurrent calls of one account share CODEX_HOME, so the copy goes when the last one ends.
  return () =>
    withAuthLock(dir, () => {
      rmSync(lease, { force: true });
      if (readdirSync(leases).length === 0) rmSync(join(dir, "auth.json"), { force: true });
    });
}

/** Runs `fn` while holding the account folder's sign-in lock. */
function withAuthLock(dir: string, fn: () => void): void {
  const lock = join(dir, ".auth-lock");
  const deadline = Date.now() + 2 * STALE_LOCK_MS;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - lstatSync(lock).mtimeMs > STALE_LOCK_MS)
          rmSync(lock, { recursive: true, force: true });
      } catch {
        // Released between the two calls.
      }
      if (Date.now() > deadline)
        throw new Error(`The Codex sign-in lock ${lock} stays taken.`, { cause: error });
      Atomics.wait(pause, 0, 0, 20);
    }
  }
  try {
    utimesSync(lock, new Date(), new Date());
    fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function readProcStat(pid: number): { pgrp: number; start: string } | null {
  try {
    return parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

function kill(deps: LauncherDeps, args: readonly string[]): number {
  const parsed = parseKillArgs(args);
  if (!parsed.ok) throw new RefusedError(parsed.error);
  const file = callGroupFile(deps.paths, parsed.value.callId);
  let text: string;
  try {
    text = readOwnFile(file, deps.uid, 256).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const m = /^(\d+) (\d+)\n$/.exec(text);
  const pgid = Number(m?.[1]);
  if (m && pgid > 1) {
    // Kill only the group the record names. Its leader still runs, leads
    // the group, and started when recorded; or no process has the leader's
    // pid, and then the kernel can't have reused the number for another
    // group while members of this one live.
    const stat = readProcStat(pgid);
    if (stat === null || (stat.pgrp === pgid && stat.start === m[2])) {
      signalGroup(pgid, "SIGKILL");
    }
  }
  rmSync(file, { force: true });
  return 0;
}

/** Removes every entry in `dir`, which must be a real folder of the review user. */
function emptyOwnDir(dir: string, mode: number, uid: number): void {
  ensureOwnDir(dir, mode, uid);
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
}

function reap(deps: LauncherDeps): number {
  const { paths, uid } = deps;
  deps.killAll();
  emptyOwnDir(callsDir(paths), 0o755, uid);
  emptyOwnDir(tmpRoot(paths), 0o700, uid);
  const codex = join(paths.root, "codex");
  let accounts: string[];
  try {
    ensureOwnDir(codex, 0o755, uid);
    accounts = readdirSync(codex);
  } catch {
    accounts = [];
  }
  for (const name of accounts) {
    const dir = join(codex, name);
    if (!lstatSync(dir).isDirectory()) continue;
    for (const leftover of ["auth.json", ".auth-leases", ".auth-lock"]) {
      rmSync(join(dir, leftover), { recursive: true, force: true });
    }
  }
  const claude = join(paths.root, "claude");
  for (const name of realFolders(claude).filter((n) => NAME.test(n))) {
    try {
      trimClaudeAccount(join(claude, name), uid);
    } catch {
      // The next reap tries again; a call doesn't need the trim.
    }
  }
  return 0;
}

/** The largest `.claude.json` that `reap` trims. */
const MAX_CLAUDE_CONFIG_BYTES = 64 * 1024 * 1024;

/**
 * Trims what Claude Code keeps in a review account folder for working
 * folders that are gone. Claude Code adds a `projects` entry to
 * `.claude.json` for each folder it runs in, and review calls run in a new
 * checkout or scratch folder each time, so the file and its copies in
 * `backups/` grow with every run. `reap` runs it after it kills every review
 * process, so no Claude Code process writes the file meanwhile. It also
 * removes the temporary copies that an interrupted write left, and shell
 * snapshots, which only a running session reads. A file it can't read or
 * parse stays as it is.
 */
function trimClaudeAccount(dir: string, uid: number): void {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".claude.json.tmp.")) rmSync(join(dir, entry), { force: true });
  }
  if (realFolders(dir).includes("shell-snapshots")) {
    emptyOwnDir(join(dir, "shell-snapshots"), 0o700, uid);
  }
  let config: unknown;
  try {
    config = JSON.parse(
      readOwnFile(join(dir, ".claude.json"), uid, MAX_CLAUDE_CONFIG_BYTES).toString("utf8"),
    );
  } catch {
    return;
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) return;
  const projects = (config as { projects?: unknown }).projects;
  if (projects === null || typeof projects !== "object" || Array.isArray(projects)) return;
  const kept = Object.fromEntries(Object.entries(projects).filter(([folder]) => exists(folder)));
  if (Object.keys(kept).length === Object.keys(projects).length) return;
  const trimmed = { ...config, projects: kept };
  replaceFile(dir, ".claude.json", `${JSON.stringify(trimmed, null, 2)}\n`, 0o600, "reap");
}

/** True when `path` names something, a link included. */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `path` exists and is reached without a link, the last
 * component included; false when it is gone. Throws `RefusedError` for a
 * path through a link.
 */
function reachedWithoutLinks(path: string): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (real !== path) throw new RefusedError(`cleanup: ${path} goes through a symbolic link.`);
  return true;
}

/** A session log's name in a Claude project folder: `SESSION_ID.jsonl`. */
const SESSION_LOG = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;

/** The folders Claude Code keeps per session in an account folder, named after the session. */
const SESSION_LEFTOVERS = ["session-env", "file-history"] as const;

/**
 * Removes what session `sessionId` left in the account folder `account`
 * besides its log: its `session-env` and `file-history` folders. A link at
 * either name goes without being followed; a parent folder that is a link
 * is left alone.
 */
function removeSessionLeftovers(account: string, sessionId: string): void {
  for (const name of SESSION_LEFTOVERS) {
    const parent = join(account, name);
    try {
      if (!reachedWithoutLinks(parent) || !lstatSync(parent).isDirectory()) continue;
    } catch {
      continue;
    }
    rmSync(join(parent, sessionId), { recursive: true, force: true });
  }
}

/** Removes one checked `cleanup` target. `rmSync` removes links inside a tree without following them. */
function removeTarget(deps: LauncherDeps, target: CleanupTarget): void {
  switch (target.kind) {
    case "run":
      ensureOwnDir(runsDir(deps.paths), 0o755, deps.uid);
      rmSync(target.path, { recursive: true, force: true });
      return;
    case "claude-folder": {
      const account = vendorDir(deps.paths, "claude", target.account);
      let names: string[];
      try {
        names = readdirSync(target.path);
      } catch {
        // Not a folder: nothing of a session's to remove with it.
        names = [];
      }
      for (const name of names) {
        const id = SESSION_LOG.exec(name)?.[1];
        if (id !== undefined) removeSessionLeftovers(account, id);
      }
      rmSync(target.path, { recursive: true, force: true });
      return;
    }
    case "claude-session": {
      const account = vendorDir(deps.paths, "claude", target.account);
      rmSync(target.path, { force: true });
      // Its subagents' logs.
      rmSync(join(account, "projects", target.folder, target.sessionId), {
        recursive: true,
        force: true,
      });
      removeSessionLeftovers(account, target.sessionId);
      return;
    }
    case "codex-rollout":
      rmSync(target.path, { force: true });
      return;
  }
}

function cleanup(deps: LauncherDeps, args: readonly string[]): number {
  const parsed = parseCleanupArgs(args, deps.paths);
  if (!parsed.ok) throw new RefusedError(parsed.error);
  // Every path is checked before any goes, so a refused path removes nothing.
  const present = parsed.value.targets.filter((t) => reachedWithoutLinks(t.path));
  for (const target of present) removeTarget(deps, target);
  return 0;
}

/** Lists the real folders in `dir`, or nothing when it is missing or not a real folder. */
function realFolders(dir: string): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** The most of a rollout's first line that `session-logs` reads for its working folder. */
const MAX_META_BYTES = 1024 * 1024;

/** The time `path` last changed, in whole milliseconds, without following a link; 0 when gone. */
function mtimeOf(path: string): number {
  try {
    return Math.trunc(lstatSync(path).mtimeMs);
  } catch {
    return 0;
  }
}

/** The working folder on a rollout's first line, its `session_meta`, or `null`. */
function rolloutCwd(file: string, uid: number): string | null {
  try {
    const head = readOwnFilePrefix(file, uid, MAX_META_BYTES).toString("utf8");
    const end = head.indexOf("\n");
    if (end === -1) return null;
    const entry = JSON.parse(head.slice(0, end)) as {
      type?: unknown;
      payload?: { cwd?: unknown };
    };
    return entry.type === "session_meta" && typeof entry.payload?.cwd === "string"
      ? entry.payload.cwd
      : null;
  } catch {
    return null;
  }
}

/**
 * Prints one JSON line for each Claude project folder of each account, with
 * its sessions (`SESSION_ID.jsonl` files), and one for each Codex rollout,
 * with the working folder its first line names. Each line carries the time
 * the folder, session, or rollout last changed. Walks only real folders and
 * lists only regular files: a link is never followed or listed.
 */
function sessionLogs(deps: LauncherDeps): number {
  const lines: string[] = [];
  const claude = join(deps.paths.root, "claude");
  for (const account of realFolders(claude).filter((n) => NAME.test(n))) {
    const projects = join(claude, account, "projects");
    for (const folder of realFolders(projects).filter((n) => PROJECT_FOLDER.test(n))) {
      const dir = join(projects, folder);
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      let mtimeMs = mtimeOf(dir);
      const sessions: Array<{ id: string; mtimeMs: number }> = [];
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(dir, entry.name);
        mtimeMs = Math.max(mtimeMs, mtimeOf(path));
        const id = SESSION_LOG.exec(entry.name)?.[1];
        if (id === undefined || !entry.isFile()) continue;
        // The session's subagents write to the folder named after it.
        const sub = entries.find((e) => e.name === id && e.isDirectory());
        sessions.push({
          id,
          mtimeMs: Math.max(mtimeOf(path), sub ? mtimeOf(join(dir, id)) : 0),
        });
      }
      lines.push(JSON.stringify({ vendor: "claude", account, folder, mtimeMs, sessions }));
    }
  }
  const codex = join(deps.paths.root, "codex");
  for (const account of realFolders(codex).filter((n) => NAME.test(n))) {
    const sessions = join(codex, account, "sessions");
    for (const year of realFolders(sessions).filter((n) => YEAR.test(n))) {
      for (const month of realFolders(join(sessions, year)).filter((n) => MONTH_OR_DAY.test(n))) {
        const monthDir = join(sessions, year, month);
        for (const day of realFolders(monthDir).filter((n) => MONTH_OR_DAY.test(n))) {
          const dayDir = join(monthDir, day);
          let names;
          try {
            names = readdirSync(dayDir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const e of names.sort((a, b) => a.name.localeCompare(b.name))) {
            if (!e.isFile() || !ROLLOUT.test(e.name)) continue;
            const path = join(dayDir, e.name);
            lines.push(
              JSON.stringify({
                vendor: "codex",
                account,
                file: `${year}/${month}/${day}/${e.name}`,
                cwd: rolloutCwd(path, deps.uid),
                mtimeMs: mtimeOf(path),
              }),
            );
          }
        }
      }
    }
  }
  if (lines.length > 0) write(deps, `${lines.join("\n")}\n`);
  return 0;
}

/** The usage fields `claudeTranscriptTotals` in `adapters/claude.ts` reads. */
const USAGE_FIELDS = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "output_tokens",
] as const;

/** One assistant line reduced to its message ID, model, and token counts, or `null`. */
function usageLine(line: string): string | null {
  if (!line.includes('"usage"')) return null;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const message = entry.message as Record<string, unknown> | undefined;
  if (entry.type !== "assistant" || !message || typeof message.id !== "string") return null;
  const usage = message.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;
  const counts: Record<string, number> = {};
  for (const field of USAGE_FIELDS) {
    const n = usage[field];
    if (typeof n === "number" && Number.isFinite(n)) counts[field] = n;
  }
  return JSON.stringify({
    type: "assistant",
    message: {
      id: message.id,
      model: typeof message.model === "string" ? message.model : undefined,
      usage: counts,
    },
  });
}

function sessionUsage(deps: LauncherDeps, args: readonly string[]): number {
  const parsed = parseSessionUsageArgs(args);
  if (!parsed.ok) throw new RefusedError(parsed.error);
  const { account, sessionId } = parsed.value;
  const projects = join(vendorDir(deps.paths, "claude", account), "projects");
  const files: string[] = [];
  for (const folder of realFolders(projects)) {
    const dir = join(projects, folder);
    files.push(join(dir, `${sessionId}.jsonl`));
    const subagents = join(dir, sessionId, "subagents");
    if (!realFolders(join(dir, sessionId)).includes("subagents")) continue;
    try {
      for (const e of readdirSync(subagents, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(".jsonl")) files.push(join(subagents, e.name));
      }
    } catch {
      // Gone since the listing.
    }
  }
  for (const file of files) {
    let text: string;
    try {
      text = readOwnFile(file, deps.uid, MAX_TRANSCRIPT_BYTES).toString("utf8");
    } catch {
      // Missing, a link, another user's file, or too large: not a transcript to trust.
      continue;
    }
    const out: string[] = [];
    for (const line of text.split("\n")) {
      const reduced = usageLine(line);
      if (reduced !== null) out.push(reduced);
    }
    if (out.length > 0) write(deps, `${out.join("\n")}\n`);
  }
  return 0;
}

async function clone(deps: LauncherDeps, caller: Caller, args: readonly string[]): Promise<number> {
  const parsed = parseCloneArgs(args, deps.paths);
  if (!parsed.ok) throw new RefusedError(parsed.error);
  const { source, commit, head, dest, run } = parsed.value;
  let real: string;
  try {
    real = realpathSync(source);
  } catch {
    throw new RefusedError(`clone: ${source} doesn't exist.`);
  }
  if (real !== source) throw new RefusedError(`clone: ${source} goes through a symbolic link.`);
  if (!statSync(source).isDirectory()) throw new RefusedError(`clone: ${source} isn't a folder.`);

  const { paths, uid } = deps;
  ensureOwnDir(runsDir(paths), 0o755, uid);
  ensureOwnDir(join(runsDir(paths), run), 0o755, uid);
  ensureOwnDir(join(runsDir(paths), run, "checkouts"), 0o755, uid);
  try {
    lstatSync(dest);
    throw new RefusedError(`clone: ${dest} exists.`);
  } catch (error) {
    if (error instanceof RefusedError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  ensureOwnDir(reviewHome(paths), 0o700, uid);
  const env = buildBaseEnv(paths, caller);
  const git = (cwd: string, gitArgs: string[]) => {
    const [program, ...rest] = withDeathSignal(paths, paths.programs.git, gitArgs);
    return runChild(deps, {
      program: program as string,
      args: rest,
      cwd,
      env,
      // Git's output goes to standard error, so standard output stays empty.
      stdio: ["ignore", 2, 2],
    });
  };
  const steps: Array<[string, string[]]> = [
    [paths.root, ["clone", "--quiet", "--shared", "--no-checkout", source, dest]],
    [dest, ["checkout", "--quiet", "--detach", commit]],
  ];
  if (head !== commit) steps.push([dest, ["reset", "--quiet", "--mixed", head]]);
  for (const [cwd, gitArgs] of steps) {
    const code = await git(cwd, gitArgs);
    if (code !== 0) {
      rmSync(dest, { recursive: true, force: true });
      return code;
    }
  }
  return 0;
}
