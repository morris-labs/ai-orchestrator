// Test helpers for the Claude reviewer's brief (`runBriefReview`): its first
// call answers in prose, and a second call turns the prose into findings.
import { REVIEW_CONVERSION_JSON_SCHEMA } from "../../src/prompts/brief.js";

/** The marker around a test review's findings in its prose. */
const OPEN = "<!-- findings";
const CLOSE = "-->";

interface ReviewRequest {
  prompt: string;
  textAnswer?: boolean;
  output?: { json?: unknown };
}

/** True for the brief's first call, which answers in prose. */
export function isBriefCall(request: unknown): boolean {
  return (request as ReviewRequest).textAnswer === true;
}

/** True for the call that turns a brief review into findings. */
export function isConversionCall(request: unknown): boolean {
  return (request as ReviewRequest).output?.json === REVIEW_CONVERSION_JSON_SCHEMA;
}

/** A review in prose that carries `findings` for the conversion call to give back. */
export function reviewText(findings: readonly unknown[]): string {
  return `# Review\n\nThe review found ${findings.length} findings.\n\n${OPEN}\n${JSON.stringify(findings)}\n${CLOSE}\n`;
}

/** The findings that `reviewText` put in the review quoted by a conversion prompt. */
export function findingsInPrompt(prompt: string): unknown[] {
  const start = prompt.indexOf(OPEN);
  const end = prompt.indexOf(CLOSE, start);
  if (start < 0 || end < 0) return [];
  return JSON.parse(prompt.slice(start + OPEN.length, end)) as unknown[];
}

/**
 * Wraps a structured reviewer handler so it answers the brief too: the
 * brief's call gets the handler's findings as prose, and the conversion
 * call gets them back as the answer. Other calls go to the handler.
 */
export function briefAware<R extends { findings: readonly unknown[] }>(
  handler: (request: never) => R | Promise<R>,
): (request: never) => Promise<R | string | { findings: unknown[]; ledger: [] }> {
  return async (request) => {
    if (isConversionCall(request)) {
      return { findings: findingsInPrompt((request as ReviewRequest).prompt), ledger: [] };
    }
    const out = await handler(request);
    return isBriefCall(request) ? reviewText(out.findings) : out;
  };
}
