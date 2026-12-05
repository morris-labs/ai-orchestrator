// Derived flows on a real change. Set AIO_FLOW_CORPUS to a repository and
// AIO_FLOW_RANGE to BASE..TIP to run it; it reads the repository with git
// and never changes it. Without the variables the test is skipped.
//
// The corpus it was written for is a household chores app with a SQL store,
// where Undo, chore edits, member deactivation, and Restore all write the
// occurrences table. Its worst bugs sat between those features.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { deriveFlows, isFlowSource } from "../../src/group/flows.js";

const repo = process.env.AIO_FLOW_CORPUS;
const range = process.env.AIO_FLOW_RANGE;

function git(...args: string[]): string {
  return execFileSync("git", ["-C", repo as string, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

describe.skipIf(!repo || !range)("derived flows on a corpus repository", () => {
  it("derives flows from the range's changed source files", () => {
    const [base, tip] = (range as string).split("..") as [string, string];
    const paths = git("diff", "--name-only", "--diff-filter=d", base, tip)
      .split("\n")
      .filter((p) => p && isFlowSource(p));
    const sources = paths.map((path) => ({ path, content: git("show", `${tip}:${path}`) }));
    const { flows, notes } = deriveFlows(sources);
    for (const flow of flows) {
      console.log(
        `${flow.id}: ${flow.title}\n  writers: ${flow.writers.join(", ")}\n  readers: ${flow.readers.join(", ")}\n  files: ${flow.files.length}`,
      );
    }
    for (const note of notes) console.log(`note: ${note}`);
    const expected = process.env.AIO_FLOW_EXPECT_TOGETHER?.split(",").filter(Boolean) ?? [];
    if (expected.length > 0) {
      // Every listed writer meets every other in at least one flow.
      expect(flows.some((f) => expected.every((w) => f.writers.includes(w)))).toBe(true);
    }
  });
});
