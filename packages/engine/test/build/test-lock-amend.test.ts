// The test lock's amendments: an engine restart can lock one dispute's
// amendment twice, and the lock keeps one entry for it.
import { describe, expect, it } from "vitest";
import { amendLock, type TestLock } from "../../src/build/test-lock.js";

const LOCK = {
  commit: "a".repeat(40),
  files: [{ path: "test/cart.test.mjs", sha256: "1".repeat(64) }],
  tests: [],
} as unknown as TestLock;

const AMENDMENT = {
  dispute: "tasks/T1/dispute-1.json",
  taskId: "T1",
  test: "test/cart.test.mjs",
  reason: "The test wanted double the sum.",
  commit: "b".repeat(40),
  at: "2026-01-01T00:00:00.000Z",
};

describe("amendLock", () => {
  it("keeps one amendment per dispute when the same amendment locks again", () => {
    const file = { path: "test/cart.test.mjs", sha256: "2".repeat(64) };
    const once = amendLock(LOCK, AMENDMENT, file, []);
    const twice = amendLock(once, AMENDMENT, file, []);

    expect(twice.amendments).toEqual([AMENDMENT]);
    expect(twice.files).toEqual([file]);
  });
});
