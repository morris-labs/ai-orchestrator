// The model settings that a call as the review user carries from the
// account's own configuration. A call as the container user reads the
// account folder's `settings.json` (Claude) or `config.toml` (Codex); the
// review user's folder holds only what the engine writes there. Without
// these keys the same reviewer would run at the account's effort as one
// user and at the CLI's default as the other.
//
// Each list is an allowlist of keys that change only which model runs and
// how hard it thinks. Nothing that runs code, reaches a server, or carries
// a secret crosses: no hooks, permissions, `env`, `apiKeyHelper`, MCP
// servers, plugins, status lines, `notify`, providers, or profiles. Every
// value is checked, and a value that fails a check is dropped, so a bad
// file means fewer carried keys, never a failed call.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { VENDOR_EFFORT_LEVELS } from "@aio/contracts";
import { parse as parseToml } from "smol-toml";

/**
 * A model name or alias as a settings file gives it: `opus`,
 * `claude-opus-5-5[1m]`, `gpt-6.2-sol`, or a Bedrock or Vertex id with
 * `:`, `/`, or `@`. One line of plain characters, so it can't break out of
 * the file the engine writes.
 */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,199}$/;

/**
 * The `effortLevel` values that Claude Code 2.1.337 keeps in a settings
 * file. `max` is a session-only level: Claude Code drops it from
 * `effortLevel`, so the engine does too.
 */
const CLAUDE_SETTINGS_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh"];

/** The output styles that Claude Code 2.1.346 ships, as a settings file names them. */
const CLAUDE_BUILT_IN_STYLES: readonly string[] = [
  "default",
  "Default",
  "Explanatory",
  "Learning",
  "Concise",
];

/** The `maxEffortLevel` values: every level `--effort` takes. */
const CLAUDE_MAX_EFFORTS: readonly string[] = VENDOR_EFFORT_LEVELS.claude;

/** Claude Code's smallest auto-compact window, in tokens. */
const MIN_COMPACT_WINDOW = 100_000;

/** The most `modelSettings` entries a call carries. */
const MAX_MODEL_ENTRIES = 64;

type Check = (value: unknown) => boolean;

const isModel: Check = (v) => typeof v === "string" && MODEL_NAME.test(v);
const oneOf =
  (levels: readonly string[]): Check =>
  (v) =>
    typeof v === "string" && levels.includes(v);
const isWindow: Check = (v) => Number.isSafeInteger(v) && (v as number) >= MIN_COMPACT_WINDOW;

/**
 * The top-level Claude settings a review-user call carries, with the check
 * for each:
 *
 * - `effortLevel` and `maxEffortLevel`: the effort the model runs at, and
 *   its cap.
 * - `alwaysThinkingEnabled`: whether the model thinks at all.
 * - `model`: the model a call without `--model` runs. A tier's model still
 *   wins through `--model`.
 * - `autoCompactWindow`: how much context a long call keeps before it
 *   compacts.
 *
 * `modelSettings` carries the per-model forms of the same keys; see
 * `CLAUDE_MODEL_KEYS`. `outputStyle` crosses only as one of Claude Code's
 * own styles (`CLAUDE_BUILT_IN_STYLES`): a custom style is a file the
 * review user can't read. A review call runs with the account's style, as
 * the account's own sessions do. Left out on purpose: `fastMode`, which
 * changes speed and price, not the answer; and `fallbackModel` and
 * `advisorModel`, which name other models the call doesn't use for its
 * answer.
 */
const CLAUDE_KEYS: Readonly<Record<string, Check>> = {
  outputStyle: oneOf(CLAUDE_BUILT_IN_STYLES),
  effortLevel: oneOf(CLAUDE_SETTINGS_EFFORTS),
  maxEffortLevel: oneOf(CLAUDE_MAX_EFFORTS),
  alwaysThinkingEnabled: (v) => typeof v === "boolean",
  model: isModel,
  autoCompactWindow: isWindow,
};

/** The keys of one `modelSettings` entry a review-user call carries. */
const CLAUDE_MODEL_KEYS: Readonly<Record<string, Check>> = {
  effortLevel: oneOf(CLAUDE_SETTINGS_EFFORTS),
  maxEffortLevel: oneOf(CLAUDE_MAX_EFFORTS),
  autoCompactWindow: (v) => v === "auto" || isWindow(v),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The keys of `source` that `checks` lists and whose values pass their check. */
function pick(
  source: Record<string, unknown>,
  checks: Readonly<Record<string, Check>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, check] of Object.entries(checks)) {
    if (Object.hasOwn(source, key) && check(source[key])) out[key] = source[key];
  }
  return out;
}

/** `text` parsed as JSON when it holds an object, else `undefined`. */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The text of `file`, or `undefined` when it can't be read. */
function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The model settings a Claude call as the review user carries from the
 * account folder `dir`'s `settings.json`: the keys in `CLAUDE_KEYS` and
 * `CLAUDE_MODEL_KEYS` whose values pass their checks. A missing,
 * unreadable, or malformed file carries nothing.
 */
export function carriedClaudeSettings(dir: string): Record<string, unknown> {
  const text = readText(join(dir, "settings.json"));
  const source = text === undefined ? undefined : parseJsonObject(text);
  if (source === undefined) return {};
  const out = pick(source, CLAUDE_KEYS);
  const models = source.modelSettings;
  if (isRecord(models)) {
    const carried: Record<string, unknown> = {};
    let count = 0;
    for (const [name, entry] of Object.entries(models)) {
      if (count >= MAX_MODEL_ENTRIES) break;
      // `__proto__` and the like fail the name check: JSON.parse makes them own keys.
      if (!isModel(name) || Object.hasOwn(Object.prototype, name) || !isRecord(entry)) continue;
      const kept = pick(entry, CLAUDE_MODEL_KEYS);
      if (Object.keys(kept).length === 0) continue;
      carried[name] = kept;
      count += 1;
    }
    if (Object.keys(carried).length > 0) out.modelSettings = carried;
  }
  return out;
}

/** The provider Codex uses when the account names none. */
const CODEX_DEFAULT_PROVIDER = "openai";

/** The `model_verbosity` values Codex takes. */
const CODEX_VERBOSITY: readonly string[] = ["low", "medium", "high"];

/**
 * The Codex settings a review-user call carries, with the check for each:
 * `model`, `model_reasoning_effort` (the levels the engine passes with
 * `-c`), and `model_verbosity`. Left out on purpose: `model_provider` and
 * `model_providers`, which name endpoints and the variables that hold
 * their keys; `model_reasoning_summary`, which changes what Codex shows,
 * not how the model reasons; and `profile`, whose values the engine
 * resolves instead of copying.
 */
const CODEX_KEYS: Readonly<Record<string, Check>> = {
  model: isModel,
  model_reasoning_effort: oneOf(VENDOR_EFFORT_LEVELS.codex),
  model_verbosity: oneOf(CODEX_VERBOSITY),
};

/**
 * The `config.toml` lines a Codex call as the review user carries from the
 * account folder `dir`'s `config.toml`, one `KEY = "VALUE"` line each, or
 * an empty string. The account's active profile, when it names one, wins
 * over its top-level keys, as it does for Codex. The model stays behind
 * when the account uses a provider other than OpenAI's, since the review
 * user's Codex has only that one. A missing, unreadable, or malformed file
 * carries nothing.
 */
export function carriedCodexConfig(dir: string): string {
  const text = readText(join(dir, "config.toml"));
  if (text === undefined) return "";
  let root: Record<string, unknown>;
  try {
    root = parseToml(text) as Record<string, unknown>;
  } catch {
    return "";
  }
  const profiles = root.profiles;
  const name = root.profile;
  const profile =
    typeof name === "string" && isRecord(profiles) && Object.hasOwn(profiles, name)
      ? profiles[name]
      : undefined;
  const merged = { ...root, ...(isRecord(profile) ? profile : {}) };
  const carried = pick(merged, CODEX_KEYS);
  const provider = merged.model_provider ?? CODEX_DEFAULT_PROVIDER;
  if (provider !== CODEX_DEFAULT_PROVIDER) delete carried.model;
  return Object.entries(carried)
    .map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`)
    .join("");
}

/** How deep `@` imports in an account's `CLAUDE.md` nest, as Claude Code allows. */
const MAX_IMPORT_DEPTH = 5;

/** The most characters of instructions a review-user call carries. */
export const MAX_INSTRUCTIONS_CHARS = 256 * 1024;

/** An import line of a `CLAUDE.md` file: `@` and a path, alone on its line. */
const IMPORT_LINE = /^@(\S+)\s*$/;

/** A Markdown code fence line: three or more backticks or tildes. */
const FENCE = /^\s*(`{3,}|~{3,})/;

/** `path` with every link resolved, or `undefined` when it doesn't exist. */
function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The folders an account's instructions may import from: the account
 * folder, and the accounts tree around it when the folder is an account's
 * (`ACCOUNTS/VENDOR/NAME`, where `ACCOUNTS/AGENTS.md` holds the global
 * instructions).
 */
function importRoots(dir: string): string[] {
  const own = realPath(dir);
  if (own === undefined) return [];
  const tree = dirname(dirname(own));
  return basename(tree) === "accounts" ? [own, tree] : [own];
}

/** Whether `path` lies in one of `roots`. */
function inside(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/**
 * The account's instructions for a Claude call that can't load them from
 * the account folder itself: the account folder `dir`'s `CLAUDE.md` with
 * each import line (`@PATH`, alone on its line and outside a code fence)
 * replaced by the file it names, as Claude Code reads it. A relative path
 * is relative to the importing file, and `~/` is the home folder.
 *
 * The text crosses to a user that can't read the account's files, so an
 * import is kept only when it is a Markdown (`.md`) file that, with every
 * link resolved, lies in the account folder or its accounts tree. An
 * import that fails that check, can't be read, nests deeper than five
 * files, or repeats a file it is inside of is dropped. Empty when the
 * account has no `CLAUDE.md`. Cut at `MAX_INSTRUCTIONS_CHARS`.
 */
export function accountInstructions(dir: string): string {
  const roots = importRoots(dir);
  const expand = (file: string, depth: number, open: readonly string[]): string | undefined => {
    const text = readText(file);
    if (text === undefined) return undefined;
    let fence: string | null = null;
    return text
      .split("\n")
      .flatMap((line) => {
        const marker = FENCE.exec(line)?.[1];
        if (marker !== undefined) {
          if (fence === null) fence = marker[0] as string;
          else if (marker[0] === fence) fence = null;
          return [line];
        }
        if (fence !== null) return [line];
        const match = IMPORT_LINE.exec(line);
        if (!match) return [line];
        const target = match[1] as string;
        const named = target.startsWith("~/")
          ? join(homedir(), target.slice(2))
          : isAbsolute(target)
            ? target
            : resolve(dirname(file), target);
        const path = realPath(named);
        if (path === undefined || extname(path).toLowerCase() !== ".md") return [];
        if (!inside(path, roots)) return [];
        if (depth >= MAX_IMPORT_DEPTH || open.includes(path)) return [];
        const inner = expand(path, depth + 1, [...open, path]);
        return inner === undefined ? [] : [inner.replace(/\n+$/, "")];
      })
      .join("\n");
  };
  const main = realPath(join(dir, "CLAUDE.md"));
  if (main === undefined || !inside(main, roots)) return "";
  const text = expand(main, 0, [main]) ?? "";
  return text.length > MAX_INSTRUCTIONS_CHARS ? text.slice(0, MAX_INSTRUCTIONS_CHARS) : text;
}
