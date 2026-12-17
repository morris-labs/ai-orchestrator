// The checklist finder template: the prompt that file group and flow
// reviewers get at the standard depth when a run selects it.
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema } from "../../src/core.js";
import {
  continuationPrompt,
  ledgerFollowUpPrompt,
  CLAUDE_REVIEWER_SYSTEM,
  finderPrompt,
  finderPromptParts,
  type FinderPromptInput,
} from "../../src/prompts/templates.js";

const range = { repoPath: "/repo", baseSha: "aaaaaaa", tipSha: "bbbbbbb", tipRef: "feature" };

const base: FinderPromptInput = {
  range,
  round: 1,
  groupId: "G07",
  files: ["shop/orders.py"],
  hunks: [{ id: "G07-H01", file: "shop/orders.py", start: 10, end: 20 }],
  diff: "+total = 0",
  focusAreas: null,
  findingsLog: [],
  policySection: "",
  standard: true,
  template: "checklist",
};

const flowInput: FinderPromptInput = {
  ...base,
  groupId: null,
  files: ["shop/orders.py", "shop/undo.py"],
  flow: { title: "Undo an edit", brief: "Edit writes chores; undo reads them back." },
};

/** The JSON schema at the end of a compact prompt. */
function schemaOf(prompt: string): {
  properties: {
    findings: { items: { properties: { category: { enum?: string[]; description: string } } } };
    ledger: { items: { required: string[]; properties: { areas: { items: { enum: string[] } } } } };
  };
} {
  return JSON.parse(prompt.slice(prompt.indexOf("Schema: ") + "Schema: ".length));
}

describe("the checklist file group reviewer", () => {
  const prompt = finderPrompt(base);

  it("tells the reviewer to leave tests, builds, scripts, and labels to other stages", () => {
    expect(prompt.startsWith("You review a code change for defects.")).toBe(true);
    expect(prompt).toContain("- Don't run the test suite, the build, the install, or the program.");
    expect(prompt).toContain("- Don't write or run reproduction scripts or tests.");
    expect(prompt).toContain(
      "- Don't assign a severity label, suggest fixes, or comment on style.",
    );
  });

  it("asks the questions of all 12 areas", () => {
    for (const area of [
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
    ]) {
      expect(prompt).toContain(`- \`${area}\` (`);
    }
    expect(prompt).toContain("Does every way in pass the");
  });

  it("asks about display modes, key events, and assistive technology in interface code", () => {
    const ui = prompt.split("\n").find((line) => line.startsWith("- `ui` ("));
    expect(ui).toBeDefined();
    expect(ui).toMatch(/forced colors/);
    expect(ui).toMatch(/key/);
    expect(ui).toMatch(/assistive technology/);
    expect(ui).toMatch(/every platform/);
  });

  it("has no severity cutoff and no severity table", () => {
    expect(prompt).toContain("Report every flaw for which you can state a failure case.");
    expect(prompt).not.toMatch(/P1 or P2/);
    expect(prompt).not.toMatch(/\bP[123]:/);
    expect(prompt).toContain("- `reach`: `default_path` (");
    expect(prompt).toContain("Reach counts the steps");
  });

  it("names the review, the hunks, the closed findings, and the diff after the static part", () => {
    expect(prompt).toContain("Review file group G07 in round 1: aaaaaaa..bbbbbbb in /repo.");
    expect(prompt.indexOf("## This review")).toBeGreaterThan(prompt.indexOf("## Ledger"));
    expect(prompt).toContain("- G07-H01: shop/orders.py lines 10-20");
    expect(prompt).toContain(
      "## Closed findings\n\nReport one again only if the flaw remains after its fix.\n\nNone.",
    );
    expect(prompt).toContain("+total = 0");
    expect(prompt).not.toContain("## Repository policy");
    expect(prompt).not.toContain("## Intent");
  });

  it("asks for the areas of each hunk in the ledger, and an area code as the category", () => {
    expect(prompt).toContain(
      "A `sound` reason never describes a flaw, a gap, an exception, or a doubt.",
    );
    const schema = schemaOf(prompt);
    expect(schema.properties.ledger.items.required).toContain("areas");
    expect(schema.properties.ledger.items.properties.areas.items.enum).toHaveLength(12);
    expect(schema.properties.findings.items.properties.category.description).toBe(
      "The checklist area code.",
    );
  });

  it("is the same static text for every group, so a vendor can cache it", () => {
    const other = finderPrompt({
      ...base,
      groupId: "G08",
      hunks: [{ id: "G08-H01", file: "shop/cart.py", start: 1, end: 2 }],
      diff: "+cart",
    });
    const staticPart = (p: string) => p.slice(0, p.indexOf("## This review"));
    expect(staticPart(other)).toBe(staticPart(prompt));
  });

  it("names only the tip in a whole-project run", () => {
    const whole = finderPrompt({ ...base, range: { ...range, wholeProject: true } });
    expect(whole).toContain("Review file group G07 in round 1 of the project at bbbbbbb in /repo.");
    expect(whole).toContain("Set `introduced` to true on every finding");
  });

  it("asks for one finding per failure, each with its steps, wrong result, and expected result", () => {
    expect(prompt).toContain(
      "Report each distinct failure as its own finding, with its own input or steps, the wrong result, and the expected result.",
    );
    expect(prompt).toContain("When one hunk causes several failures, report each one.");
    expect(prompt).toContain("A ledger `reason` never stands in for a finding");
    const failureCase = (
      schemaOf(prompt).properties.findings.items.properties as unknown as Record<
        string,
        { description: string }
      >
    ).failure_case;
    expect(failureCase?.description).toMatch(/expected/);
  });

  it("is the same prompt at the thorough depth", () => {
    expect(finderPrompt({ ...base, standard: false })).toBe(prompt);
  });

  it("keeps the current compact prompt when the run selects the current template", () => {
    const current = finderPrompt({ ...base, template: "current" });
    expect(current).toContain("P1 or P2");
    expect(current).not.toContain("## Checklist");
  });
});

describe("the checklist prompt split for a Claude reviewer", () => {
  const diffFile = "/tmp/aio-1000/aio-diffs-r1/find-G07-claude.diff";
  const parts = finderPromptParts({ ...base, diff: "", diffFile });

  it("puts the method in the system prompt and the call's own part in the prompt", () => {
    expect(parts.system).toContain(CLAUDE_REVIEWER_SYSTEM);
    expect(parts.system).toContain("## Method");
    expect(parts.system).toContain("## Checklist");
    expect(parts.prompt).not.toContain("## Method");
    expect(parts.prompt).toContain("## Hunks");
    expect(parts.prompt).toContain("Schema: ");
  });

  it("names the diff file in place of the diff, and no shell command", () => {
    expect(parts.prompt).not.toContain("```diff");
    expect(parts.prompt).toContain(`is in the file \`${diffFile}\``);
    expect(`${parts.system}\n${parts.prompt}`).not.toMatch(/git diff|Bash|[Rr]un `/);
    expect(parts.shell).toBe(false);
  });

  it("joins back into the prompt that other vendors get", () => {
    expect(`${parts.system.slice(CLAUDE_REVIEWER_SYSTEM.length + 2)}\n${parts.prompt}`).toBe(
      finderPrompt({ ...base, diff: "", diffFile }),
    );
  });

  it("keeps the whole prompt of another template as the prompt", () => {
    const current = finderPromptParts({ ...base, template: "current" });
    expect(current).toEqual({
      system: CLAUDE_REVIEWER_SYSTEM,
      prompt: finderPrompt({ ...base, template: "current" }),
      shell: true,
    });
  });
});

describe("the checklist flow reviewer", () => {
  const prompt = finderPrompt(flowInput);

  it("reads by flow and gets the six cross-file areas", () => {
    expect(prompt).toContain("1. Read the files of the flow as one feature flow");
    expect(prompt).not.toContain("1. For each hunk, work out what the code does");
    for (const area of ["contract", "errors", "state", "access", "concurrency", "intent"]) {
      expect(prompt).toContain(`- \`${area}\` (`);
    }
    for (const area of ["logic", "input", "exposure", "resources", "ui", "build"]) {
      expect(prompt).not.toContain(`- \`${area}\` (`);
    }
    expect(schemaOf(prompt).properties.ledger.items.properties.areas.items.enum).toHaveLength(6);
  });

  it("adds the flow section before the intent and changes the ledger reason", () => {
    const withIntent = finderPrompt({
      ...flowInput,
      intent: { source: "owner", text: "Undo works." },
    });
    expect(withIntent).toContain(
      "## Flow: Undo an edit\n\nEdit writes chores; undo reads them back.\n\nFiles of the flow:\n- shop/orders.py\n- shop/undo.py",
    );
    expect(withIntent.indexOf("## Flow: Undo an edit")).toBeLessThan(
      withIntent.indexOf("## Intent"),
    );
    expect(prompt).toContain(
      "- `reason`, for `sound`: the operations that you checked the hunk against, such as `edit then undo`.",
    );
    expect(prompt).toContain('Review the "Undo an edit" flow in round 1');
  });
});

describe("the checklist reviewer's answer", () => {
  it("parses the areas of each ledger entry and drops codes it doesn't know", () => {
    const out = ReviewOutputSchema.parse({
      findings: [],
      ledger: [{ hunkId: "G07-H01", verdict: "sound", reason: "x", areas: ["state", "made-up"] }],
    });
    expect(out.ledger[0]?.areas).toEqual(["state"]);
  });
});

describe("the continuation prompt under the checklist template", () => {
  it("asks for every flaw with a failure case, not P1 or P2 only", () => {
    const more = continuationPrompt({ reported: ["A"], standard: true, template: "checklist" });
    expect(more).not.toMatch(/P1 or P2/);
    expect(more).toContain("failure case");
    expect(more).toContain('"areas"');
    expect(continuationPrompt({ reported: ["A"], standard: true })).toContain("P1 or P2");
  });

  it("asks for one finding per failure at either depth", () => {
    const more = continuationPrompt({ reported: ["A"], template: "checklist" });
    expect(more).toContain("one finding per distinct failure");
    expect(continuationPrompt({ reported: ["A"], standard: true, template: "checklist" })).toBe(
      more,
    );
  });
});

describe("the ledger follow-up under the checklist template", () => {
  it("asks for the checklist's fields and areas", () => {
    const follow = ledgerFollowUpPrompt(
      [{ id: "G07-H01", file: "shop/orders.py", start: 10, end: 20 }],
      ["logic", "state"],
    );
    expect(schemaOf(follow).properties.ledger.items.properties.areas.items.enum).toEqual([
      "logic",
      "state",
    ]);
  });
});
