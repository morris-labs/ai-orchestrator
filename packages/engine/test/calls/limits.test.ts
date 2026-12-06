// The wall-clock limit of each agent call, from the policy file's
// `calls.timeoutMinutes`, and the note a capped call's retry gets.
import { describe, expect, it } from "vitest";
import { PolicyFileSchema } from "@aio/contracts";
import { AdapterError } from "../../src/adapters/types.js";
import {
  CallTimeout,
  DEFAULT_CALL_KIND_MINUTES,
  callCap,
  reviewTimeouts,
  reviewTurnCaps,
  seatTimeoutMinutes,
  shortAnswerNote,
  SHORT_ANSWER_NOTE_START,
} from "../../src/calls/index.js";
import { DEFAULT_TIMEOUTS, DEFAULT_TURN_CAPS } from "../../src/core.js";

describe("seatTimeoutMinutes", () => {
  const role = { name: "test-engineer", turnTimeoutMinutes: 60 };

  it("gives a dispute call the engine's default for disputes, not the role's turn limit", () => {
    expect(DEFAULT_CALL_KIND_MINUTES.dispute).toBeLessThan(role.turnTimeoutMinutes);
    expect(seatTimeoutMinutes(undefined, role, "dispute")).toBe(DEFAULT_CALL_KIND_MINUTES.dispute);
    expect(seatTimeoutMinutes(undefined, role)).toBe(60);
  });

  it("takes the policy's entry for the call kind, then for the seat", () => {
    const calls = { timeoutMinutes: { dispute: 7, "test-engineer": 25 } };
    expect(seatTimeoutMinutes(calls, role, "dispute")).toBe(7);
    expect(seatTimeoutMinutes(calls, role)).toBe(25);
    const seatOnly = { timeoutMinutes: { "test-engineer": 25 } };
    expect(seatTimeoutMinutes(seatOnly, role, "dispute")).toBe(25);
    expect(seatTimeoutMinutes(seatOnly, { name: "developer", turnTimeoutMinutes: 60 })).toBe(60);
  });
});

describe("reviewTimeouts", () => {
  it("lets the policy set a review role's limit over the engine's", () => {
    const policy = PolicyFileSchema.parse({
      version: 1,
      calls: { timeoutMinutes: { disprover: 4 } },
    });
    const timeouts = reviewTimeouts(policy, { reviewer: 1000 });
    expect(timeouts).toEqual({ ...DEFAULT_TIMEOUTS, reviewer: 1000, disprover: 4 * 60_000 });
    expect(reviewTimeouts(PolicyFileSchema.parse({ version: 1 }))).toEqual(DEFAULT_TIMEOUTS);
  });
});

describe("reviewTurnCaps", () => {
  it("gives each review role a turn cap that the policy, then the engine, can change", () => {
    expect(reviewTurnCaps(PolicyFileSchema.parse({ version: 1 }))).toEqual({
      reviewer: 100,
      disprover: 50,
      confirmer: 50,
      fixer: 200,
      sweeper: 150,
    });
    const policy = PolicyFileSchema.parse({ version: 1, calls: { maxTurns: { disprover: 20 } } });
    expect(reviewTurnCaps(policy, { disprover: 30, fixer: 80 })).toEqual({
      ...DEFAULT_TURN_CAPS,
      disprover: 20,
      fixer: 80,
    });
  });
});

describe("callCap", () => {
  it("names the cap a failed call hit", () => {
    expect(callCap(new AdapterError("codex", "output_limit", "stopped"))).toBe("output");
    expect(callCap(new AdapterError("codex", "timeout", "ran past"))).toBe("time");
    expect(callCap(new CallTimeout(1000))).toBe("time");
    expect(callCap(new AdapterError("claude", "turn_limit", "stopped"))).toBe("turns");
    expect(callCap(new AdapterError("codex", "process", "exit 1"))).toBeNull();
    expect(callCap(new Error("other"))).toBeNull();
  });

  it("writes a short-answer note that names the cap", () => {
    expect(shortAnswerNote("output")).toMatch(new RegExp(`^${SHORT_ANSWER_NOTE_START}`));
    expect(shortAnswerNote("output")).toMatch(/output limit/);
    expect(shortAnswerNote("time")).toMatch(/time limit/);
    expect(shortAnswerNote("turns")).toMatch(/turn cap/);
  });
});
