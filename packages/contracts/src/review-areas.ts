// The finder template a review run's reviewers get, and the review areas of
// the checklist template. See "Finder templates" in the
// `docs/review-pipeline.md` file.
import { z } from "zod";

/**
 * The prompt that file group and flow reviewers get at the `standard` depth.
 * `current`: the compact prompt that reports only P1 and P2 findings.
 * `checklist`: a directed checklist of review areas with no severity cutoff;
 * reviewers report every flaw with a failure case, and list in the ledger
 * the areas that they examined in each hunk.
 */
export const FinderTemplateSchema = z.enum(["current", "checklist"]);
export type FinderTemplate = z.infer<typeof FinderTemplateSchema>;

/** The template a request selects. Absent means `current`, as in runs that predate the option. */
export function finderTemplate(request: {
  finderTemplate?: FinderTemplate | undefined;
}): FinderTemplate {
  return request.finderTemplate ?? "current";
}

/**
 * The link capability of a server that forwards a run request's
 * `finderTemplate`. An older server drops the field and reviews with the
 * current template, so a client sends it only to a server that lists this.
 */
export const RUN_FINDER_TEMPLATE_CAPABILITY = "runs.finder-template.v1";

/** The checklist template's review areas, in the order the prompt lists them. */
export const REVIEW_AREAS = [
  "contract",
  "logic",
  "errors",
  "state",
  "access",
  "input",
  "exposure",
  "resources",
  "concurrency",
  "ui",
  "build",
  "intent",
] as const;
export const ReviewAreaSchema = z.enum(REVIEW_AREAS);
export type ReviewArea = z.infer<typeof ReviewAreaSchema>;

/**
 * The areas a flow reviewer gets. The other six are properties of one file,
 * which the file group reviewers own.
 */
export const FLOW_REVIEW_AREAS: readonly ReviewArea[] = [
  "contract",
  "errors",
  "state",
  "access",
  "concurrency",
  "intent",
];

/** True when `value` is a review area code. */
export function isReviewArea(value: unknown): value is ReviewArea {
  return typeof value === "string" && (REVIEW_AREAS as readonly string[]).includes(value);
}
