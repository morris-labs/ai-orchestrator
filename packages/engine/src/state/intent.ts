// The run's statement of intent. A pull request as the source has no text
// in the request: the engine reads the pull request's title and description
// when the run starts, and stores them in the request, so a resumed run and
// every later prompt read the same words.
import { INTENT_TEXT_LIMIT } from "@aio/contracts";
import type { PrInfo } from "../postpush/github.js";
import type { RunContext } from "./context.js";

async function addNotice(ctx: RunContext, notice: string): Promise<void> {
  if (ctx.state.notices?.includes(notice)) return;
  ctx.state.notices = [...(ctx.state.notices ?? []), notice];
  await ctx.persist();
}

/** The notice of a run that starts with no statement of intent. */
export const NO_INTENT_NOTICE =
  "The run has no statement of intent, so reviewers judge the change only against its own code, comments, and tests, and miss what it was meant to do but doesn't. Give one with --intent, --intent-file, or --intent-pr.";

/**
 * Fills a pull request intent's text from the request's `prNumber`, or from
 * the open pull request of the tip branch. When no pull request can be
 * read, the run goes on without intent and says so in a notice. A run with
 * no intent at all says so in a notice too.
 */
export async function resolveRunIntent(ctx: RunContext): Promise<void> {
  const intent = ctx.state.request.intent;
  if (!intent) {
    await addNotice(ctx, NO_INTENT_NOTICE);
    return;
  }
  if (intent.source !== "pull_request" || intent.text !== undefined) return;
  const github = ctx.deps.github;
  const repo = ctx.state.request.repoPath;
  let pr: PrInfo | null = null;
  try {
    if (github) {
      const branch = ctx.eng.tipRef ?? ctx.state.request.tip;
      pr = ctx.state.request.prNumber
        ? await github.viewPr(repo, ctx.state.request.prNumber)
        : branch
          ? await github.findOpenPr(repo, branch)
          : null;
    }
  } catch (error) {
    await addNotice(
      ctx,
      `The run couldn't read its pull request for the statement of intent, so reviewers work without one: ${(error as Error).message.slice(0, 200)}`,
    );
    return;
  }
  const text = [pr?.title?.trim() ?? "", pr?.body?.trim() ?? ""]
    .filter((part) => part !== "")
    .join("\n\n");
  if (!pr || text === "") {
    await addNotice(
      ctx,
      pr
        ? `Pull request #${pr.number} has no title or description, so reviewers work without a statement of intent.`
        : "The run found no pull request to read its statement of intent from, so reviewers work without one.",
    );
    return;
  }
  ctx.state.request.intent = { source: "pull_request", text: text.slice(0, INTENT_TEXT_LIMIT) };
  await ctx.persist();
}
