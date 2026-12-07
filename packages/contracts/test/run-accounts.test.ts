// The run option that names the account each vendor's calls use.
import { describe, expect, it } from "vitest";
import {
  EngineRunCreateSchema,
  RUN_ACCOUNTS_CAPABILITY,
  RunRequestSchema,
  runAccountId,
  runAccountsFromFlags,
} from "../src/index.js";
import { RUN } from "./fixtures.js";

const create = (extra: Record<string, unknown> = {}) =>
  EngineRunCreateSchema.parse({ runId: RUN, projectId: "p", repoPath: "/repo", ...extra });

describe("the accounts run option", () => {
  it("is absent by default, so every vendor uses its default account", () => {
    const run = create();
    expect(run.accounts).toBeUndefined();
    expect(runAccountId(run, "claude")).toBeUndefined();
  });

  it("names an account per vendor and survives a second parse", () => {
    const once = RunRequestSchema.parse({
      projectId: "p",
      repoPath: "/repo",
      accounts: { claude: "claude/work", codex: "codex/personal" },
    });
    const twice = RunRequestSchema.parse(once);
    expect(twice.accounts).toEqual({ claude: "claude/work", codex: "codex/personal" });
    expect(runAccountId(twice, "claude")).toBe("claude/work");
    expect(runAccountId(twice, "codex")).toBe("codex/personal");
    expect(runAccountId(twice, "copilot")).toBeUndefined();
  });

  it("refuses another vendor's account and a vendor it doesn't know", () => {
    expect(() => create({ accounts: { claude: "codex/work" } })).toThrow(/claude account id/);
    expect(() => create({ accounts: { gemini: "gemini/work" } })).toThrow();
    expect(() => create({ accounts: { claude: "work" } })).toThrow();
  });

  it("has a capability that a server lists when it honours the field", () => {
    expect(RUN_ACCOUNTS_CAPABILITY).toBe("runs.accounts.v1");
  });
});

describe("runAccountsFromFlags", () => {
  it("reads VENDOR=NAME and VENDOR/NAME", () => {
    expect(runAccountsFromFlags(["claude=work", "codex/personal"])).toEqual({
      claude: "claude/work",
      codex: "codex/personal",
    });
    expect(runAccountsFromFlags([])).toBeUndefined();
  });

  it("refuses a bad value and two accounts for one vendor", () => {
    expect(() => runAccountsFromFlags(["work"])).toThrow(
      "Invalid account work; use VENDOR=NAME, such as claude=work.",
    );
    expect(() => runAccountsFromFlags(["gemini=work"])).toThrow(/Invalid account gemini=work/);
    expect(() => runAccountsFromFlags(["claude=Work"])).toThrow(/Invalid account claude=Work/);
    expect(() => runAccountsFromFlags(["claude=work", "claude/personal"])).toThrow(
      "Two claude accounts given; a run uses one account per vendor.",
    );
  });
});
