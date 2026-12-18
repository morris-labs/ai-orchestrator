// Checks what the review launcher takes from its caller: the `call`
// request on standard input and the arguments of the other modes.
//
// The launcher runs as the review user for the container user. Becoming the
// review user isn't an escalation, so these checks are about correctness:
// every field has one strict shape, unknown fields are refused, and nothing
// the caller sends can choose the launcher's own paths, the vendor program,
// or a variable outside the allowlist.
import { posix } from "node:path";
import { z } from "zod";
import { looksSecretName } from "../process/env.js";
import { runsDir, type ReviewPaths } from "./paths.js";

export type CallKind = "claude" | "codex" | "command";

/** A checked `call` request. */
export interface CallRequest {
  callId: string;
  kind: CallKind;
  /** The vendor program's arguments, or the command with its program first. */
  argv: string[];
  cwd: string;
  /** The account folder name, without its vendor; only for `claude` and `codex`. */
  account?: string;
  env: Record<string, string>;
  secrets: CallSecrets;
  /** Files the launcher writes into the call's files folder. */
  files: Record<string, string>;
  /** Configuration the launcher writes into the account's vendor folder. */
  vendorFiles: Record<string, string>;
  timeoutMs: number;
  nproc: number;
}

export interface CallSecrets {
  /** Claude: the account's access token, passed on descriptor 3. */
  oauthToken?: string;
  /** Claude or Codex: an API key, passed as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. */
  apiKey?: string;
  /** Codex: the account's `auth.json`; the launcher empties its refresh token. */
  codexAuth?: Record<string, unknown>;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
export type ParsedRequest = { ok: true; request: CallRequest } | { ok: false; error: string };

/** The longest request header the launcher reads, in bytes. */
export const MAX_HEADER_BYTES = 8 * 1024 * 1024;

export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_NPROC = 512;

/** A ULID: 26 characters of Crockford base 32, the first 0 to 7. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** A plain file or folder name: no path, not hidden. */
export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ACCOUNT = /^(claude|codex)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROGRAM_NAME = /^[A-Za-z0-9_+-][A-Za-z0-9._+-]*$/;
/** A credential value: printable ASCII without spaces. */
const CREDENTIAL = /^[\x21-\x7e]{1,16384}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

/** Variables any call can set. */
const SHARED_ENV = new Set(["PYTHONDONTWRITEBYTECODE", "LANG", "LC_ALL", "TZ", "NO_COLOR", "CI"]);

/** Prefixes of each vendor's settings that its call can set. */
const VENDOR_ENV: Record<CallKind, RegExp[]> = {
  claude: [/^ANTHROPIC_/, /^CLAUDE_CODE_/],
  codex: [/^OPENAI_/, /^CODEX_/, /^AZURE_OPENAI_/],
  command: [],
};

/** Variables the launcher sets itself, which a request can't. */
const RESERVED_ENV = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
]);

/** The configuration files each vendor's call can have the launcher write. */
const VENDOR_FILES: Record<CallKind, Set<string>> = {
  claude: new Set(["settings.json", "CLAUDE.md"]),
  codex: new Set(["config.toml"]),
  command: new Set(),
};

/** True for an absolute path in normal form: no `.`, `..`, doubled, or trailing slash. */
export function isCleanAbsolutePath(p: string): boolean {
  return (
    p.startsWith("/") &&
    !p.includes("\0") &&
    posix.normalize(p) === p &&
    (p === "/" || !p.endsWith("/"))
  );
}

/** True when the request may set variable `name` for a call of `kind`. */
export function isAllowedEnvName(name: string, kind: CallKind): boolean {
  if (!ENV_NAME.test(name)) return false;
  if (SHARED_ENV.has(name)) return true;
  if (RESERVED_ENV.has(name) || looksSecretName(name)) return false;
  return VENDOR_ENV[kind].some((re) => re.test(name));
}

const noNul = (s: string) => !s.includes("\0");

const requestSchema = z
  .object({
    v: z.literal(1),
    callId: z.string().regex(ULID, "must be a ULID"),
    kind: z.enum(["claude", "codex", "command"]),
    argv: z
      .array(
        z
          .string()
          .max(256 * 1024)
          .refine(noNul, "must not contain a NUL byte"),
      )
      .max(512),
    cwd: z.string().refine(isCleanAbsolutePath, "must be an absolute path in normal form"),
    account: z.string().regex(ACCOUNT, "must be VENDOR/NAME").optional(),
    env: z
      .record(
        z
          .string()
          .max(32 * 1024)
          .refine(noNul, "must not contain a NUL byte"),
      )
      .default({}),
    secrets: z
      .object({
        oauthToken: z.string().regex(CREDENTIAL, "must be one printable token").optional(),
        apiKey: z.string().regex(CREDENTIAL, "must be one printable key").optional(),
        codexAuth: z.record(z.unknown()).optional(),
      })
      .strict()
      .default({}),
    files: z.record(z.string()).default({}),
    vendorFiles: z.record(z.string()).default({}),
    timeoutMs: z.number().int().min(1000).max(86_400_000).default(DEFAULT_TIMEOUT_MS),
    nproc: z.number().int().min(32).max(8192).default(DEFAULT_NPROC),
  })
  .strict();

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.join(".");
      return where === "" ? issue.message : `${where}: ${issue.message}`;
    })
    .join("; ");
}

/** Checks one request header line, without its newline. */
export function parseCallRequest(header: string): ParsedRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(header);
  } catch {
    return { ok: false, error: "The request header isn't valid JSON." };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "The request header isn't a JSON object." };
  }
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: describeIssues(parsed.error) };
  const r = parsed.data;
  const fail = (error: string): ParsedRequest => ({ ok: false, error });

  let account: string | undefined;
  if (r.kind === "command") {
    if (r.account !== undefined) return fail("account: a command runs without an account.");
    const program = r.argv[0];
    if (program === undefined) return fail("argv: a command needs its program first.");
    if (!PROGRAM_NAME.test(program) && !isCleanAbsolutePath(program)) {
      return fail("argv: the program must be a bare name or an absolute path.");
    }
  } else {
    const match = r.account === undefined ? null : ACCOUNT.exec(r.account);
    if (!match) return fail(`account: a ${r.kind} call needs a ${r.kind}/NAME account.`);
    if (match[1] !== r.kind) return fail(`account: ${r.account} isn't a ${r.kind} account.`);
    account = match[2];
  }

  for (const name of Object.keys(r.env)) {
    if (!isAllowedEnvName(name, r.kind)) return fail(`env: ${name} isn't allowed.`);
  }

  const s = r.secrets;
  const given = Object.keys(s).filter((k) => s[k as keyof typeof s] !== undefined);
  const allowed: Record<CallKind, string[]> = {
    claude: ["oauthToken", "apiKey"],
    codex: ["codexAuth", "apiKey"],
    command: [],
  };
  if (r.kind === "command" && given.length > 0) {
    return fail("secrets: a command takes no secrets.");
  }
  if (r.kind !== "command" && given.length !== 1) {
    return fail(`secrets: a ${r.kind} call takes exactly one of ${allowed[r.kind].join(", ")}.`);
  }
  for (const key of given) {
    if (!allowed[r.kind].includes(key)) return fail(`secrets: ${key} isn't for a ${r.kind} call.`);
  }

  if (Object.keys(r.files).length > 32) return fail("files: at most 32 files.");
  for (const name of Object.keys(r.files)) {
    if (!NAME.test(name)) return fail(`files: ${JSON.stringify(name)} isn't a plain file name.`);
  }
  for (const name of Object.keys(r.vendorFiles)) {
    if (!VENDOR_FILES[r.kind].has(name)) {
      return fail(`vendorFiles: a ${r.kind} call can't write ${JSON.stringify(name)}.`);
    }
  }

  const request: CallRequest = {
    callId: r.callId,
    kind: r.kind,
    argv: r.argv,
    cwd: r.cwd,
    env: r.env,
    secrets: r.secrets,
    files: r.files,
    vendorFiles: r.vendorFiles,
    timeoutMs: r.timeoutMs,
    nproc: r.nproc,
  };
  if (account !== undefined) request.account = account;
  return { ok: true, request };
}

/** `kill CALL_ID`. */
export function parseKillArgs(args: readonly string[]): Parsed<{ callId: string }> {
  const [callId] = args;
  if (args.length !== 1 || callId === undefined || !ULID.test(callId)) {
    return { ok: false, error: "Usage: kill CALL_ID, where CALL_ID is a ULID." };
  }
  return { ok: true, value: { callId } };
}

/** `session-usage VENDOR ACCOUNT SESSION_ID`. Only Claude transcripts need the launcher. */
export function parseSessionUsageArgs(
  args: readonly string[],
): Parsed<{ vendor: "claude"; account: string; sessionId: string }> {
  const [vendor, account, sessionId] = args;
  if (
    args.length !== 3 ||
    vendor !== "claude" ||
    account === undefined ||
    !NAME.test(account) ||
    sessionId === undefined ||
    !SESSION_ID.test(sessionId)
  ) {
    return {
      ok: false,
      error: "Usage: session-usage claude ACCOUNT_NAME SESSION_ID.",
    };
  }
  return { ok: true, value: { vendor, account, sessionId } };
}

/** The names after `prefix/` in `p`, or `null` when `p` isn't a clean path under it. */
function namesUnder(p: string, prefix: string): string[] | null {
  if (!isCleanAbsolutePath(p) || !p.startsWith(`${prefix}/`)) return null;
  const names = p.slice(prefix.length + 1).split("/");
  return names.every((n) => NAME.test(n)) ? names : null;
}

/** The most paths one `cleanup` takes. */
export const MAX_CLEANUP_PATHS = 256;

/**
 * A Claude project folder: Claude Code's name for a working folder, the
 * absolute path with every character but a letter or digit replaced by `-`.
 */
export const PROJECT_FOLDER = /^-[A-Za-z0-9-]{0,254}$/;
/** A Codex rollout file, `rollout-TIME-THREAD_ID.jsonl`. */
export const ROLLOUT = /^rollout-[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.jsonl$/;
export const YEAR = /^[0-9]{4}$/;
export const MONTH_OR_DAY = /^[0-9]{2}$/;

/** One path that `cleanup` removes, by what it is. */
export type CleanupTarget =
  /** A run folder, or a path inside one, under the runs folder. */
  | { kind: "run"; path: string }
  /** A Claude project folder, `claude/ACCOUNT/projects/FOLDER`. */
  | { kind: "claude-folder"; path: string; account: string; folder: string }
  /** A Claude session log, `claude/ACCOUNT/projects/FOLDER/SESSION_ID.jsonl`. */
  | { kind: "claude-session"; path: string; account: string; folder: string; sessionId: string }
  /** A Codex rollout, `codex/ACCOUNT/sessions/YYYY/MM/DD/rollout-*.jsonl`. */
  | { kind: "codex-rollout"; path: string; account: string };

/** What one `cleanup` path is, or `null` when it isn't one that the mode removes. */
function cleanupTarget(p: string, paths: ReviewPaths): CleanupTarget | null {
  if (!isCleanAbsolutePath(p)) return null;
  if (namesUnder(p, runsDir(paths)) !== null) return { kind: "run", path: p };
  const claude = `${paths.root}/claude/`;
  if (p.startsWith(claude)) {
    const [account, projects, folder, file, ...rest] = p.slice(claude.length).split("/");
    if (
      account === undefined ||
      !NAME.test(account) ||
      projects !== "projects" ||
      folder === undefined ||
      !PROJECT_FOLDER.test(folder) ||
      rest.length > 0
    ) {
      return null;
    }
    if (file === undefined) return { kind: "claude-folder", path: p, account, folder };
    const sessionId = file.endsWith(".jsonl") ? file.slice(0, -".jsonl".length) : "";
    if (!SESSION_ID.test(sessionId)) return null;
    return { kind: "claude-session", path: p, account, folder, sessionId };
  }
  const codex = `${paths.root}/codex/`;
  if (p.startsWith(codex)) {
    const [account, sessions, year, month, day, file, ...rest] = p.slice(codex.length).split("/");
    if (
      account === undefined ||
      !NAME.test(account) ||
      sessions !== "sessions" ||
      year === undefined ||
      !YEAR.test(year) ||
      month === undefined ||
      !MONTH_OR_DAY.test(month) ||
      day === undefined ||
      !MONTH_OR_DAY.test(day) ||
      file === undefined ||
      !ROLLOUT.test(file) ||
      rest.length > 0
    ) {
      return null;
    }
    return { kind: "codex-rollout", path: p, account };
  }
  return null;
}

/**
 * `cleanup PATH...`: one to `MAX_CLEANUP_PATHS` paths, each a run folder or
 * a path inside one, a Claude project folder or session log, or a Codex
 * rollout. One path that is none of these refuses them all.
 */
export function parseCleanupArgs(
  args: readonly string[],
  paths: ReviewPaths,
): Parsed<{ targets: CleanupTarget[] }> {
  const usage =
    `Usage: cleanup PATH..., where each PATH is under ${runsDir(paths)}/, ` +
    `is a project folder or a session log under ${paths.root}/claude/ACCOUNT/projects/, ` +
    `or is a rollout under ${paths.root}/codex/ACCOUNT/sessions/.`;
  if (args.length === 0 || args.length > MAX_CLEANUP_PATHS) return { ok: false, error: usage };
  const targets: CleanupTarget[] = [];
  for (const p of args) {
    const target = cleanupTarget(p, paths);
    if (target === null) return { ok: false, error: usage };
    targets.push(target);
  }
  return { ok: true, value: { targets } };
}

export interface CloneArgs {
  source: string;
  commit: string;
  head: string;
  dest: string;
  run: string;
}

/** `clone SRC_GIT_DIR COMMIT HEAD DEST`, with DEST at `runs/RUN_ID/checkouts/NAME`. */
export function parseCloneArgs(args: readonly string[], paths: ReviewPaths): Parsed<CloneArgs> {
  const usage = `Usage: clone SRC_GIT_DIR COMMIT HEAD ${runsDir(paths)}/RUN_ID/checkouts/NAME.`;
  const [source, commit, head, dest] = args;
  if (
    args.length !== 4 ||
    source === undefined ||
    commit === undefined ||
    head === undefined ||
    dest === undefined
  ) {
    return { ok: false, error: usage };
  }
  if (!isCleanAbsolutePath(source)) {
    return { ok: false, error: "clone: SRC_GIT_DIR must be an absolute path in normal form." };
  }
  if (!COMMIT.test(commit) || !COMMIT.test(head)) {
    return { ok: false, error: "clone: COMMIT and HEAD must be full lowercase object names." };
  }
  const names = namesUnder(dest, runsDir(paths));
  if (names === null || names.length !== 3 || names[1] !== "checkouts") {
    return { ok: false, error: usage };
  }
  return { ok: true, value: { source, commit, head, dest, run: names[0] as string } };
}
