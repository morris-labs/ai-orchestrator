// The resource settings of project containers. Builds, test suites and
// reviews in the containers yield to the host's desktop: low CPU and I/O
// weights, a CPU set that leaves the host some threads, and a cap on the
// share of those threads. See docs/resources.md.
import { z } from "zod";

export const ContainerResourcesSchema = z
  .object({
    /**
     * How many CPU threads the containers can run on. The server picks whole
     * cores from the high end of the CPU list and leaves the low end to the
     * host. `0` means every thread. Absent means the host's threads minus a
     * reserve: an eighth of them, and at least 2 on a host with more than 2.
     */
    threads: z.number().int().nonnegative().optional(),
    /**
     * The share, in percent, of those threads that one container can use at
     * once. `100` means no cap beyond the threads. Absent means 75.
     */
    cpuPercent: z.number().int().min(1).max(100).optional(),
    /**
     * Docker's relative CPU weight (`--cpu-shares`); the default container
     * gets 1024. Absent means 256.
     */
    cpuShares: z.number().int().min(2).max(262144).optional(),
    /**
     * Docker's relative I/O weight (`--blkio-weight`), from 10 to 1000, or
     * `0` for none. Absent means 100.
     */
    ioWeight: z
      .number()
      .int()
      .refine((n) => n === 0 || (n >= 10 && n <= 1000), "Use 0, or a weight from 10 to 1000.")
      .optional(),
    /** A hard memory cap per container, in MiB. Absent means none. */
    memoryMiB: z.number().int().min(64).optional(),
    /**
     * The cgroup parent, such as the systemd slice `aio.slice`. An empty
     * string means Docker's default. Absent means `aio.slice` when the
     * package installed that slice and Docker uses the systemd cgroup
     * driver, else Docker's default.
     */
    cgroupParent: z.string().optional(),
  })
  .strict();
export type ContainerResources = z.infer<typeof ContainerResourcesSchema>;

/** The resource defaults; see `ContainerResourcesSchema`. */
export const DEFAULT_CPU_PERCENT = 75;
export const DEFAULT_CPU_SHARES = 256;
export const DEFAULT_IO_WEIGHT = 100;

/** The body of a settings patch's `containerResources`; `null` clears a field. */
export const ContainerResourcesPatchSchema = z
  .object({
    threads: ContainerResourcesSchema.shape.threads.unwrap().nullable(),
    cpuPercent: ContainerResourcesSchema.shape.cpuPercent.unwrap().nullable(),
    cpuShares: ContainerResourcesSchema.shape.cpuShares.unwrap().nullable(),
    ioWeight: ContainerResourcesSchema.shape.ioWeight.unwrap().nullable(),
    memoryMiB: ContainerResourcesSchema.shape.memoryMiB.unwrap().nullable(),
    cgroupParent: ContainerResourcesSchema.shape.cgroupParent.unwrap().nullable(),
  })
  .partial()
  .strict();
export type ContainerResourcesPatch = z.infer<typeof ContainerResourcesPatchSchema>;

/**
 * Applies a patch to the stored settings. A `null` field goes back to its
 * default, and a `null` patch clears them all. Returns `undefined` when no
 * field is left.
 */
export function patchContainerResources(
  current: ContainerResources | undefined,
  patch: ContainerResourcesPatch | null,
): ContainerResources | undefined {
  if (patch === null) return undefined;
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return Object.keys(next).length > 0 ? (next as ContainerResources) : undefined;
}
