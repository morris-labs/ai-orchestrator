// Key terms match whole words, so a short term no longer credits a finding
// whose text only contains it inside another word.
import { describe, expect, it } from "vitest";
import { hits } from "../src/match.js";

describe("a key term", () => {
  it.each([
    ["EST", "The test request fails"],
    ["own", "The count is shown for unknown members, down the list"],
    ["cover", "The worker can recover"],
    ["turn", "The handler returns early"],
    ["ends", "It sends, appends, and extends"],
    ["exit 1", "pnpm exits with exit 127"],
    ["8", "The file is utf8"],
    ["pin", "Mapping skips the spinner"],
    ["list", "The listener leaks"],
    ["dead", "The deadline passes"],
    ["null", "The field is nullable"],
    ["HEAD", "The header is ahead"],
    ["order", "The border is red"],
    ["complet*", "The list is incomplete"],
    ["/\\bstart(s|ed|ing)?\\b/", "A restart during startup"],
    ["old Assignee", "The household Assignee"],
    ["any case", "In many cases"],
    ["count", "The account is locked"],
    ["limit*", "A delimiter splits it"],
    ["/\\b(exit|exits|status|code) 127\\b/", "It binds 127.0.0.1"],
  ])("%s doesn't hit inside other words: %s", (term, text) => {
    expect(hits(text, term)).toBe(false);
  });

  it.each([
    ["EST", "A time zone such as EST is refused"],
    ["own", "A member sees only their own badge"],
    ["turn", "The next turns skip a member"],
    ["exit 1", "The install script ends with exit 1."],
    ["timeZone", "isValidTimeZone accepts an alias"],
    ["old Assignee", "It writes the old assignee_id back"],
    ["deactivat*", "Undo revives a Chore of a Deactivated Member"],
    ["reorder*", "Reordered weekdays count as a change"],
    ["complet*", "A Chore completed today"],
    ["/\\bstart(s|ed|ing)?\\b/", "The server never starts"],
    ["/\\b(exit|exits|status|code) 127\\b/", "pnpm exits 127"],
    ["on `PATH`", "pnpm isn't on `PATH`"],
  ])("%s hits a whole word or its plural: %s", (term, text) => {
    expect(hits(text, term)).toBe(true);
  });
});
