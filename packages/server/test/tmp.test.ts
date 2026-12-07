// Where test directories go, so that the Unix sockets tests open under them
// fit the 107-byte limit whatever the system temporary folder is.
import { describe, expect, it } from "vitest";
import { MAX_SOCKET_BASE_BYTES, tempBase } from "./tmp.js";

describe("tempBase", () => {
  it("uses a system temporary folder short enough for test sockets", () => {
    const short = "/t".padEnd(MAX_SOCKET_BASE_BYTES, "x");
    expect(tempBase(short)).toBe(short);
  });

  it("uses /tmp when the system temporary folder is too long for test sockets", () => {
    const long = "/t".padEnd(MAX_SOCKET_BASE_BYTES + 1, "x");
    expect(tempBase(long)).toBe("/tmp");
  });
});
