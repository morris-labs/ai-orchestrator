// Who may run the review launcher: the review user, started by sudo for a
// member of the trusted group. The check reads only root-owned system files
// and the parent's world-readable status, from fixtures here.
import { describe, expect, it } from "vitest";
import { verifyCaller, type IdentitySources } from "../../src/review-run/identity.js";

const PASSWD = [
  "root:x:0:0:root:/root:/bin/bash",
  "dev:x:1000:1000::/home/dev:/bin/bash",
  "guest:x:1001:1001::/home/guest:/bin/bash",
  "aio-review:x:64900:64900:AI Orchestrator review user:/var/lib/aio-review/home:/usr/sbin/nologin",
].join("\n");

const GROUP = ["root:x:0:", "dev:x:1000:", "aio-trusted:x:999:dev", "aio-review:x:64900:"].join(
  "\n",
);

/** A `/proc/PID/status` excerpt with the parent's real and effective uid. */
function status(real: number, effective: number): string {
  return `Name:\tsudo\nUid:\t${real}\t${effective}\t${effective}\t${effective}\nGid:\t0\t0\t0\t0\n`;
}

function sources(extra: Partial<IdentitySources> = {}): IdentitySources {
  return {
    uid: 64900,
    euid: 64900,
    env: { SUDO_UID: "1000", SUDO_USER: "dev" },
    passwd: PASSWD,
    group: GROUP,
    parentStatus: status(1000, 0),
    ...extra,
  };
}

describe("verifyCaller", () => {
  it("returns the container user that sudo ran the launcher for", () => {
    expect(verifyCaller(sources())).toEqual({ uid: 1000, user: "dev", home: "/home/dev" });
  });

  it("refuses to run as any user but the review user", () => {
    expect(() => verifyCaller(sources({ uid: 1000, euid: 1000 }))).toThrow(/aio-review/);
    expect(() => verifyCaller(sources({ euid: 0 }))).toThrow(/effective/);
  });

  it("refuses a run without sudo's variables", () => {
    expect(() => verifyCaller(sources({ env: {} }))).toThrow(/sudo/);
    expect(() => verifyCaller(sources({ env: { SUDO_UID: "1x", SUDO_USER: "dev" } }))).toThrow(
      /SUDO_UID/,
    );
  });

  it("refuses a caller outside the trusted group or whose uid doesn't match", () => {
    expect(() => verifyCaller(sources({ env: { SUDO_UID: "1001", SUDO_USER: "guest" } }))).toThrow(
      /aio-trusted/,
    );
    expect(() => verifyCaller(sources({ env: { SUDO_UID: "1001", SUDO_USER: "dev" } }))).toThrow(
      /uid/,
    );
  });

  it("refuses when the parent isn't a root process of the caller, such as a forged SUDO_UID", () => {
    // The review user running the launcher itself: its parent is a shell of its own.
    expect(() => verifyCaller(sources({ parentStatus: status(64900, 64900) }))).toThrow(/parent/);
    expect(() => verifyCaller(sources({ parentStatus: status(1000, 1000) }))).toThrow(/parent/);
    // A root process of another user, which a forged SUDO_UID of 1000 can't pass.
    expect(() => verifyCaller(sources({ parentStatus: status(1001, 0) }))).toThrow(/parent/);
    expect(() => verifyCaller(sources({ parentStatus: null }))).toThrow(/parent/);
  });
});
