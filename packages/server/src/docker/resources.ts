// The CPU, I/O and memory controls of project containers. The settings name
// a thread count, a percent and weights; this module turns them into the
// Docker host config, picking the CPU set from the host's topology.
//
// The design yields to the host's desktop rather than starving the agents:
// - A low CPU and I/O weight, so the containers get idle CPU and lose under
//   contention.
// - A CPU set that leaves the host its lowest-numbered whole cores, and a
//   cap on the share of the set one container uses.
// - Under the systemd cgroup driver, Docker puts containers in
//   `system.slice`, which competes with `user.slice` as an equal. The
//   package's `aio.slice` sits beside them with a low weight and a
//   `MemoryHigh` limit, so the containers as a whole yield to the desktop.
//   Docker exposes no `memory.high` of its own: `--memory-reservation` maps
//   to `memory.low` on cgroup v2, which protects a container's memory
//   rather than limiting it, so the server never sets it.
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CPU_PERCENT,
  DEFAULT_CPU_SHARES,
  DEFAULT_IO_WEIGHT,
  type ContainerResources,
} from "@aio/contracts";

/** The systemd slice the package installs for project containers and image builds. */
export const AIO_SLICE = "aio.slice";

/** Where systemd looks for an installed `aio.slice` unit. */
export const SLICE_UNIT_PATHS = [
  "/etc/systemd/system/aio.slice",
  "/usr/lib/systemd/system/aio.slice",
  "/lib/systemd/system/aio.slice",
];

/** The host's cores, each the sorted list of its CPU threads, ordered by their lowest thread. */
export type CpuTopology = number[][];

/** The Docker host config fields the server sets on a project container. */
export interface ContainerResourceLimits {
  cgroupParent?: string;
  cpuShares: number;
  blkioWeight?: number;
  cpusetCpus?: string;
  nanoCpus: number;
  memory?: number;
  memorySwap?: number;
}

/** What the plan needs to know about the host. */
export interface ResourceHost {
  /** `null` when the host's topology can't be read, such as under Docker Desktop. */
  topology: CpuTopology | null;
  /** The engine's CPU count, for a host without a topology. */
  ncpu?: number;
  /** The cgroup parent `auto` resolves to; `undefined` means Docker's default. */
  cgroupParent?: string;
}

/** Parses a kernel CPU list such as `0-3,8,10-11`. */
export function parseCpuList(text: string): number[] {
  const out: number[] = [];
  for (const part of text.trim().split(",")) {
    if (part === "") continue;
    const [a, b] = part.split("-").map((n) => Number.parseInt(n, 10));
    if (a === undefined || Number.isNaN(a)) continue;
    const end = b === undefined || Number.isNaN(b) ? a : b;
    for (let i = a; i <= end; i += 1) out.push(i);
  }
  return out;
}

/** Formats CPU numbers as a kernel CPU list, in ascending order with ranges. */
export function formatCpuList(cpus: readonly number[]): string {
  const sorted = [...new Set(cpus)].sort((x, y) => x - y);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === (sorted[j] as number) + 1) j += 1;
    parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(",");
}

/**
 * Reads the online CPUs and groups them into cores by their
 * `topology/thread_siblings_list`. Returns `null` when the directory can't
 * be read.
 */
export function readCpuTopology(root = "/sys/devices/system/cpu"): CpuTopology | null {
  let online: number[];
  try {
    online = parseCpuList(fs.readFileSync(path.join(root, "online"), "utf8"));
  } catch {
    return null;
  }
  if (online.length === 0) return null;
  const onlineSet = new Set(online);
  const cores = new Map<string, number[]>();
  for (const cpu of online) {
    let siblings: number[];
    try {
      siblings = parseCpuList(
        fs.readFileSync(path.join(root, `cpu${cpu}`, "topology", "thread_siblings_list"), "utf8"),
      ).filter((c) => onlineSet.has(c));
    } catch {
      siblings = [cpu];
    }
    if (!siblings.includes(cpu)) siblings.push(cpu);
    siblings.sort((x, y) => x - y);
    cores.set(siblings.join(","), siblings);
  }
  return [...cores.values()].sort((x, y) => (x[0] as number) - (y[0] as number));
}

/**
 * The thread count when the settings name none: the host's threads minus a
 * reserve of an eighth, and at least 2, for the desktop. A host with 2
 * threads or fewer keeps them all.
 */
export function defaultThreads(total: number): number {
  if (total <= 2) return Math.max(total, 1);
  return total - Math.max(2, Math.ceil(total / 8));
}

/**
 * Picks `count` threads, taking whole cores from the highest-numbered core
 * down, so the host keeps its lowest cores whole. The kernel usually routes
 * more interrupts to CPU 0, so the reserve sits there. An odd count takes
 * the higher thread of one more core.
 */
export function pickCpuset(topology: CpuTopology, count: number): number[] {
  const picked: number[] = [];
  for (const core of [...topology].reverse()) {
    if (picked.length >= count) break;
    const room = count - picked.length;
    picked.push(...(room >= core.length ? core : core.slice(core.length - room)));
  }
  return picked.sort((x, y) => x - y);
}

/** Turns the settings into the Docker host config of a project container. */
export function planContainerResources(
  settings: ContainerResources | undefined,
  host: ResourceHost,
): ContainerResourceLimits {
  const s = settings ?? {};
  const total = host.topology ? host.topology.flat().length : Math.max(host.ncpu ?? 1, 1);
  const wanted = s.threads === undefined ? defaultThreads(total) : s.threads;
  const threads = wanted === 0 ? total : Math.min(wanted, total);
  const percent = s.cpuPercent ?? DEFAULT_CPU_PERCENT;
  const parent = s.cgroupParent === undefined ? host.cgroupParent : s.cgroupParent;
  const weight = s.ioWeight ?? DEFAULT_IO_WEIGHT;
  const memory = s.memoryMiB === undefined ? undefined : s.memoryMiB * 1024 * 1024;
  return {
    ...(parent ? { cgroupParent: parent } : {}),
    cpuShares: s.cpuShares ?? DEFAULT_CPU_SHARES,
    ...(weight > 0 ? { blkioWeight: weight } : {}),
    ...(host.topology ? { cpusetCpus: formatCpuList(pickCpuset(host.topology, threads)) } : {}),
    // Docker takes CPU time in billionths of a CPU.
    nanoCpus: Math.round((threads * percent * 1e9) / 100),
    // Swap as Docker's own default: as much swap as memory.
    ...(memory === undefined ? {} : { memory, memorySwap: memory * 2 }),
  };
}

/**
 * The cgroup parent `auto` resolves to: `aio.slice` when Docker uses the
 * systemd cgroup driver and the slice unit is installed, else `undefined`.
 * Without the unit, systemd would still create the slice, but with the
 * default weight, which would let the containers compete with the desktop
 * as an equal.
 */
export function autoCgroupParent(
  cgroupDriver: string | undefined,
  unitPaths: readonly string[] = SLICE_UNIT_PATHS,
): string | undefined {
  if (cgroupDriver !== "systemd") return undefined;
  return unitPaths.some((p) => fs.existsSync(p)) ? AIO_SLICE : undefined;
}
