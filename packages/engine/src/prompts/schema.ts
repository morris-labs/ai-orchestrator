// The JSON shapes the prompts ask each vendor to return. They mirror the
// output schemas in `core.ts` and the vendor finding in the contracts.

import {
  FindingKindSchema,
  GainSchema,
  ImpactSchema,
  ReachSchema,
  SEVERITY_FIELD_NAMES,
} from "@aio/contracts";

/** The severity fields a reviewer returns in place of a label; the engine computes the label. */
const SEVERITY_FIELD_PROPERTIES = {
  impact: { enum: ImpactSchema.options, description: "What goes wrong." },
  reach: {
    enum: ReachSchema.options,
    description: "Who can make it happen, with what steps. Not how often.",
  },
  gain: {
    enum: GainSchema.options,
    description: "Only for access_without_authorization: what the caller gets.",
  },
  kind: { enum: FindingKindSchema.options },
} as const;

const FINDING_SCHEMA = {
  type: "object",
  required: [
    "impact",
    "reach",
    "kind",
    "title",
    "file",
    "lines",
    "failure_case",
    "category",
    "introduced",
  ],
  properties: {
    ...SEVERITY_FIELD_PROPERTIES,
    title: { type: "string", description: "One-line descriptive title." },
    file: { type: "string", description: "Path relative to the repository root." },
    symbol: {
      type: "string",
      description:
        "The function, class, or other symbol the finding is about, when you can name one.",
    },
    lines: {
      type: "array",
      items: { type: "integer", minimum: 1 },
      minItems: 2,
      maxItems: 2,
      description: "First and last line, inclusive, in the tip version of the file.",
    },
    failure_case: {
      type: "string",
      description: "Input X or state Y leads to incorrect behavior Z.",
    },
    category: {
      type: "string",
      description:
        "correctness, error-handling, security, data-exposure, resource, performance, concurrency, or maintainability.",
    },
    introduced: {
      type: "boolean",
      description: "True when the change under review introduced the flaw.",
    },
  },
} as const;

export const REVIEW_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["findings", "ledger"],
  properties: {
    findings: { type: "array", items: FINDING_SCHEMA },
    ledger: {
      type: "array",
      items: {
        type: "object",
        required: ["hunkId", "verdict", "reason"],
        properties: {
          hunkId: { type: "string" },
          verdict: { enum: ["findings", "sound"] },
          reason: { type: "string", description: "One line." },
        },
      },
    },
  },
} as const;

export const SWEEP_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["findings"],
  properties: { findings: { type: "array", items: FINDING_SCHEMA } },
} as const;

export const VERIFY_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["verdict", "verification", "evidence", "presentAtBase", "script"],
  properties: {
    verdict: {
      enum: ["confirmed", "disproved", "unverified", "intent_question"],
      description:
        "unverified when your tools failed and the code alone doesn't settle the finding. intent_question when the code and its own tests or comments agree but a higher source of intent says otherwise.",
    },
    question: {
      type: "string",
      description: "With intent_question only: what a person must decide, quoting both sources.",
    },
    severityChanges: {
      type: "array",
      description:
        "Severity field changes, each with the evidence for the new value. Omit to keep the fields.",
      items: {
        type: "object",
        required: ["field", "value", "reason"],
        properties: {
          field: { enum: SEVERITY_FIELD_NAMES },
          value: { type: "string", description: "One of the field's values." },
          reason: { type: "string", description: "The evidence for the new value." },
        },
      },
    },
    verification: { enum: ["script", "code-reading"] },
    evidence: { type: "string", description: "What you ran or read, and what it showed." },
    presentAtBase: {
      type: "boolean",
      description: "True when the same flaw exists in the base worktree.",
    },
    severity: {
      enum: ["P1", "P2", "P3", "nit"],
      description:
        "Only for a confirmed finding shown without severity fields: its severity, when it differs from the reported one. Omit otherwise.",
    },
    script: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          required: ["path"],
          properties: {
            path: { type: "string", description: "Relative to the scratch directory." },
            interpreter: { type: "string", description: "Such as python3, node, or bash." },
            content: {
              type: "string",
              description:
                "The script's text, when you couldn't write the file. The engine writes it to path.",
            },
            runsCode: {
              type: "boolean",
              description:
                "True when the script runs the changed code (imports it, calls it, or starts the program); false when it only reads source text.",
            },
          },
        },
      ],
    },
    disproofBasis: {
      enum: ["cannot_happen", "by_design", "not_worth_fixing"],
      description:
        "With disproved only: cannot_happen when the failure can never occur; by_design when it occurs and is intended, which needs designCitation; not_worth_fixing, for a triage call only, when it occurs but costs too little to fix; the engine takes it as a concession that the failure occurs and confirms the finding as a nit.",
    },
    designCitation: {
      type: "object",
      description:
        "With a by_design disproof only: the source that makes the behavior intended. The engine checks that quote appears there.",
      required: ["source", "location", "quote"],
      properties: {
        source: {
          enum: ["intent", "adr", "base_code"],
          description:
            "intent: the statement of intent. adr: an architecture decision record. base_code: code or docs at the base checkout.",
        },
        location: {
          type: "string",
          description: "The file path relative to the repository, or intent.",
        },
        quote: { type: "string", description: "The exact words from the source." },
      },
    },
    members: {
      type: "array",
      description: "One entry per other report in the finding's cluster, when it has any.",
      items: {
        type: "object",
        required: ["id", "verdict", "evidence"],
        properties: {
          id: { type: "string", description: "The other report's id." },
          verdict: {
            enum: ["confirmed", "disproved", "unverified", "differs", "intent_question"],
            description:
              "differs when the report describes another flaw or other code. intent_question under the same rule as the finding's own verdict.",
          },
          evidence: { type: "string", description: "What you read for this report." },
          question: {
            type: "string",
            description:
              "With intent_question only: what a person must decide, quoting both sources.",
          },
          severityChanges: {
            type: "array",
            description:
              "With confirmed only: field changes for this report, each with its evidence.",
            items: {
              type: "object",
              required: ["field", "value", "reason"],
              properties: {
                field: { type: "string" },
                value: { type: "string" },
                reason: { type: "string" },
              },
            },
          },
        },
      },
    },
  },
} as const;

export const VERIFY_BATCH_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      description: "One entry for each finding id you were given.",
      items: {
        type: "object",
        required: ["id", ...VERIFY_OUTPUT_JSON_SCHEMA.required],
        properties: {
          id: { type: "string", description: "The finding id." },
          ...VERIFY_OUTPUT_JSON_SCHEMA.properties,
        },
      },
    },
  },
} as const;

export const CLUSTER_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["causes", "rationale"],
  properties: {
    causes: {
      type: "array",
      items: {
        type: "object",
        required: ["title", "summary", "findingIds", "fixOrder"],
        properties: {
          title: { type: "string", description: "Short name of the root cause. Max 80 chars." },
          summary: {
            type: "string",
            description: "What the findings share and the fix. Max 200 chars.",
          },
          findingIds: { type: "array", items: { type: "string", description: "Finding id." } },
          fixOrder: { type: "integer", minimum: 1, description: "1 is the first fix." },
        },
      },
    },
    rationale: { type: "string", description: "Why this fix order. Max 200 chars." },
  },
} as const;

export const FIX_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["fixed", "notFixed", "summary"],
  properties: {
    fixed: { type: "array", items: { type: "string", description: "Finding id." } },
    notFixed: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "reason"],
        properties: { id: { type: "string" }, reason: { type: "string" } },
      },
    },
    summary: { type: "string" },
  },
} as const;

export const CONFIRM_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["incomplete", "findings"],
  properties: {
    incomplete: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "reason"],
        properties: { id: { type: "string" }, reason: { type: "string" } },
      },
    },
    findings: { type: "array", items: FINDING_SCHEMA },
  },
} as const;

/**
 * The longest each text field can be at the `standard` depth, in characters.
 * Agents read these fields, so they carry claims and facts, not narration. The
 * limits are guidance: the engine doesn't cut a field that decides a verdict.
 */
export const TERSE_LIMITS = {
  title: 80,
  failureCase: 160,
  evidence: 200,
  reason: 100,
  summary: 200,
} as const;

/** The failure case length a checklist reviewer gets: room for the steps, the wrong result, and the expected one. */
export const CHECKLIST_FAILURE_CASE_LIMIT = 240;

const TERSE_FINDING_SCHEMA = {
  ...FINDING_SCHEMA,
  properties: {
    ...FINDING_SCHEMA.properties,
    title: { type: "string", description: `Short claim. Max ${TERSE_LIMITS.title} chars.` },
    file: { type: "string", description: "Repo-relative path." },
    symbol: { type: "string" },
    lines: { ...FINDING_SCHEMA.properties.lines, description: "First, last, in the tip." },
    failure_case: {
      type: "string",
      description: `input > wrong result. Max ${TERSE_LIMITS.failureCase} chars.`,
    },
    category: {
      type: "string",
      description:
        "correctness, error-handling, security, data-exposure, resource, performance, concurrency, or maintainability.",
    },
    introduced: { type: "boolean", description: "False if at base." },
  },
} as const;

const TERSE_REASON = { type: "string", description: `Max ${TERSE_LIMITS.reason} chars.` } as const;

export const TERSE_REVIEW_SCHEMA = {
  ...REVIEW_OUTPUT_JSON_SCHEMA,
  properties: {
    findings: { type: "array", items: TERSE_FINDING_SCHEMA },
    ledger: {
      type: "array",
      items: {
        ...REVIEW_OUTPUT_JSON_SCHEMA.properties.ledger.items,
        properties: {
          hunkId: { type: "string" },
          verdict: { enum: ["findings", "sound"] },
          reason: TERSE_REASON,
        },
      },
    },
  },
} as const;

/**
 * The review schema of the checklist finder template: a finding's
 * `category` is an area code, and each ledger entry lists the areas that the
 * reviewer examined in the hunk. `areas` are the reviewer's own areas.
 */
export function checklistReviewSchema(areas: readonly string[]) {
  return {
    ...TERSE_REVIEW_SCHEMA,
    properties: {
      findings: {
        type: "array",
        items: {
          ...TERSE_FINDING_SCHEMA,
          properties: {
            ...TERSE_FINDING_SCHEMA.properties,
            failure_case: {
              type: "string",
              description: `One failure: input or steps > wrong result; expected: right result. Max ${CHECKLIST_FAILURE_CASE_LIMIT} chars.`,
            },
            category: {
              enum: areas,
              description: "The checklist area code.",
            },
          },
        },
      },
      ledger: {
        type: "array",
        items: {
          type: "object",
          required: ["hunkId", "areas", "verdict", "reason"],
          properties: {
            hunkId: { type: "string" },
            areas: { type: "array", items: { enum: areas } },
            verdict: { enum: ["findings", "sound"] },
            reason: TERSE_REASON,
          },
        },
      },
    },
  } as const;
}

export const TERSE_SWEEP_SCHEMA = {
  ...SWEEP_OUTPUT_JSON_SCHEMA,
  properties: { findings: { type: "array", items: TERSE_FINDING_SCHEMA } },
} as const;

const TERSE_VERIFY_PROPERTIES = {
  ...VERIFY_OUTPUT_JSON_SCHEMA.properties,
  evidence: {
    type: "string",
    description: `file:line and a minimal fact. Max ${TERSE_LIMITS.evidence} chars.`,
  },
  presentAtBase: { type: "boolean" },
} as const;

export const TERSE_VERIFY_SCHEMA = {
  ...VERIFY_OUTPUT_JSON_SCHEMA,
  properties: TERSE_VERIFY_PROPERTIES,
} as const;

export const TERSE_VERIFY_BATCH_SCHEMA = {
  type: "object",
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        required: ["id", ...VERIFY_OUTPUT_JSON_SCHEMA.required],
        properties: { id: { type: "string" }, ...TERSE_VERIFY_PROPERTIES },
      },
    },
  },
} as const;

const TERSE_REASONS = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "reason"],
    properties: { id: { type: "string" }, reason: TERSE_REASON },
  },
} as const;

export const TERSE_FIX_SCHEMA = {
  ...FIX_OUTPUT_JSON_SCHEMA,
  properties: {
    fixed: { type: "array", items: { type: "string" } },
    notFixed: TERSE_REASONS,
    summary: { type: "string", description: `Max ${TERSE_LIMITS.summary} chars.` },
  },
} as const;

export const TERSE_CONFIRM_SCHEMA = {
  ...CONFIRM_OUTPUT_JSON_SCHEMA,
  properties: {
    incomplete: TERSE_REASONS,
    findings: { type: "array", items: TERSE_FINDING_SCHEMA },
  },
} as const;

/** The answer line of `terseJsonInstruction`, before its schema. */
const TERSE_JSON_ANSWER = "Answer with one JSON object and nothing else, no code fence.";

/** The answer line of `jsonInstruction`. */
const JSON_ANSWER =
  "Answer with exactly one JSON object and nothing else: no prose before or after it, no code fence.";

/** The answer line for a call whose CLI enforces the schema through an answer tool. */
const TOOL_ANSWER =
  "When your work is done, give your answer by calling the StructuredOutput tool once. Don't print the answer as text.";

/** The closing instruction of a compact prompt: the schema on one line. */
export function terseJsonInstruction(schema: object): string {
  return `${TERSE_JSON_ANSWER} Schema: ${JSON.stringify(schema)}`;
}

/** The closing instruction of every prompt: answer with one JSON object of this schema. */
export function jsonInstruction(schema: object): string {
  return [JSON_ANSWER, "It must match this JSON schema:", JSON.stringify(schema, null, 2)].join(
    "\n",
  );
}

/**
 * `prompt` for a CLI that takes its answer through a `StructuredOutput`
 * tool (Claude Code with `--json-schema`): the last answer line of
 * `jsonInstruction` or `terseJsonInstruction` becomes a line that asks for
 * the tool, and the schema stays. Told to answer in text, a Claude
 * reviewer printed its whole answer, was told to call the tool, and wrote
 * the answer again. A prompt without either line is returned unchanged.
 */
export function toolAnswerPrompt(prompt: string): string {
  for (const line of [JSON_ANSWER, TERSE_JSON_ANSWER]) {
    const at = prompt.lastIndexOf(line);
    if (at >= 0) return `${prompt.slice(0, at)}${TOOL_ANSWER}${prompt.slice(at + line.length)}`;
  }
  return prompt;
}
