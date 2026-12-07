// The requirements inventory (`RunRequest.requirementsInventory`): one call
// before the find stage lists the requirements that the run's statement of
// intent makes of the change, each with its exact values, the words it comes
// from, and the changed paths that most likely implement it. Each reviewer
// then gets the requirements that its files implement. See "Requirements
// inventory" in the `docs/review-pipeline.md` file.
import type { RunIntent } from "@aio/contracts";
import { z } from "zod";
import { jsonInstruction } from "./schema.js";
import { intentSection } from "./templates.js";

/** One requirement of the statement of intent, as the engine keeps it. */
export const RequirementSchema = z.object({
  /** `R-01` and up. */
  id: z.string().min(1),
  /** The requirement in one sentence, with its exact values. */
  text: z.string().min(1),
  /** The words of the statement that the requirement comes from. */
  quote: z.string().min(1),
  /** Who observes the behavior, such as a user, a caller, or stored data. */
  actor: z.string().default(""),
  /** The changed files or folders that most likely implement it; empty when none is clear. */
  paths: z.array(z.string().min(1)).default([]),
  /** True when the statement implies the requirement without saying it. */
  inferred: z.boolean().default(false),
});
export type Requirement = z.infer<typeof RequirementSchema>;

/** The inventory call's answer. */
export const RequirementsOutputSchema = z.object({
  requirements: z.array(RequirementSchema),
  /** Pairs of statements that can't both hold, each in one sentence. */
  conflicts: z.array(z.string()).default([]),
});
export type RequirementsOutput = z.infer<typeof RequirementsOutputSchema>;

/** The JSON Schema that the inventory call's CLI gets. */
export const REQUIREMENTS_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["requirements", "conflicts"],
  properties: {
    requirements: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "text", "quote", "actor", "paths", "inferred"],
        properties: {
          id: { type: "string", description: "R-01 and up." },
          text: { type: "string", description: "The requirement in one sentence." },
          quote: { type: "string", description: "The exact words of the statement." },
          actor: { type: "string", description: "Who observes the behavior." },
          paths: {
            type: "array",
            items: { type: "string", description: "A changed file or folder." },
          },
          inferred: { type: "boolean" },
        },
      },
    },
    conflicts: {
      type: "array",
      items: { type: "string", description: "Two statements that can't both hold." },
    },
  },
} as const;

/** The most changed files the inventory prompt lists. */
export const INVENTORY_FILES_LIMIT = 500;

/** The inventory call's instructions. */
export const REQUIREMENTS_INVENTORY_RULES = [
  "List the requirements that this statement of intent makes of the change. Work from the statement and the file list alone; read no code.",
  "- One requirement for each behavior that a user, a caller, or stored data can observe. Keep exact values, limits, and listed cases in the words of the statement.",
  "- For each: `id` (R-01 and up), `text` in one sentence, `quote` (the words of the statement), `actor`, and `paths`: the changed files or folders that most likely implement it, or an empty list.",
  "- Mark a requirement `inferred` when the statement implies it without saying it. List under `conflicts` any two statements that can't both hold.",
  "- Leave out goals with no observable behavior, such as code quality.",
].join("\n");

/** The inventory call's prompt: the rules, the statement of intent, and the changed files. */
export function requirementsInventoryPrompt(input: {
  intent: RunIntent;
  files: readonly string[];
}): string {
  const listed = input.files.slice(0, INVENTORY_FILES_LIMIT).map((f) => `- ${f}`);
  const rest = input.files.length - listed.length;
  if (rest > 0) listed.push(`- ...and ${rest} more files.`);
  return [
    REQUIREMENTS_INVENTORY_RULES,
    "",
    intentSection(input.intent),
    `## Changed files\n\n${listed.join("\n")}\n`,
    jsonInstruction(REQUIREMENTS_OUTPUT_JSON_SCHEMA),
  ].join("\n");
}

/** Lowercase text with single spaces, so a quote matches across line breaks. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** The checked inventory: the requirements kept, those dropped and why, and the conflicts. */
export interface CheckedRequirements {
  requirements: Requirement[];
  dropped: { id: string; reason: string }[];
  conflicts: string[];
}

/**
 * Keeps each requirement whose quote is in the statement of intent, with
 * case and spacing ignored, and drops the rest, as the engine checks a
 * disprover's citation of intent.
 */
export function checkRequirements(
  output: RequirementsOutput,
  statement: string,
): CheckedRequirements {
  const text = normalize(statement);
  const requirements: Requirement[] = [];
  const dropped: CheckedRequirements["dropped"] = [];
  for (const r of output.requirements) {
    const quote = normalize(r.quote);
    if (quote !== "" && text.includes(quote)) requirements.push(r);
    else dropped.push({ id: r.id, reason: "The quote isn't in the statement of intent." });
  }
  return { requirements, dropped, conflicts: output.conflicts };
}

/** The run folder's record of the requirements inventory. */
export const REQUIREMENTS_FILE = "requirements.json";

/** The saved inventory: the checked requirements, or why the call failed. */
export type RequirementsRecord = CheckedRequirements & { failed?: string };

/** True when `file` is `path` or lies in the folder `path`. */
function holds(path: string, file: string): boolean {
  const folder = path.replace(/\/+$/, "");
  return file === folder || file.startsWith(`${folder}/`);
}

/**
 * The requirements that a reviewer gets: those whose paths hold one of its
 * files, and, for a broad reviewer such as a flow reviewer, those with no
 * path.
 */
export function requirementsFor(
  requirements: readonly Requirement[],
  reviewer: { files: readonly string[]; broad: boolean },
): Requirement[] {
  return requirements.filter((r) =>
    r.paths.length === 0
      ? reviewer.broad
      : r.paths.some((p) => reviewer.files.some((f) => holds(p, f))),
  );
}
