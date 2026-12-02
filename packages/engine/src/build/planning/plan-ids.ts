// Plan IDs in a planning seat's answer. A seat can derive an ID from text
// that holds other characters, such as `#3-AC1` from an issue number. The
// engine normalizes each ID field before it checks the answer, so such an
// answer never costs another call, and every consumer of the ID, such as
// task file names, test names, and the test lock, gets an ID in plan form.
import { normalizePlanId } from "@aio/contracts";

type Answer = Record<string, unknown>;

/** The answer with its IDs normalized, and each ID it changed, from the raw ID. */
export interface NormalizedAnswer {
  answer: Answer;
  renamed: Record<string, string>;
}

/**
 * Normalizes the plan IDs in `seat`'s answer with `normalizePlanId`: the
 * Analyst's owner's criterion and criterion IDs and the criteria its
 * questions name, and the Architect's milestone and task IDs and every ID
 * they name. One raw ID always becomes the same plan ID, so references
 * between fields still match. Fields of the wrong type stay as they are for
 * the schema to refuse.
 */
export function normalizeAnswerIds(seat: string, answer: Answer): NormalizedAnswer {
  const renamed: Record<string, string> = {};
  const id = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const normalized = normalizePlanId(value);
    if (normalized !== value) renamed[value] = normalized;
    return normalized;
  };
  const ids = (value: unknown): unknown => (Array.isArray(value) ? value.map(id) : value);
  const each = (value: unknown, fix: (item: Answer) => Answer): unknown =>
    Array.isArray(value) ? value.map((item) => (isObject(item) ? fix(item) : item)) : value;
  const fixFields = (item: Answer, fields: Record<string, (value: unknown) => unknown>): Answer => {
    const out = { ...item };
    for (const [field, fix] of Object.entries(fields)) {
      if (field in out) out[field] = fix(out[field]);
    }
    return out;
  };

  let out: Answer;
  if (seat === "analyst") {
    out = fixFields(answer, {
      ownerCriteria: (v) => each(v, (c) => fixFields(c, { id })),
      criteria: (v) => each(v, (c) => fixFields(c, { id })),
      questions: (v) => each(v, (q) => fixFields(q, { conflictsWith: id })),
    });
  } else if (seat === "architect") {
    out = fixFields(answer, {
      milestones: (v) => each(v, (m) => fixFields(m, { id, tasks: ids })),
      tasks: (v) => each(v, (t) => fixFields(t, { id, criteria: ids, dependsOn: ids })),
    });
  } else {
    out = answer;
  }
  return { answer: out, renamed };
}

function isObject(value: unknown): value is Answer {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
