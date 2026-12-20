// The stop of processes that outlive the call or command that started them.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MARK_ENV, stopLeftovers, stopProcessesIn } from "../../src/process/strays.js";
import { ExecaRunner, ShellRunner } from "../../src/range/exec.js";
import { tempDir } from "../tmp.js";

function folder(): string {
  return realpathSync(tempDir("aio-strays-"));
}

/** True while `pid` runs; a process that ended and that nobody reaped doesn't count. */
function runs(pid: number): boolean {
  if (!existsSync(`/proc/${pid}/stat`)) return false;
  return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
}

const shell = new ShellRunner(new ExecaRunner());

/** A command that leaves a process in its own session, and prints that process's ID. */
const LEAVES = "setsid sleep 300 >/dev/null 2>&1 & echo $!";

describe.runIf(existsSync("/proc/self/environ"))("the stop of leftover processes", () => {
  it("stops a process that a finished command left in a folder, and no other one", async () => {
    const [dir, other] = [folder(), folder()];
    const bystander = spawn("sleep", ["300"], { cwd: other, stdio: "ignore" });
    const { stdout } = await shell.run(LEAVES, [], { cwd: dir });
    const pid = Number(stdout.trim());
    expect(runs(pid)).toBe(true);

    expect(await stopProcessesIn(dir)).toBeGreaterThanOrEqual(1);

    expect(runs(pid)).toBe(false);
    expect(runs(bystander.pid ?? 0)).toBe(true);
    bystander.kill("SIGKILL");
  });

  it("stops what a marked command left running, and returns the command's result", async () => {
    const dir = folder();
    const result = await stopLeftovers(shell).run(`echo "$${MARK_ENV}" | wc -c; ${LEAVES}`, [], {
      cwd: dir,
    });

    expect(result.exitCode).toBe(0);
    const [mark, pid] = result.stdout.trim().split("\n").map(Number);
    expect(mark).toBeGreaterThan(1);
    expect(runs(pid ?? 0)).toBe(false);
  });
});
