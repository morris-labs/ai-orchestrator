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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveReviewEffort, VENDOR_EFFORT_LEVELS, type Effort } from "@aio/contracts";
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
 * `CLAUDE_MODEL_KEYS`. Left out on purpose: `outputStyle`, which shapes
 * the owner's own sessions and kept reviewers short; `fastMode`, which
 * changes speed and price, not the answer; and `fallbackModel` and
 * `advisorModel`, which name other models the call doesn't use for its
 * answer.
 */
const CLAUDE_KEYS: Readonly<Record<string, Check>> = {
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

/**
 * The effort the account folder `dir`'s settings give `model`: its
 * `modelSettings` entry's `effortLevel`, else the top-level `effortLevel`,
 * as a level the model takes (`resolveReviewEffort`). Undefined when the
 * settings name none. Claude Code 2.1.346 ignores a top-level effort from
 * the user settings file for Sonnet, so the adapter passes this with
 * `--effort`.
 */
export function accountClaudeEffort(dir: string, model?: string): Effort | undefined {
  const carried = carriedClaudeSettings(dir);
  const models = carried.modelSettings as Record<string, Record<string, unknown>> | undefined;
  const level = (model ? models?.[model]?.effortLevel : undefined) ?? carried.effortLevel;
  if (typeof level !== "string") return undefined;
  return resolveReviewEffort(level as Effort, "claude", model).effort;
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
