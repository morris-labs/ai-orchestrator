// Project container resources: the CPU topology the host reports, the CPU
// set and caps the settings ask for, and the cgroup parent.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AIO_SLICE,
  defaultThreads,
  formatCpuList,
  parseCpuList,
  pickCpuset,
  planContainerResources,
  readCpuTopology,
  type CpuTopology,
} from "../../src/docker/resources.js";
import { tempDir } from "../tmp.js";

/** 16 cores with SMT, numbered as most x86 kernels do: CPU n and n+16 share a core. */
const SPLIT_SMT: CpuTopology = Array.from({ length: 16 }, (_, i) => [i, i + 16]);
/** 4 cores with SMT, numbered with siblings next to each other. */
const ADJACENT_SMT: CpuTopology = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
];
const NO_SMT: CpuTopology = [[0], [1], [2], [3]];

function writeCpu(root: string, cpu: number, siblings: string): void {
  const dir = path.join(root, `cpu${cpu}`, "topology");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "thread_siblings_list"), `${siblings}\n`);
}

describe("CPU lists", () => {
  it("parses and formats the kernel's list syntax", () => {
    expect(parseCpuList("0-3,8,10-11\n")).toEqual([0, 1, 2, 3, 8, 10, 11]);
    expect(parseCpuList("5")).toEqual([5]);
    expect(formatCpuList([11, 2, 3, 4, 8, 10])).toBe("2-4,8,10-11");
    expect(formatCpuList([7])).toBe("7");
  });
});

describe("readCpuTopology", () => {
  it("groups the online CPUs into cores by their sibling lists", () => {
    const root = tempDir("aio-cpu-");
    fs.writeFileSync(path.join(root, "online"), "0-3\n");
    writeCpu(root, 0, "0,2");
    writeCpu(root, 1, "1,3");
    writeCpu(root, 2, "0,2");
    writeCpu(root, 3, "1,3");
    expect(readCpuTopology(root)).toEqual([
      [0, 2],
      [1, 3],
    ]);
  });

  it("returns null when the host has no CPU topology to read", () => {
    expect(readCpuTopology(path.join(tempDir("aio-cpu-"), "missing"))).toBeNull();
  });
});

describe("defaultThreads", () => {
  it("leaves the desktop a reserve on every host size", () => {
    expect(defaultThreads(32)).toBe(28);
    expect(defaultThreads(16)).toBe(14);
    expect(defaultThreads(8)).toBe(6);
    expect(defaultThreads(4)).toBe(2);
    expect(defaultThreads(2)).toBe(2);
    expect(defaultThreads(1)).toBe(1);
  });
});

describe("pickCpuset", () => {
  it("keeps whole cores free at the low end with split SMT numbering", () => {
    expect(formatCpuList(pickCpuset(SPLIT_SMT, 28))).toBe("2-15,18-31");
  });

  it("keeps whole cores free with adjacent SMT numbering", () => {
    expect(formatCpuList(pickCpuset(ADJACENT_SMT, 4))).toBe("4-7");
  });

  it("takes one thread of a core for an odd count", () => {
    expect(formatCpuList(pickCpuset(ADJACENT_SMT, 3))).toBe("5-7");
    expect(formatCpuList(pickCpuset(NO_SMT, 3))).toBe("1-3");
  });

  it("takes every thread when asked for more than the host has", () => {
    expect(formatCpuList(pickCpuset(NO_SMT, 99))).toBe("0-3");
  });
});

describe("planContainerResources", () => {
  const host = { topology: SPLIT_SMT, cgroupParent: AIO_SLICE };

  it("defaults to low weights, the host's threads minus a reserve, and a 75% cap", () => {
    expect(planContainerResources(undefined, host)).toEqual({
      cgroupParent: "aio.slice",
      cpuShares: 256,
      blkioWeight: 100,
      cpusetCpus: "2-15,18-31",
      nanoCpus: 21_000_000_000,
    });
  });

  it("applies a thread count, a percent, and a memory cap", () => {
    expect(
      planContainerResources({ threads: 16, cpuPercent: 75, memoryMiB: 8192 }, host),
    ).toMatchObject({
      cpusetCpus: "8-15,24-31",
      nanoCpus: 12_000_000_000,
      memory: 8 * 1024 ** 3,
      memorySwap: 16 * 1024 ** 3,
    });
  });

  it("reads 0 threads as every thread and 100% as no cap beyond them", () => {
    expect(planContainerResources({ threads: 0, cpuPercent: 100 }, host)).toMatchObject({
      cpusetCpus: "0-31",
      nanoCpus: 32_000_000_000,
    });
  });

  it("uses a cgroup parent the settings name, and none when they name the empty one", () => {
    expect(planContainerResources({ cgroupParent: "box.slice" }, host).cgroupParent).toBe(
      "box.slice",
    );
    expect(planContainerResources({ cgroupParent: "" }, host)).not.toHaveProperty("cgroupParent");
    expect(
      planContainerResources(undefined, { topology: SPLIT_SMT, cgroupParent: undefined }),
    ).not.toHaveProperty("cgroupParent");
  });

  it("sets no CPU set without a topology, and caps from the engine's CPU count", () => {
    expect(planContainerResources(undefined, { topology: null, ncpu: 8 })).toEqual({
      cpuShares: 256,
      blkioWeight: 100,
      nanoCpus: 4_500_000_000,
    });
  });

  it("turns the I/O weight off with 0", () => {
    expect(planContainerResources({ ioWeight: 0 }, host)).not.toHaveProperty("blkioWeight");
  });
});
