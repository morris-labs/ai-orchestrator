import { describe, expect, it } from "vitest";
import { HOME_PLACEHOLDER, REPO_PLACEHOLDER } from "../src/fixture.js";
import { SecretFound, Stripper, findSecrets } from "../src/strip.js";

/** A made-up GitHub token, put together at run time so no source file holds one. */
const FAKE_TOKEN = ["ghp", "_", "A".repeat(36)].join("");

describe("Stripper", () => {
  const stripper = new Stripper({
    repoPath: "/home/example-user/Bin/shop/",
    sessionIds: ["sess-0123456789", "short"],
  });

  it("replaces the repository path, other home folders, account names, and session IDs", () => {
    expect(
      stripper.text(
        "ran in /home/example-user/Bin/shop/src, read /home/other/x and /home/example-user/.ai-orchestrator/accounts/claude/work-account/settings.json for sess-0123456789",
      ),
    ).toBe(
      `ran in ${REPO_PLACEHOLDER}/src, read ${HOME_PLACEHOLDER}/x and ${HOME_PLACEHOLDER}/.ai-orchestrator/accounts/claude/account/settings.json for SESSION`,
    );
  });

  it("leaves a longer path that only starts with the repository path alone, apart from its home folder", () => {
    expect(stripper.text("/home/example-user/Bin/shop-old/x")).toBe(
      `${HOME_PLACEHOLDER}/Bin/shop-old/x`,
    );
  });

  it("skips a session ID too short to replace safely", () => {
    expect(stripper.text("a short note")).toBe("a short note");
  });

  it("strips every string in a value and drops the fields that name accounts and sessions", () => {
    expect(
      stripper.value({
        sessionId: "sess-0123456789",
        accountFolder: "/home/example-user/.ai-orchestrator/accounts/claude/a",
        nested: [{ account: "a", path: "/home/example-user/Bin/shop", n: 3 }],
      }),
    ).toEqual({ nested: [{ path: REPO_PLACEHOLDER, n: 3 }] });
  });
});

describe("findSecrets", () => {
  it("finds no secret in plain text", () => {
    expect(findSecrets("notes", "one\ntwo")).toEqual([]);
  });

  it("names the source and line of a secret, with the value redacted", () => {
    const matches = findSecrets("calls.json", `first\ntoken: ${FAKE_TOKEN}\n`);

    expect(matches).toEqual([{ source: "calls.json", line: 2, redacted: expect.any(String) }]);
    expect(matches[0]?.redacted).not.toContain(FAKE_TOKEN);
  });

  it("makes an error that lists the matches without their values", () => {
    const error = new SecretFound(findSecrets("calls.json", `token: ${FAKE_TOKEN}`));

    expect(error.message).toContain(
      "The fixture would hold 1 secret, so the export wrote nothing:",
    );
    expect(error.message).toContain("- calls.json:1: ");
    expect(error.message).not.toContain(FAKE_TOKEN);
  });
});
