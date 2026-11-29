import { describe, expect, it } from "vitest";
import { engineContentHash, engineContentMatches } from "../src/index.js";

describe("engineContentHash", () => {
  it("is the part after the plus sign", () => {
    expect(engineContentHash("3.4.2+0123456789ab")).toBe("0123456789ab");
    expect(engineContentHash(" 3.4.2+0123456789ab\n")).toBe("0123456789ab");
  });

  it("is null without a hash", () => {
    expect(engineContentHash("3.4.2")).toBeNull();
    expect(engineContentHash("3.4.2+")).toBeNull();
    expect(engineContentHash(null)).toBeNull();
    expect(engineContentHash(undefined)).toBeNull();
  });
});

describe("engineContentMatches", () => {
  it("matches the same content under another release number", () => {
    expect(engineContentMatches("3.4.2+0123456789ab", "3.4.3+0123456789ab")).toBe(true);
  });

  it("refuses another content hash under the same release number", () => {
    expect(engineContentMatches("3.4.2+0123456789ab", "3.4.2+ba9876543210")).toBe(false);
  });

  it("refuses an identity without a hash when the other has one", () => {
    expect(engineContentMatches("3.4.2", "3.4.2+0123456789ab")).toBe(false);
    expect(engineContentMatches("3.4.2+0123456789ab", "3.4.2")).toBe(false);
    expect(engineContentMatches(null, "3.4.2+0123456789ab")).toBe(false);
  });

  it("compares plain versions whole when neither has a hash", () => {
    expect(engineContentMatches("1.0.0-dev", "1.0.0-dev")).toBe(true);
    expect(engineContentMatches("1.0.0-dev", "1.0.1-dev")).toBe(false);
  });
});
