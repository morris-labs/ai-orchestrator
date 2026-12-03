// The container's start identity, which preflight records and each drive
// compares, so a box restart reruns the setup commands.
import { describe, expect, it } from "vitest";
import { readContainerStart, startTicks } from "../../src/build/container-start.js";

describe("the container's start identity", () => {
  it("reads the start time of process 1 from its stat line", () => {
    const stat =
      "1 (bash) S 0 1 1 34816 1 4194560 1809422 29550778 28 7469 249 939 9509 10663 20 0 1 0 3802 5066752 987";

    expect(startTicks(stat)).toBe("3802");
  });

  it("reads past a command name with spaces and parentheses", () => {
    const stat = "1 (my (init) x) S 0 1 1 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 91234 100 10";

    expect(startTicks(stat)).toBe("91234");
  });

  it("returns null for a stat line it can't read", () => {
    expect(startTicks("garbage")).toBeNull();
  });

  it("reads this machine's identity as the boot ID and the ticks", async () => {
    expect(await readContainerStart()).toMatch(/^[0-9a-f-]+\/\d+$/);
  });
});
