// A call's seat waits: a restart that runs a call again keeps its first
// turn's head, so the interrupted agent's commits stay the agent's own.
import { describe, expect, it } from "vitest";
import { markTurn, nextWaitFrom, seatWaits, type WaitedCall } from "../../src/build/seat-wait.js";

describe("markTurn", () => {
  it("keeps the first turn's head and adds a wait for a turn after a restart", () => {
    const call: WaitedCall = { start: "s" };
    markTurn(call, "s", "t1");
    // The interrupted agent committed up to "r"; others committed up to "t2".
    markTurn(call, "r", "t2");

    expect(call.turn).toBe("t1");
    expect(seatWaits([call])).toEqual([
      { from: "s", turn: "t1" },
      { from: "r", turn: "t2" },
    ]);
  });

  it("starts the next wait where a turn that failed stopped, and after a restart where the step took the call up", () => {
    const failed: WaitedCall = { start: "s", turn: "t1", stopped: "x" };
    const restarted: WaitedCall = { start: "s", turn: "t1" };

    expect(nextWaitFrom(failed, "now")).toBe("x");
    expect(nextWaitFrom(restarted, "now")).toBe("now");
  });

  it("forgets where a failed turn stopped once the next turn starts, so a restart during it waits from the restart", () => {
    const call: WaitedCall = { start: "s", turn: "t1", stopped: "x" };
    markTurn(call, nextWaitFrom(call, "now"), "t2");

    expect(call.stopped).toBeUndefined();
    expect(call.rewaits).toEqual([{ from: "x", turn: "t2" }]);
    // The engine restarts during the turn that began at t2.
    expect(nextWaitFrom(call, "restart")).toBe("restart");
  });

  it("starts each later call's wait where the call before it ended", () => {
    const calls: WaitedCall[] = [
      { start: "a", turn: "b", end: "c" },
      { start: "c", turn: "d" },
    ];

    expect(seatWaits(calls)).toEqual([
      { from: "a", turn: "b" },
      { from: "c", turn: "d" },
    ]);
  });
});
