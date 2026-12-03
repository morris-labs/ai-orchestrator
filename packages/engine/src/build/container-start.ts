// The container's start identity: the kernel's boot ID and the start time of
// process 1. A container restart starts a new process 1, so the identity
// changes, and with it everything that the build's setup commands put in the
// container outside the build's files, such as a package manager shim or a
// browser cache. Preflight records the identity, and each drive compares it
// (see `rerunSetupAfterRestart()` in `steps/preflight.ts`).
import { readFile } from "node:fs/promises";

/** The start time of process 1 in clock ticks after boot, field 22 of `/proc/1/stat`. */
export function startTicks(stat: string): string | null {
  // The command name in field 2 can hold spaces and parentheses, so count from its end.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = fields[19];
  return ticks && /^\d+$/.test(ticks) ? ticks : null;
}

/** The container's start identity, `BOOT_ID/TICKS`, or `null` where `/proc` can't tell it. */
export async function readContainerStart(): Promise<string | null> {
  try {
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    const ticks = startTicks(await readFile("/proc/1/stat", "utf8"));
    return boot && ticks ? `${boot}/${ticks}` : null;
  } catch {
    return null;
  }
}
