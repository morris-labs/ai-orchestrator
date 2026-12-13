// The check baseline: a failing type check or lint command passes the gate
// only when preflight accounts for every one of its diagnostic lines.
import { describe, expect, it } from "vitest";
import {
  baselineChecks,
  checkFailsOnlyOnBaseline,
  type TestBaseline,
} from "../../src/build/baseline.js";
import {
  diagnosticLines,
  DIAGNOSTICS_FORMAT,
  type GateCommandResult,
} from "../../src/gate/gate.js";

const VAR = "  3:1  error  Unexpected var  no-var";

function lint(output: string): GateCommandResult {
  return {
    kind: "lint",
    command: "eslint .",
    cwd: null,
    exitCode: 1,
    passed: false,
    timedOut: false,
    failures: [],
    outputTail: "",
    diagnostics: diagnosticLines(output),
    diagnosticsFormat: DIAGNOSTICS_FORMAT,
  };
}

function baselineOf(result: GateCommandResult): TestBaseline {
  return { version: 1, knownFailing: [], flaky: [], checks: baselineChecks([result]) };
}

describe("checkFailsOnlyOnBaseline", () => {
  it("records the format of the preflight lines", () => {
    expect(baselineChecks([lint(`/repo/a.ts\n${VAR}`)])[0]?.format).toBe(DIAGNOSTICS_FORMAT);
  });

  it("excuses a lint run with the same problems, and fails one with a problem once more", () => {
    const baseline = baselineOf(lint(`/repo/a.ts\n${VAR}`));

    expect(
      checkFailsOnlyOnBaseline(lint(`/repo/a.ts\n${VAR.replace("3:1", "5:1")}`), baseline),
    ).toBe(true);
    expect(
      checkFailsOnlyOnBaseline(lint(`/repo/a.ts\n${VAR}\n${VAR.replace("3:1", "8:1")}`), baseline),
    ).toBe(false);
  });
});
