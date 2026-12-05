import { describe, expect, it } from "vitest";
import { evidenceKindOf, evidenceKindText } from "../src/index.js";

describe("evidenceKindOf", () => {
  it("reads a verdict's evidence kind, and an older finding's from its verification", () => {
    expect(
      evidenceKindOf({ verdict: "confirmed", verification: "script", evidenceKind: "executed" }),
    ).toBe("executed");
    expect(evidenceKindOf({ verdict: "fixed", verification: "script" })).toBe("static-script");
    expect(evidenceKindOf({ verdict: "disproved", verification: "code-reading" })).toBe("reading");
    expect(evidenceKindOf({ verdict: "pending", verification: null })).toBeNull();
    expect(evidenceKindOf({ verdict: "waived", verification: "script" })).toBeNull();
    expect(evidenceKindText("static-script")).toBe("static script");
  });
});
import {
  FindingInputSchema,
  FindingSchema,
  VendorFindingSchema,
  fromVendorFinding,
  severityDispute,
} from "../src/index.js";
import { RUN, finding, prCommentFinding } from "./fixtures.js";
import { roundTrip } from "./helpers.js";

describe("findings", () => {
  it("round-trips a finding with its history", () => {
    expect(roundTrip(FindingSchema, finding)).toEqual(finding);
  });

  it("allows a pull request comment without a location or group", () => {
    expect(roundTrip(FindingSchema, prCommentFinding)).toEqual(prCommentFinding);
  });

  it("requires a location on a reviewer finding", () => {
    expect(FindingSchema.safeParse({ ...finding, file: null, lines: null }).success).toBe(false);
  });

  it("requires file and lines to be null together", () => {
    expect(FindingSchema.safeParse({ ...prCommentFinding, lines: [1, 2] }).success).toBe(false);
  });

  it("rejects an end line before the start line, an unknown verdict, and a non-ULID run id", () => {
    expect(FindingSchema.safeParse({ ...finding, lines: [10, 9] }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...finding, verdict: "maybe" }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...finding, runId: "R-0001" }).success).toBe(false);
  });

  it("has no defaults on the read schema", () => {
    const { history: _h, ...withoutHistory } = finding;
    expect(FindingSchema.safeParse(withoutHistory).success).toBe(false);
    expect(FindingInputSchema.parse(withoutHistory).history).toEqual([]);
  });

  it("requires introduced in vendor JSON", () => {
    const raw = {
      severity: "P2",
      title: "Unchecked error",
      file: "src/parser.py",
      lines: [120, 134],
      failure_case: "Input X leads to Z.",
      category: "error-handling",
    };
    expect(VendorFindingSchema.safeParse(raw).success).toBe(false);
    expect(VendorFindingSchema.safeParse({ ...raw, introduced: false }).success).toBe(true);
  });

  it("converts the design.md vendor JSON", () => {
    const raw = VendorFindingSchema.parse({
      id: "F-0001",
      fingerprint: "ignored",
      severity: "P2",
      title: "Unchecked error",
      file: "src/parser.py",
      lines: [120, 134],
      failure_case: "Input X leads to Z.",
      category: "error-handling",
      introduced: true,
      reported_by: "claude-opus",
      verdict: "pending",
    });
    const converted = fromVendorFinding(raw, {
      id: "F-0042",
      fingerprint: "abc",
      reportedBy: "claude-opus",
      runId: RUN,
      round: 2,
      groupId: "G-02",
    });
    expect(FindingSchema.parse(converted)).toMatchObject({
      id: "F-0042",
      failureCase: "Input X leads to Z.",
      verdict: "pending",
      verification: null,
      evidence: "",
      hunkIds: [],
      history: [],
      origin: "reviewer",
    });
    expect(converted).not.toHaveProperty("symbol");
  });

  it("carries a vendor's symbol into the finding", () => {
    const raw = VendorFindingSchema.parse({
      severity: "P3",
      title: "Off by one",
      file: "src/range.ts",
      symbol: "clampRange",
      lines: [4, 9],
      failure_case: "An empty range returns one item.",
      category: "correctness",
      introduced: true,
    });
    const converted = fromVendorFinding(raw, {
      id: "F-0003",
      fingerprint: "def",
      reportedBy: "codex-gpt-5",
      runId: RUN,
      round: 1,
      groupId: "G-01",
    });
    expect(converted.symbol).toBe("clampRange");
    expect(roundTrip(FindingSchema, { ...finding, symbol: "send" }).symbol).toBe("send");
  });

  describe("severity fields", () => {
    const base = {
      title: "Undo after an edit returns 500",
      file: "src/undo.ts",
      lines: [97, 105],
      failure_case: "Complete, edit, then Undo: the insert breaks UNIQUE and the request fails.",
      category: "error-handling",
      introduced: true,
    };
    const ctx = {
      id: "F-0001",
      fingerprint: "abc",
      reportedBy: "claude-opus",
      runId: RUN,
      round: 1,
      groupId: "G-01",
    };

    it("computes the severity from the fields, over any label the vendor sent", () => {
      const raw = VendorFindingSchema.parse({
        ...base,
        severity: "P3",
        impact: "request_fails",
        reach: "ordinary_sequence",
        kind: "product_bug",
      });
      expect(raw.severity).toBe("P2");
      const converted = fromVendorFinding(raw, ctx);
      expect(converted.severity).toBe("P2");
      expect(converted.severityFields).toEqual({
        impact: "request_fails",
        reach: "ordinary_sequence",
        kind: "product_bug",
      });
    });

    it("keeps a vendor's label when it sends no fields, as older replies do", () => {
      const converted = fromVendorFinding(
        VendorFindingSchema.parse({ ...base, severity: "P3" }),
        ctx,
      );
      expect(converted.severity).toBe("P3");
      expect(converted).not.toHaveProperty("severityFields");
    });

    it("refuses a finding with neither a label nor the fields", () => {
      expect(VendorFindingSchema.safeParse(base).success).toBe(false);
      expect(
        VendorFindingSchema.safeParse({ ...base, impact: "request_fails", kind: "product_bug" })
          .success,
      ).toBe(false);
    });

    it("refuses a value outside a field's list, such as rare", () => {
      expect(
        VendorFindingSchema.safeParse({
          ...base,
          impact: "request_fails",
          reach: "rare",
          kind: "product_bug",
        }).success,
      ).toBe(false);
    });

    it("stores the fields, an intent question, and a field change in the history", () => {
      const stored = {
        ...finding,
        severityFields: { impact: "wrong_result", reach: "ordinary_sequence", kind: "product_bug" },
        intentQuestion:
          "The brief counts N days from the last completion; the code counts from today.",
        history: [
          ...finding.history,
          {
            time: "2026-12-05T10:00:00.000Z",
            verdict: "pending",
            actor: { kind: "agent", vendor: "codex", role: "disprover" },
            severityChange: {
              from: "P2",
              to: "P3",
              fields: [
                {
                  field: "reach",
                  from: "ordinary_sequence",
                  to: "unusual_input_or_timing",
                  reason: "Needs a clock step backwards.",
                },
              ],
            },
          },
        ],
      };
      expect(roundTrip(FindingSchema, stored)).toEqual(stored);
    });
  });

  describe("severityDispute", () => {
    const entry = (from: string, to: string) => ({
      time: "2026-12-05T09:00:00.000Z",
      verdict: "confirmed",
      actor: { kind: "agent", role: "disprover" },
      severityChange: { from, to, fields: [] },
    });

    it("names a P1 or P2 that a disprover lowered", () => {
      expect(
        severityDispute(FindingSchema.parse({ ...finding, history: [entry("P2", "P3")] })),
      ).toEqual({ from: "P2", to: "P3" });
    });

    it("is null when the severity rose, or started below P2", () => {
      expect(
        severityDispute(FindingSchema.parse({ ...finding, history: [entry("P3", "P2")] })),
      ).toBeNull();
      expect(
        severityDispute(FindingSchema.parse({ ...finding, history: [entry("P3", "nit")] })),
      ).toBeNull();
      expect(severityDispute(FindingSchema.parse(finding))).toBeNull();
    });
  });
});
