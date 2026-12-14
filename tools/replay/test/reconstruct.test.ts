import { describe, expect, it } from "vitest";
import type { Commit } from "../src/git.js";
import { attribute, type CallSpan } from "../src/reconstruct.js";

/** A commit `sha` on `parent`, at `second` seconds past a fixed time. */
function commit(sha: string, parent: string, second: number, message = `change ${sha}`): Commit {
  return { sha, parent, message, at: new Date(Date.UTC(2026, 2, 1, 10, 0, second)).toISOString() };
}

function time(second: number, ms = 0): string {
  return new Date(Date.UTC(2026, 2, 1, 10, 0, second, ms)).toISOString();
}

function span(key: string, start: string | null, end: string | null, at: string): CallSpan {
  return { key, start, end, at };
}

describe("attribute", () => {
  it("gives a call the commits between its start and its end", () => {
    const commits = [commit("a", "base", 1), commit("b", "a", 2), commit("c", "b", 3)];
    const result = attribute("base", commits, [
      span("T1-attempt-1", "base", "b", time(2, 500)),
      span("T2-attempt-1", "b", "c", time(3, 500)),
    ]);

    expect(
      result.calls.get("T1-attempt-1")?.commits.map((c) => [c.commit.sha, c.committed]),
    ).toEqual([
      ["a", true],
      ["b", true],
    ]);
    expect(result.calls.get("T2-attempt-1")?.commits.map((c) => c.commit.sha)).toEqual(["c"]);
    expect(result.unattributed).toEqual([]);
  });

  it("gives an engine commit to the call that ended at its parent, as uncommitted changes", () => {
    const commits = [commit("a", "base", 5, "test(build): add the tests first for Demo")];
    const result = attribute("base", commits, [
      span("tests-first-round-1", "base", "base", time(4)),
    ]);

    expect(result.calls.get("tests-first-round-1")).toMatchObject({
      commits: [{ commit: { sha: "a" }, committed: false }],
      isolated: true,
    });
  });

  it("gives an engine commit to a call even inside a review run's time window", () => {
    // Commit dates have whole seconds, so a fast build's finish commit can
    // fall in the second the review run started.
    const commits = [commit("a", "base", 5, "chore(build): finish task T1, Cart total")];
    const result = attribute(
      "base",
      commits,
      [span("T1-attempt-1", "base", "base", time(5, 100))],
      [{ id: "run", from: time(5, 300), to: time(5, 900) }],
    );

    expect(result.calls.get("T1-attempt-1")?.commits.map((c) => c.commit.sha)).toEqual(["a"]);
    expect(result.reviews.get("run")).toEqual([]);
  });

  it("gives an agent commit inside a review run's time window to the run", () => {
    const commits = [commit("a", "base", 20, "fix(cart): round the total (F-0001)")];
    const result = attribute(
      "base",
      commits,
      [span("T1-attempt-1", "base", "base", time(5))],
      [{ id: "run", from: time(10), to: time(30) }],
    );

    expect(result.reviews.get("run")?.map((c) => c.sha)).toEqual(["a"]);
    expect(result.calls.get("T1-attempt-1")?.commits).toEqual([]);
  });

  it("marks calls that ended at the same commit as not isolated, and gives the commit to the first", () => {
    const commits = [commit("a", "base", 9, "test(build): add the tests first for Demo")];
    const result = attribute("base", commits, [
      span("tests-first-round-1", "base", "base", time(3)),
      span("coverage-check", "base", "base", time(6)),
    ]);

    expect(result.calls.get("tests-first-round-1")).toMatchObject({
      commits: [{ commit: { sha: "a" } }],
      isolated: false,
    });
    expect(result.calls.get("coverage-check")).toMatchObject({ commits: [], isolated: false });
    expect(result.calls.get("coverage-check")?.notes[0]).toContain("tests-first-round-1's patch");
  });

  it("keeps a call that ended after the commit away from it", () => {
    const commits = [commit("a", "base", 5, "test(build): add the tests first for Demo")];
    const result = attribute("base", commits, [span("late", "base", "base", time(30))]);

    expect(result.calls.get("late")?.commits).toEqual([]);
    expect(result.unattributed.map((c) => c.sha)).toEqual(["a"]);
  });

  it("sets the engine's own commits aside, and marks a call whose start isn't on the branch", () => {
    const commits = [commit("a", "base", 5, "chore(build): set task T2 aside")];
    const result = attribute("base", commits, [span("T1-attempt-1", "elsewhere", "a", time(6))]);

    expect(result.engineOwn.map((c) => c.sha)).toEqual(["a"]);
    expect(result.calls.get("T1-attempt-1")).toMatchObject({ commits: [], isolated: false });
    expect(result.calls.get("T1-attempt-1")?.notes[0]).toContain("its start elsewh");
  });
});
