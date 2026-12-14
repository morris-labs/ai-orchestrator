// Rerunning the setup after a restart (W4): the environment that the plan's
// setup commands make, such as a package manager shim or a browser cache,
// lives in the container, not in the build's files, so a container restart
// loses it. The engine records the container's start identity in
// `preflight.json`, and on each drive with another identity it runs the
// setup commands and the "commands run" check again before any seat call.
// A hand repair that a resolution passes with `setup` joins the plan's setup
// commands, so the next restart replays it.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BuildPlanInput } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { CART_DONE, REPORT, buildWorld, cartPlan, type BuildWorld } from "./harness.js";
import { tempDir } from "../tmp.js";

/**
 * The container state of a world: `env` holds what the setup command makes,
 * as a browser cache or a package manager shim does, and `link` holds a
 * hand repair's result, as the corepack link of the T4 measurement did.
 * Both live outside the build's files, and a restart loses both.
 */
interface Container {
  env: string;
  link: string;
  /** Counts the setup runs, outside the container state. */
  runs: string;
  identity: string;
}

/** A setup script that needs the hand repair in `link` and makes the test runner in `env`. */
const SETUP = [
  'import { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";',
  "const [env, link, runs] = process.argv.slice(2);",
  'appendFileSync(runs, "run\\n");',
  "if (!existsSync(`${link}/ok`)) {",
  '  console.error("EACCES: permission denied, symlink");',
  "  process.exit(1);",
  "}",
  "mkdirSync(`${env}/bin`, { recursive: true });",
  'writeFileSync(`${env}/bin/runner`, "#!/bin/sh\\nexec node \\"$@\\"\\n");',
  "chmodSync(`${env}/bin/runner`, 0o755);",
  "",
].join("\n");

async function world(container: Container): Promise<BuildWorld> {
  const w = await buildWorld({ containerStart: () => Promise.resolve(container.identity) });
  writeFileSync(join(w.root, "setup.mjs"), SETUP);
  w.git(w.root, "add", "-A");
  w.git(w.root, "commit", "-q", "-m", "build: add the setup script");
  return w;
}

function container(): Container {
  const root = tempDir("aio-container-");
  const c = {
    env: join(root, "env"),
    link: join(root, "link"),
    runs: join(root, "runs"),
    identity: "boot-1/100",
  };
  writeFileSync(c.runs, "");
  repair(c);
  return c;
}

/** The hand repair, as a shell command and as done by hand. */
function repairCommand(c: Container): string {
  return `mkdir -p ${c.link} && touch ${c.link}/ok`;
}
function repair(c: Container): void {
  rmSync(c.link, { recursive: true, force: true });
  mkdirSync(c.link, { recursive: true });
  writeFileSync(join(c.link, "ok"), "");
}

/** A container restart: a new start identity, and the container state gone. */
function restartContainer(c: Container, identity: string): void {
  c.identity = identity;
  rmSync(c.env, { recursive: true, force: true });
  rmSync(c.link, { recursive: true, force: true });
}

function setupRuns(c: Container): number {
  return readFileSync(c.runs, "utf8")
    .split("\n")
    .filter((l) => l === "run").length;
}

/** A two-task plan whose test command needs the runner that the setup command makes. */
function plan(c: Container): BuildPlanInput {
  return cartPlan({
    size: "medium",
    criteria: [
      { id: "AC1", text: "The cart reports the sum of its item prices." },
      { id: "AC2", text: "The shop prints a receipt." },
    ],
    tasks: [
      {
        id: "T1",
        title: "Cart total",
        description: "Make total() return the sum of the item prices.",
        ownedFiles: ["src/cart.mjs"],
        criteria: ["AC1"],
        tests: ["test/cart.test.mjs"],
      },
      {
        id: "T2",
        title: "Receipt",
        description: "Print a receipt.",
        ownedFiles: ["src/receipt.mjs"],
        criteria: ["AC2"],
        tests: ["test/receipt.test.mjs"],
        dependsOn: ["T1"],
      },
    ],
    commands: {
      setup: [{ command: `node setup.mjs ${c.env} ${c.link} ${c.runs}` }],
      test: [{ command: `${c.env}/bin/runner test/cart.test.mjs` }],
      typecheck: [{ command: "node --check src/cart.mjs" }],
      lint: [{ command: "node lint.mjs" }],
    },
  });
}

const T1 = { match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": CART_DONE } };
const T2 = {
  match: "Task T2",
  output: { summary: "Added the receipt.", criteria: [{ id: "AC2", met: true }] },
  writeFiles: { "src/receipt.mjs": "export const receipt = () => 'Total';\n" },
};
/** T2's first call, which the test restarts the engine during. */
const T2_SLOW = { ...T2, times: 1, delayMs: 5_000 };

interface SavedPreflight {
  container?: string;
  restarts?: { container: string; setup: { command: string; passed: boolean }[] }[];
}

async function waitForCall(w: BuildWorld, text: string, count = 1): Promise<void> {
  const end = Date.now() + 20_000;
  while (w.calls().filter((c) => c.prompt.includes(text)).length < count) {
    if (Date.now() > end) throw new Error(`no call with ${text}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("the setup after a container restart", () => {
  it("records the container's start identity with the preflight results", async () => {
    const c = container();
    const w = await world(c);
    w.script({ claude: [T1, T2] });

    await w.start("cart-total", plan(c));
    const state = await w.settle("cart-total");

    expect(state).toMatchObject({ step: "review" });
    const preflight = JSON.parse(w.file("cart-total", "preflight.json")) as SavedPreflight;
    expect(preflight.container).toBe("boot-1/100");
    expect(preflight.restarts).toBeUndefined();
    expect(setupRuns(c)).toBe(1);
  });

  it("runs the setup again after a restart between tasks, before the next seat call", async () => {
    const c = container();
    const w = await world(c);
    w.script({ claude: [T1, T2_SLOW, T2] });
    await w.start("cart-total", plan(c));
    await waitForCall(w, "Task T2");

    // The box restarts: the runner and the hand repair are gone.
    restartContainer(c, "boot-1/200");
    repair(c); // The image provides the repair, as 3.8.3's image does for corepack.
    await w.restart();
    const state = await w.settle("cart-total");

    expect(state).toMatchObject({ step: "review", escalations: [] });
    expect(state.tasks.map((t) => t.status)).toEqual(["done", "done"]);
    expect(setupRuns(c)).toBe(2);
    const preflight = JSON.parse(w.file("cart-total", "preflight.json")) as SavedPreflight;
    expect(preflight.container).toBe("boot-1/200");
    expect(preflight.restarts).toEqual([
      expect.objectContaining({
        container: "boot-1/200",
        setup: [expect.objectContaining({ passed: true })],
      }),
    ]);
  });

  it("runs the setup again for a preflight record from an engine that recorded no container", async () => {
    const c = container();
    const w = await world(c);
    w.script({ claude: [T1, T2_SLOW, T2] });
    await w.start("cart-total", plan(c));
    await waitForCall(w, "Task T2");

    // An engine before the check wrote no start identity, and an engine
    // install restarts every container, so the same identity still counts
    // as another container.
    const file = join(w.dir("cart-total"), "preflight.json");
    const { container: _recorded, ...older } = JSON.parse(
      readFileSync(file, "utf8"),
    ) as SavedPreflight;
    writeFileSync(file, JSON.stringify(older));
    await w.restart();
    const state = await w.settle("cart-total");

    expect(state).toMatchObject({ step: "review", escalations: [] });
    expect(setupRuns(c)).toBe(2);
    const preflight = JSON.parse(w.file("cart-total", "preflight.json")) as SavedPreflight;
    expect(preflight.container).toBe("boot-1/100");
    expect(preflight.restarts).toEqual([expect.objectContaining({ container: "boot-1/100" })]);
  });

  it("escalates a check command that can't run after a restart, though the setup passes", async () => {
    const c = container();
    const w = await world(c);
    // A tool that the old container had and that no setup command makes.
    const tool = join(tempDir("aio-tool-"), "check");
    writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const p = plan(c);
    p.commands = { ...p.commands, typecheck: [{ command: `${tool} src/cart.mjs` }] };
    w.script({ claude: [T1, T2_SLOW, T2] });
    await w.start("cart-total", p);
    await waitForCall(w, "Task T2");

    restartContainer(c, "boot-1/200");
    repair(c);
    rmSync(tool);
    await w.restart();
    const stopped = await w.settle("cart-total");

    expect(setupRuns(c)).toBe(2);
    expect(stopped).toMatchObject({ status: "waiting_escalation", step: "tasks" });
    expect(stopped.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "preflight", taskId: null }),
    ]);
    expect(stopped.escalations[0]?.summary).toMatch(
      /after a container restart, .*can't run: typecheck command/,
    );
    // No seat call ran after the restart.
    expect(w.calls().filter((call) => call.prompt.includes("Task T2"))).toHaveLength(1);
  });

  it("runs nothing again when the engine restarts in the same container", async () => {
    const c = container();
    const w = await world(c);
    w.script({ claude: [T1, T2_SLOW, T2] });
    await w.start("cart-total", plan(c));
    await waitForCall(w, "Task T2");

    await w.restart();
    const state = await w.settle("cart-total");

    expect(state).toMatchObject({ step: "review", escalations: [] });
    expect(setupRuns(c)).toBe(1);
  });

  it("escalates a setup that fails after a restart before any seat call, and replays a repair that the resolution passes", async () => {
    const c = container();
    const w = await world(c);
    w.script({ claude: [T1, T2_SLOW, T2] });
    await w.start("cart-total", plan(c));
    await waitForCall(w, "Task T2");

    // The restart loses the hand repair too, and the setup command fails without it.
    restartContainer(c, "boot-1/200");
    await w.restart();
    const stopped = await w.settle("cart-total");

    expect(stopped).toMatchObject({ status: "waiting_escalation", step: "tasks" });
    expect(stopped.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "preflight", taskId: null }),
    ]);
    expect(stopped.escalations[0]?.summary).toContain("after a container restart");
    const details = (JSON.parse(w.file("cart-total", "escalations/E1.json")) as { details: string })
      .details;
    expect(details).toContain("EACCES");
    expect(details).toContain("--setup");
    // No seat call ran after the restart.
    expect(w.calls().filter((call) => call.prompt.includes("Task T2"))).toHaveLength(1);

    // The Project manager repairs by hand and passes the repair.
    await w.manager.resolve("cart-total", {
      escalation: "E1",
      action: "retry",
      note: "Recreated the link that the setup command needs.",
      setup: repairCommand(c),
    });
    const done = await w.waitFor("cart-total", (s) => s.tasks.every((t) => t.status === "done"));

    expect(done.escalations[0]?.resolution).toMatchObject({ setup: repairCommand(c) });
    const saved = JSON.parse(w.file("cart-total", "plan.json")) as BuildPlanInput;
    // The repair runs before the plan's own setup commands, which need it.
    expect(saved.commands.setup?.map((s) => s.command)).toEqual([
      repairCommand(c),
      `node setup.mjs ${c.env} ${c.link} ${c.runs}`,
    ]);

    // The next restart replays the repair, and the build needs no escalation.
    await w.settle("cart-total");
    restartContainer(c, "boot-1/300");
    await w.restart();
    await w.manager.resume("cart-total");
    await w.settle("cart-total");
    const preflight = JSON.parse(w.file("cart-total", "preflight.json")) as SavedPreflight;

    expect(preflight.container).toBe("boot-1/300");
    expect(existsSync(join(c.link, "ok"))).toBe(true);
    expect((await w.manager.get("cart-total"))?.escalations).toHaveLength(1);
  });

  it("refuses setup with an action that doesn't retry, and keeps the escalation open", async () => {
    const c = container();
    const w = await world(c);
    w.script({ claude: [T1, T2_SLOW, T2] });
    await w.start("cart-total", plan(c));
    await waitForCall(w, "Task T2");
    restartContainer(c, "boot-1/200");
    await w.restart();
    const stopped = await w.settle("cart-total");
    expect(stopped.escalations[0]).toMatchObject({ id: "E1", kind: "preflight" });

    // The escalate action hands the escalation to the owner, which used to drop the command.
    await expect(
      w.manager.resolve("cart-total", {
        escalation: "E1",
        action: "escalate",
        note: "Recreated the link that the setup command needs.",
        setup: repairCommand(c),
      }),
    ).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(
        /Only a retry or clarify .* takes a setup command\. The escalate action doesn't run the setup again/,
      ),
    });
    const after = await w.manager.get("cart-total");
    expect(after?.escalations[0]).toMatchObject({
      status: "open",
      level: "project_manager",
    });
    const saved = JSON.parse(w.file("cart-total", "plan.json")) as BuildPlanInput;
    expect(saved.commands.setup?.map((s) => s.command)).toEqual([
      `node setup.mjs ${c.env} ${c.link} ${c.runs}`,
    ]);
  });

  it("refuses setup on a resolution of an escalation other than preflight", async () => {
    const c = container();
    const w = await world(c);
    // The Developer changes a file it doesn't own, which raises an unowned_files escalation.
    w.script({ claude: [{ ...T1, writeFiles: { ...T1.writeFiles, "README.md": "# Cart\n" } }] });
    await w.start("cart-total", plan(c));
    const state = await w.settle("cart-total");
    expect(state.escalations[0]).toMatchObject({ kind: "unowned_files" });

    await expect(
      w.manager.resolve("cart-total", { escalation: "E1", action: "retry", setup: "true" }),
    ).rejects.toMatchObject({ code: "validation", message: expect.stringMatching(/preflight/) });
  });
});
