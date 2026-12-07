// Checks that the review launcher runs as the review user, started by sudo
// for the container user.
//
// The sudo rule lets only the container user run the launcher, as the
// review user. The review user could still run the launcher's code
// directly, with `SUDO_*` variables of its own choosing, to act on another
// call's records. That would gain it nothing it doesn't already own, but the
// launcher refuses anyway: its parent must be a process whose real uid is
// the caller's and whose effective uid is root, which only sudo is. The
// review user can start no setuid program, so it can't fake that parent.
//
// The check reads `/etc/passwd`, `/etc/group`, and the parent's
// world-readable `/proc/PPID/status`, never a file of the container user.
import { readFileSync } from "node:fs";
import { REVIEW_USER, TRUSTED_GROUP } from "./paths.js";

export interface IdentitySources {
  uid: number;
  euid: number;
  env: Record<string, string | undefined>;
  /** The text of `/etc/passwd`. */
  passwd: string;
  /** The text of `/etc/group`. */
  group: string;
  /** The text of the parent's `/proc/PPID/status`, or `null` when unreadable. */
  parentStatus: string | null;
}

/** The container user the launcher acts for. */
export interface Caller {
  uid: number;
  user: string;
  /** The caller's home folder, for the toolchain folders on `PATH`. */
  home: string;
}

export class RefusedError extends Error {}

interface PasswdEntry {
  name: string;
  uid: number;
  home: string;
}

function passwdEntries(text: string): PasswdEntry[] {
  const out: PasswdEntry[] = [];
  for (const line of text.split("\n")) {
    const f = line.split(":");
    if (f.length < 7 || !/^\d+$/.test(f[2] ?? "")) continue;
    out.push({ name: f[0] as string, uid: Number(f[2]), home: f[5] as string });
  }
  return out;
}

function groupMembers(text: string, name: string): string[] {
  for (const line of text.split("\n")) {
    const f = line.split(":");
    if (f[0] === name && f.length >= 4) return (f[3] ?? "").split(",").filter(Boolean);
  }
  return [];
}

/** The real and effective uid on a `/proc/PID/status` `Uid:` line. */
function statusUids(text: string): { real: number; effective: number } | null {
  const line = text.split("\n").find((l) => l.startsWith("Uid:"));
  const f = line?.slice(4).trim().split(/\s+/) ?? [];
  if (f.length < 2 || !/^\d+$/.test(f[0] ?? "") || !/^\d+$/.test(f[1] ?? "")) return null;
  return { real: Number(f[0]), effective: Number(f[1]) };
}

/** Returns the caller, or throws `RefusedError` with the reason. */
export function verifyCaller(src: IdentitySources): Caller {
  const users = passwdEntries(src.passwd);
  const self = users.find((u) => u.uid === src.uid);
  if (!self || self.name !== REVIEW_USER) {
    throw new RefusedError(`The launcher runs only as ${REVIEW_USER}, not as uid ${src.uid}.`);
  }
  if (src.euid !== src.uid) {
    throw new RefusedError(`The launcher's effective uid ${src.euid} isn't its real uid.`);
  }
  const sudoUid = src.env.SUDO_UID;
  const sudoUser = src.env.SUDO_USER;
  if (sudoUid === undefined || sudoUser === undefined) {
    throw new RefusedError("The launcher runs only through sudo.");
  }
  if (!/^[1-9]\d*$/.test(sudoUid)) throw new RefusedError("SUDO_UID isn't a user's uid.");
  const uid = Number(sudoUid);
  const caller = users.find((u) => u.name === sudoUser);
  if (!caller || caller.uid !== uid || uid === src.uid) {
    throw new RefusedError(`SUDO_USER ${sudoUser} doesn't have uid ${uid}.`);
  }
  if (!groupMembers(src.group, TRUSTED_GROUP).includes(sudoUser)) {
    throw new RefusedError(`${sudoUser} isn't in ${TRUSTED_GROUP}.`);
  }
  const parent = src.parentStatus === null ? null : statusUids(src.parentStatus);
  if (!parent || parent.real !== uid || parent.effective !== 0) {
    throw new RefusedError("The launcher's parent isn't sudo started by the caller.");
  }
  return { uid, user: sudoUser, home: caller.home };
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The sources of this process. */
export function processIdentitySources(): IdentitySources {
  return {
    uid: process.getuid?.() ?? -1,
    euid: process.geteuid?.() ?? -1,
    env: { SUDO_UID: process.env.SUDO_UID, SUDO_USER: process.env.SUDO_USER },
    passwd: readOrNull("/etc/passwd") ?? "",
    group: readOrNull("/etc/group") ?? "",
    parentStatus: readOrNull(`/proc/${process.ppid}/status`),
  };
}
