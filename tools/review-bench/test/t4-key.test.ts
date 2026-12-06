// The t4-pipeline answer key against findings that saved runs raised, so a
// change to the hints keeps the matches a person checked by hand.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadKey, matchesEntry, type MatchableFinding } from "../src/index.js";

const key = loadKey(join(import.meta.dirname, "../cases/t4-pipeline/key.json"));
const entry = (id: string) => {
  const found = key.entries.find((e) => e.id === id);
  if (!found) throw new Error(`The key has no ${id}.`);
  return found;
};
/** The key entries among `ids` that `finding` matches. */
const matched = (finding: MatchableFinding, ids: readonly string[]) =>
  ids.filter((id) => matchesEntry(finding, entry(id).match));

const DEACTIVATION = "src/server/deactivation/service.ts";
const UNDO = "src/server/undo/service.ts";

describe("K-03 and K-14 of the t4-pipeline key", () => {
  // Undo hands the Occurrence back first, then deactivation misses it: K-03.
  it.each<[string, MatchableFinding]>([
    [
      "F-0039 of the checklist A/B run",
      {
        title: "Deactivation leaves an Open Occurrence assigned to the Deactivated Member",
        file: DEACTIVATION,
        symbol: "leaveRotations",
        failureCase:
          "A completes; Chore edited to drop A; A undoes (Occurrence back on A); deactivate A: not blocked or handed off, so A stays Assignee.",
      },
    ],
    [
      "F-0009 of the standard benchmark run",
      {
        title: "Deactivation leaves Open Occurrences assigned to the Deactivated Member",
        file: DEACTIVATION,
        symbol: "leaveRotations",
        failureCase:
          "Rotation [A,B]: A completes, chore edited to [B], A undoes (Assignee A restored), Admin deactivates A > no block or handoff; Occurrence stays on A.",
      },
    ],
    [
      "F-0453 of the W5 run",
      {
        title:
          "Deactivation hands off only Open Occurrences of Chores whose Rotation holds the Member",
        file: DEACTIVATION,
        symbol: "leaveRotations",
        failureCase:
          "Undo reinserts the closed Occurrence with the History entry's original Assignee. When X is deactivated, nothing blocks it, so a live Chore keeps an Open Occurrence assigned to a Deactivated Member.",
      },
    ],
  ])("matches %s to K-03 only", (_name, finding) => {
    expect(matched(finding, ["K-03", "K-14"])).toEqual(["K-03"]);
  });

  // Deactivation first, then Undo revives a live Chore in a broken state: K-14.
  it.each<[string, MatchableFinding]>([
    [
      "F-0040 of the checklist A/B run",
      {
        title: "Undo can revive a finished Chore fixed to a Deactivated Member",
        file: UNDO,
        symbol: "undoAction",
        failureCase:
          "A completes one-off; edit fixes it to B; deactivate B (allowed, finished); A undoes: live Chore fixed to inactive B, and its Export fails Restore.",
      },
    ],
    [
      "F-0023 of the standard benchmark run",
      {
        title: "Deactivate, reactivate, Undo leaves a live Chore with an empty Rotation",
        file: UNDO,
        symbol: "undoAction",
        failureCase:
          "One-off rotating [B] completed; deactivate B; reactivate B; Undo in 10 min > live Chore, empty Rotation; Restore of its Export fails 'empty Rotation'.",
      },
    ],
    [
      "F-0162 of the W5 run",
      {
        title:
          "Deactivation empties the Rotation of a Finished One-off Chore, and Undo can reopen it with no Rotation",
        file: DEACTIVATION,
        symbol: "leaveRotations",
        failureCase:
          "An Admin deactivates A, and leaveRotations deletes every rotation_members row. C undoes the completion: the Open Occurrence comes back on a live rotating Chore whose Rotation is empty.",
      },
    ],
  ])("matches %s to K-14 only", (_name, finding) => {
    expect(matched(finding, ["K-03", "K-14"])).toEqual(["K-14"]);
  });

  it("matches neither to a stale Assignee that Undo restores before any deactivation", () => {
    const f0019: MatchableFinding = {
      title: "Undo restores old Assignee over a later reassignment edit",
      file: UNDO,
      symbol: "undoAction",
      failureCase:
        "A completes, Chore is edited to Fixed B (or Rotation without A), A undoes > Open Occurrence is A's. A can then be deactivated while still holding it.",
    };
    expect(matched(f0019, ["K-03", "K-14"])).toEqual([]);
  });
});
