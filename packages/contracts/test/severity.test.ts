import { describe, expect, it } from "vitest";
import {
  SEVERITY_FIELD_NAMES,
  SeverityFieldsSchema,
  applySeverityChanges,
  severityFromFields,
  type SeverityFields,
} from "../src/index.js";

const bug = (fields: Omit<SeverityFields, "kind">): SeverityFields => ({
  kind: "product_bug",
  ...fields,
});

describe("severityFromFields", () => {
  // Worked examples from the T4 deep review run (01M8XK71Z0SQE585CFA2X5JFCJ).
  it("ranks a 500 that three ordinary product actions reach at P2 (Undo after an edit, A-1)", () => {
    expect(severityFromFields(bug({ impact: "request_fails", reach: "ordinary_sequence" }))).toBe(
      "P2",
    );
  });

  it("ranks a silent revert of a saved edit through ordinary actions at P1 (A-3)", () => {
    expect(
      severityFromFields(
        bug({ impact: "stored_data_lost_or_corrupted", reach: "ordinary_sequence" }),
      ),
    ).toBe("P1");
  });

  it("ranks a wrong due date after an ordinary edit at P2 (F-0201)", () => {
    expect(severityFromFields(bug({ impact: "wrong_result", reach: "ordinary_sequence" }))).toBe(
      "P2",
    );
  });

  it("ranks an unauthenticated request that runs admin-only handlers at P2 (HEAD bypass)", () => {
    expect(
      severityFromFields(
        bug({
          impact: "access_without_authorization",
          reach: "default_path",
          gain: "runs_protected_code",
        }),
      ),
    ).toBe("P2");
  });

  it("ranks an authorization bypass that returns data at P1", () => {
    expect(
      severityFromFields(
        bug({ impact: "access_without_authorization", reach: "ordinary_sequence", gain: "data" }),
      ),
    ).toBe("P1");
  });

  it("ranks a skipped check that gains the caller nothing at P3", () => {
    expect(
      severityFromFields(
        bug({ impact: "access_without_authorization", reach: "default_path", gain: "nothing" }),
      ),
    ).toBe("P3");
  });

  it("treats an access finding without a gain as a gain of nothing", () => {
    expect(
      severityFromFields(bug({ impact: "access_without_authorization", reach: "default_path" })),
    ).toBe("P3");
  });

  it("ranks a 500 that needs unusual input or timing at P3", () => {
    expect(
      severityFromFields(bug({ impact: "request_fails", reach: "unusual_input_or_timing" })),
    ).toBe("P3");
  });

  it("ranks a flaw only an operator or a hostile chain reaches at P3", () => {
    expect(
      severityFromFields(
        bug({ impact: "stored_data_lost_or_corrupted", reach: "operator_or_hostile_only" }),
      ),
    ).toBe("P3");
  });

  // The precision audit measured these P3 findings as nits: a partly typed
  // number shows "Enter N." (F-0049), a 400 comes before the 409 (F-0212),
  // and an oversized upload shows the server's message late (F-0125).
  it("ranks a misleading message that needs unusual input or timing as a nit", () => {
    expect(
      severityFromFields(bug({ impact: "misleading_message", reach: "unusual_input_or_timing" })),
    ).toBe("nit");
    expect(
      severityFromFields(bug({ impact: "misleading_message", reach: "operator_or_hostile_only" })),
    ).toBe("nit");
  });

  it("keeps a misleading message on an ordinary path at P3", () => {
    expect(
      severityFromFields(bug({ impact: "misleading_message", reach: "ordinary_sequence" })),
    ).toBe("P3");
    expect(severityFromFields(bug({ impact: "misleading_message", reach: "default_path" }))).toBe(
      "P3",
    );
  });

  it("keeps a narrow failure or wrong result at P3", () => {
    expect(
      severityFromFields(bug({ impact: "wrong_result", reach: "operator_or_hostile_only" })),
    ).toBe("P3");
  });

  it("ranks a product bug with no user effect as a nit (a shadowed global)", () => {
    expect(severityFromFields(bug({ impact: "no_user_effect", reach: "default_path" }))).toBe(
      "nit",
    );
  });

  it("ranks a test gap at P3 at most, whatever the impact it hides", () => {
    expect(
      severityFromFields({
        kind: "test_gap",
        impact: "request_fails",
        reach: "ordinary_sequence",
      }),
    ).toBe("P3");
  });

  it("ranks maintainability and docs findings as nits", () => {
    expect(
      severityFromFields({
        kind: "maintainability",
        impact: "wrong_result",
        reach: "default_path",
      }),
    ).toBe("nit");
    expect(
      severityFromFields({ kind: "docs", impact: "misleading_message", reach: "default_path" }),
    ).toBe("nit");
  });

  it("has no value for rare: reach is about the steps, not how often", () => {
    expect(
      SeverityFieldsSchema.safeParse({
        kind: "product_bug",
        impact: "request_fails",
        reach: "rare",
      }).success,
    ).toBe(false);
  });
});

describe("applySeverityChanges", () => {
  const fields = bug({ impact: "request_fails", reach: "ordinary_sequence" });

  it("changes a field that has a reason and reports the old and new values", () => {
    const out = applySeverityChanges(fields, [
      { field: "reach", value: "unusual_input_or_timing", reason: "Needs a clock step backwards." },
    ]);
    expect(out.fields.reach).toBe("unusual_input_or_timing");
    expect(out.applied).toEqual([
      {
        field: "reach",
        from: "ordinary_sequence",
        to: "unusual_input_or_timing",
        reason: "Needs a clock step backwards.",
      },
    ]);
    expect(out.rejected).toEqual([]);
  });

  it("rejects a change without a reason, or with a value the field doesn't have", () => {
    const out = applySeverityChanges(fields, [
      { field: "reach", value: "unusual_input_or_timing", reason: " " },
      { field: "impact", value: "rare", reason: "It is rare." },
    ]);
    expect(out.fields).toEqual(fields);
    expect(out.applied).toEqual([]);
    expect(out.rejected).toHaveLength(2);
  });

  it("ignores a change to the value the field already has", () => {
    const out = applySeverityChanges(fields, [
      { field: "impact", value: "request_fails", reason: "The request still fails." },
    ]);
    expect(out.applied).toEqual([]);
    expect(out.rejected).toEqual([]);
  });

  it("names every field a disprover can change", () => {
    expect([...SEVERITY_FIELD_NAMES]).toEqual(["impact", "reach", "gain", "kind"]);
  });
});
