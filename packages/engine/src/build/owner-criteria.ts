// The owner's criteria: the criteria the owner stated, word for word, which
// the Analyst records in its spec and the frozen plan keeps. Every seat hears
// them with the same precedence statement, so that a derived acceptance
// criterion, a defaulted answer, or the policy's wording never overrides
// what the owner asked for.
import type { OwnerCriterion } from "@aio/contracts";

/** What every seat hears about the owner's criteria and their rank. */
export const OWNER_PRECEDENCE =
  "These are the owner's criteria, in the owner's words. They rank above the acceptance criteria, which the planning team derived from them, above the defaulted answers, and above the repository policy's wording. Where one of those conflicts with an owner's criterion, follow the owner's criterion and name it, such as `owner criterion 3`, in your answer.";

/** The owner's criteria as a list, one `- ID: TEXT` line each. */
export function ownerCriteriaList(criteria: readonly OwnerCriterion[]): string {
  return criteria.map((c) => `- ${c.id}: ${c.text.replace(/\s+/g, " ").trim()}`).join("\n");
}

/** The owner's criteria with their precedence statement, or `""` when the owner stated none. */
export function ownerCriteriaText(criteria: readonly OwnerCriterion[] | undefined): string {
  if (!criteria || criteria.length === 0) return "";
  return `${OWNER_PRECEDENCE}\n\n${ownerCriteriaList(criteria)}`;
}

/** Text as the verbatim check compares it: one space for each run of white space, without emphasis marks. */
function normalized(text: string): string {
  return text.replace(/[*`]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * The indexes of the owner's criteria whose text appears in none of
 * `sources`, word for word. White space and Markdown emphasis don't count,
 * so a criterion that a brief wraps over several lines still matches.
 */
export function unquotedOwnerCriteria(
  criteria: readonly OwnerCriterion[],
  sources: readonly string[],
): number[] {
  const texts = sources.map(normalized);
  return criteria.flatMap((c, i) => {
    const text = normalized(c.text);
    return texts.some((source) => source.includes(text)) ? [] : [i];
  });
}
