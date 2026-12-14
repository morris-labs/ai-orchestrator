// The identity of the prompt templates that a run used, derived from the
// prompts it saved under `rounds/N/calls/*.prompt.txt`.
//
// The engine builds its prompts in code, so no template text exists apart
// from the prompts themselves. A saved prompt mixes template text with run
// data: the diff, file paths, findings, and the checkout. For each kind of
// call, the lines that every prompt of that kind shares are the template,
// together with data that stays fixed for one case, such as the intent
// brief. The identity hashes those shared lines after it replaces the
// checkout path, the run ID, and commit hashes with placeholders and drops
// the findings' text (see `normalizedLines()`), so that a kind with one
// prompt, such as one verify batch, doesn't hash the run's findings.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { callKind } from "./cost.js";

/** The template hash of one kind of call. */
export interface PromptKindIdentity {
  /** How many saved prompts of the kind the run has. */
  prompts: number;
  /**
   * A short hash of the lines that every prompt of the kind shares, or
   * `NO_SHARED_LINES` when they share no line with text.
   */
  hash: string;
}

export interface PromptIdentity {
  /** A short hash over every kind's hash, or `null` when the run saved no prompts. */
  id: string | null;
  kinds: Record<string, PromptKindIdentity>;
}

const SUFFIX = ".prompt.txt";

/**
 * The hash of a kind whose prompts share no line with text. Hashing no text
 * would give the SHA-256 of empty input, which looks like a template hash
 * and matches every other kind with nothing in common.
 */
export const NO_SHARED_LINES = "no-shared-lines";

/**
 * The kind of call a saved prompt's key names. A follow-up in the same
 * session, such as a ledger or script follow-up, gets a kind of its own:
 * its prompt shares no template text with the first call's.
 */
export function promptKind(key: string): string {
  if (/^find-.*-ledger\d+$/.test(key)) return "ledger follow-up";
  // A second finder pass uses the other finder template.
  if (/^find-.*-pass2$/.test(key)) return "find (second pass)";
  if (/^verify-.*-script$/.test(key)) return "verify script follow-up";
  if (/^verify-.*-missing$/.test(key)) return "verify follow-up";
  if (/^triage-.*-missing$/.test(key)) return "triage follow-up";
  return callKind(key);
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** The run's checkout path and run ID, as its `state.json` file saves them. */
function readRunNames(runDir: string): { repo?: string; runId?: string } {
  const file = join(runDir, "state.json");
  if (!existsSync(file)) return {};
  try {
    const state = JSON.parse(readFileSync(file, "utf8")) as {
      id?: unknown;
      request?: { repoPath?: unknown };
    };
    const repo = state.request?.repoPath;
    return {
      ...(typeof repo === "string" && repo !== "" ? { repo } : {}),
      ...(typeof state.id === "string" && state.id !== "" ? { runId: state.id } : {}),
    };
  } catch {
    return {};
  }
}

const FINDING_ID = /\bF-\d{3,}\b/;
/** A finding's heading in a batch prompt, `### F-0001`, or its `Id:` line in a verify prompt. */
const FINDING_BLOCK = /^(?:### |Id: )F-\d{3,}\b/;
/** A finding's list item, such as `- F-0001 P2 src/a.ts:1-2 Title`. */
const FINDING_ITEM = /^\s*- F-\d{3,}\b/;
const UNTRUSTED_OPEN = "<<<UNTRUSTED_DATA";
const UNTRUSTED_CLOSE = "UNTRUSTED_DATA>>>";
const COMMIT = /\b[0-9a-f]{7,40}\b/g;

/**
 * The lines of a saved prompt with the run's own names replaced and its
 * findings dropped, as the engine's templates write them:
 *
 * - A finding's block, from its `### F-0001` heading or `Id: F-0001` line up
 *   to a blank line or a heading.
 * - A finding's list item, `- F-0001 ...`, with the indented lines under it.
 * - Any other line that names a finding ID, alone.
 *
 * An untrusted-data fence in a finding is dropped whole, blank lines
 * included. Template text right after a finding, such as a rule line with no
 * blank line before it, stays.
 */
function normalizedLines(
  text: string,
  repo: string | undefined,
  runIds: readonly string[],
): string[] {
  let t = text;
  if (repo) t = t.split(repo).join("<REPO>");
  for (const id of runIds) if (id) t = t.split(id).join("<RUN>");
  t = t.replace(COMMIT, "<SHA>");
  const out: string[] = [];
  let finding: "block" | "item" | null = null;
  let fenced = false;
  for (const line of t.split("\n")) {
    if (fenced) {
      if (line.trim() === UNTRUSTED_CLOSE) fenced = false;
      continue;
    }
    if (FINDING_BLOCK.test(line)) finding = "block";
    else if (FINDING_ITEM.test(line)) finding = "item";
    else if (finding !== null && line.trim() === UNTRUSTED_OPEN) fenced = true;
    else if (finding === "block" && line.trim() !== "" && !line.startsWith("#")) continue;
    else if (finding === "item" && /^\s/.test(line) && line.trim() !== "") continue;
    else {
      finding = null;
      if (!FINDING_ID.test(line)) out.push(line);
    }
  }
  return out;
}

/** The lines of the first prompt that every other prompt has too, in the first prompt's order. */
function sharedLines(prompts: readonly string[][]): string[] {
  const [first, ...rest] = prompts;
  if (!first) return [];
  const sets = rest.map((p) => new Set(p));
  return first.filter((line) => sets.every((s) => s.has(line)));
}

/** Derives the prompt identity of the run in `runDir` from its saved prompts. */
export function promptIdentity(runDir: string): PromptIdentity {
  // A copied run folder keeps its run ID in its prompts under another name.
  const { repo, runId } = readRunNames(runDir);
  const runIds = [...new Set([runId ?? "", basename(runDir)])].sort((a, b) => b.length - a.length);
  const byKind = new Map<string, string[][]>();
  const roundsDir = join(runDir, "rounds");
  const rounds = existsSync(roundsDir) ? readdirSync(roundsDir).sort() : [];
  for (const round of rounds) {
    const calls = join(roundsDir, round, "calls");
    if (!existsSync(calls)) continue;
    for (const name of readdirSync(calls).sort()) {
      if (!name.endsWith(SUFFIX)) continue;
      const kind = promptKind(name.slice(0, -SUFFIX.length));
      const lines = normalizedLines(readFileSync(join(calls, name), "utf8"), repo, runIds);
      const list = byKind.get(kind) ?? [];
      list.push(lines);
      byKind.set(kind, list);
    }
  }
  const kinds: Record<string, PromptKindIdentity> = {};
  for (const kind of [...byKind.keys()].sort()) {
    const prompts = byKind.get(kind) ?? [];
    const shared = sharedLines(prompts);
    const hash = shared.some((line) => line.trim() !== "")
      ? shortHash(shared.join("\n"))
      : NO_SHARED_LINES;
    kinds[kind] = { prompts: prompts.length, hash };
  }
  const names = Object.keys(kinds);
  if (names.length === 0) return { id: null, kinds };
  return {
    id: shortHash(names.map((k) => `${k}\0${kinds[k]?.hash}`).join("\n")),
    kinds,
  };
}
