#!/usr/bin/env node
// Runs the exploring call of the harden step alone, against a repository and
// a build plan, with a real vendor CLI. It uses the build engine's own code
// for the clone, the prompt, the input token cap, the files it takes, and the
// check of each bug's test, so a run shows what the call finds without a
// whole build. It changes nothing in the repository.
//
// The call costs money and gives its agent a shell. Run it in a container or
// another place where the agent can do no harm. `--dry-run` makes everything
// except the call. Run `node tools/explore/explore.mjs --help` for the
// options, and build the workspace first.
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { BuildPlanSchema } from "../../packages/contracts/dist/index.js";

const ENGINE = "../../packages/engine/dist";
const { isFlowSource } = await import(`${ENGINE}/group/flows.js`);
const { bridgeAdapters, createAdapters, AdapterError } = await import(
  `${ENGINE}/adapters/index.js`
);
const explore = await import(`${ENGINE}/build/explore.js`);
const { startAndProbe } = await import(`${ENGINE}/build/fresh-clone.js`);
const { inTestEnvironment } = await import(`${ENGINE}/build/test-command.js`);
const { runRedCheck } = await import(`${ENGINE}/build/red-check.js`);
const { loadRole } = await import(`${ENGINE}/build/roles/index.js`);
const { seatCallSpec } = await import(`${ENGINE}/build/seat-call.js`);
const { BuildWorktree } = await import(`${ENGINE}/build/worktree.js`);
const { chooseTierModel } = await import(`${ENGINE}/calls/routing.js`);
const { stopLeftovers } = await import(`${ENGINE}/process/strays.js`);
const { ExecaRunner, ShellRunner } = await import(`${ENGINE}/range/exec.js`);

const USAGE = `Usage: node tools/explore/explore.mjs --repo REPO --branch BRANCH --plan PLAN --out OUT [options]

Runs one exploring call of the harden step against a branch, then checks each
bug's test twice, the way a build does. The call is a paid one.

Required:
  --repo REPO       The repository or Git bundle that holds the branch.
  --branch BRANCH   The finished build's branch.
  --plan PLAN       The build plan, as JSON.
  --out OUT         The folder for the results. It must not exist, or be empty.

Options:
  --base COMMIT     The commit that the build started from. The prompt names the
                    flows through the state that the files changed since then
                    share. Default: the flows of every source file.
  --vendor VENDOR   codex or claude. Default: the Test engineer's vendor.
  --model MODEL     The model. Default: the model of the Test engineer's tier.
  --effort EFFORT   The effort. Default: the Test engineer's.
  --minutes N       The call's time limit. Default: the Test engineer's.
  --max-input-tokens N
                    The call's input token cap. Default: ${explore.EXPLORE_TOKEN_CAP}.
  --setup COMMAND   A setup command. Repeat it for more. They take the place
                    of the plan's.
  --build COMMAND   The same for the build commands.
  --start COMMAND   The command that starts the product, in place of the
                    plan's. It needs --ready-port or --ready-url.
  --ready-port PORT The port that the product listens on.
  --ready-url URL   The URL that answers once the product runs.
  --dry-run         Makes no call: prepares the clone, checks that the product
                    starts there, and writes the prompt.
  -h, --help        Shows this help.

Files in OUT:
  prompt.md     The prompt.
  report.json   The agent's report.
  result.json   Each bug with its basis check and its test's two results, what
                the engine left in the clone, the tokens, and the time.
  tests/        The test files that the engine takes from the clone.
`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function options() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        repo: { type: "string" },
        branch: { type: "string" },
        base: { type: "string" },
        plan: { type: "string" },
        out: { type: "string" },
        vendor: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        minutes: { type: "string" },
        "max-input-tokens": { type: "string" },
        setup: { type: "string", multiple: true },
        build: { type: "string", multiple: true },
        start: { type: "string" },
        "ready-port": { type: "string" },
        "ready-url": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    fail(`${error.message}\nRun node tools/explore/explore.mjs --help for the options.`);
  }
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  for (const name of ["repo", "branch", "plan", "out"]) {
    if (!values[name]) fail(`--${name} is missing.\n\n${USAGE}`);
  }
  if (values.vendor && !["codex", "claude"].includes(values.vendor)) {
    fail("--vendor takes codex or claude.");
  }
  if (values.start && !values["ready-port"] === !values["ready-url"]) {
    fail("--start needs either --ready-port or --ready-url.");
  }
  return values;
}

function count(text, name, fallback) {
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) fail(`--${name} takes a whole number above 0.`);
  return value;
}

/** The plan, with the commands that the options replace. */
async function readPlan(values) {
  const plan = JSON.parse(await readFile(values.plan, "utf8"));
  const commands = { ...plan.commands };
  if (values.setup) commands.setup = values.setup.map((command) => ({ command }));
  if (values.build) commands.build = values.build.map((command) => ({ command }));
  if (values.start) {
    const ready = values["ready-url"]
      ? { url: values["ready-url"] }
      : { port: count(values["ready-port"], "ready-port") };
    commands.start = [{ command: values.start, ready }];
  }
  const parsed = BuildPlanSchema.safeParse({ ...plan, commands });
  if (!parsed.success) fail(`The plan isn't valid: ${parsed.error.message}`);
  if ((parsed.data.commands.start ?? []).length === 0) {
    fail("The plan has no start command: give one with --start and --ready-port.");
  }
  return parsed.data;
}

const started = Date.now();
function log(message) {
  const seconds = Math.round((Date.now() - started) / 1000);
  process.stderr.write(`[${seconds}s] ${message}\n`);
}

const values = options();
const maxInputTokens = count(
  values["max-input-tokens"],
  "max-input-tokens",
  explore.EXPLORE_TOKEN_CAP,
);
const minutes = count(values.minutes, "minutes", undefined);
const plan = await readPlan(values);
const out = resolve(values.out);
await mkdir(out, { recursive: true });
if ((await readdir(out)).length > 0) fail(`${out} isn't empty.`);
const save = (name, value) =>
  writeFile(
    join(out, name),
    typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`,
  );

const cancel = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => cancel.abort(new Error(`The run got ${signal}.`)));
}
const git = new ExecaRunner();
const shell = new ShellRunner(git);
const source = resolve(values.repo);
const common = { git, shell, source, branch: values.branch, commands: plan.commands };

const busy = await explore.heldPorts(plan.commands, 0);
if (busy.length > 0) fail(`Another process holds port ${busy.join(", ")}. Stop it first.`);

log("Cloning the branch, then running the setup and build commands.");
let folder = "";
const opened = await explore.openExploreClone({
  ...common,
  signal: cancel.signal,
  opened: async (path) => {
    folder = path;
  },
});
if ("failed" in opened) {
  await save("failed.json", opened.failed);
  fail(`The clone isn't ready: \`${opened.failed.command}\` failed.\n${opened.failed.outputTail}`);
}
const { clone } = opened;

try {
  const role = await loadRole("test-engineer", clone.repo);
  const placement = {
    ...role.placement,
    ...(values.vendor ? { vendor: values.vendor } : {}),
    ...(values.effort ? { effort: values.effort } : {}),
    seat: role.name,
    fresh: true,
    sources: { vendor: "role", tier: "role", effort: "role" },
  };
  const rule = explore.bugTestRule(
    plan,
    plan.tasks.flatMap((task) => task.tests),
  );
  const spec = seatCallSpec(role, placement, {
    seat: role.name,
    key: "harden-use-1-1",
    step: "harden",
    task: {
      ...explore.exploreTask({
        plan,
        branch: values.branch,
        clone,
        rule,
        briefTests: [],
        sources: await flowSources(),
      }),
      ...(plan.ownerCriteria?.length ? { ownerCriteria: plan.ownerCriteria } : {}),
    },
    repoPath: clone.repo,
    scratchDir: clone.scratch,
    maxInputTokens,
    ...(minutes !== undefined ? { timeoutMinutes: minutes } : {}),
  });
  await save("prompt.md", spec.request.prompt);
  const { vendor } = placement;
  const model = values.model ?? chooseTierModel(undefined, undefined, vendor, placement.tier).model;
  log(
    `${vendor} ${model ?? "(the CLI's default model)"}, ${placement.effort} effort, at most ${maxInputTokens} input tokens and ${spec.request.timeoutMs / 60_000} minutes.`,
  );
  if (values["dry-run"]) {
    await tryStart();
    log(`Made no call. The prompt is in ${join(out, "prompt.md")}.`);
  } else {
    await run({ spec, vendor, model, rule });
  }
} finally {
  await explore.closeExploreClone(folder);
}

/** Starts the product in the clone, and fails the run when its ready probe gets no answer. */
async function tryStart() {
  for (const start of plan.commands.start) {
    const line = { ...start, command: inTestEnvironment(start.command, plan.commands) };
    const result = await startAndProbe(line, start.ready, {
      cwd: clone.repo,
      shell,
      signal: cancel.signal,
    });
    log(
      result.passed
        ? `The product starts with \`${start.command}\`.`
        : `The product doesn't start with \`${start.command}\`: ${result.reason}\n${result.outputTail}`,
    );
    if (!result.passed) process.exitCode = 1;
  }
}

/** The branch's source files, or the ones changed since `--base`, for the prompt's flows. */
async function flowSources() {
  const args = values.base
    ? ["diff", "--name-only", "-z", values.base, "HEAD"]
    : ["ls-files", "-z"];
  const listed = await git.run("git", args, { cwd: clone.repo });
  if (listed.exitCode !== 0) throw new Error(`Git can't list the files: ${listed.stderr.trim()}`);
  const sources = [];
  for (const path of listed.stdout.split("\0").filter(isFlowSource)) {
    const content = await readFile(join(clone.repo, path), "utf8").catch(() => null);
    if (content !== null) sources.push({ path, content });
  }
  return sources;
}

async function run({ spec, vendor, model, rule }) {
  const adapter = bridgeAdapters(createAdapters())[vendor];
  const began = Date.now();
  let report = null;
  let stopped = null;
  let tokens;
  let answeredBy = model;
  try {
    const result = await adapter.fix({
      ...spec.request,
      ...(model !== undefined ? { model } : {}),
      callKey: spec.key,
      signal: cancel.signal,
    });
    report = explore.parseReport(result.output);
    tokens = result.tokens;
    answeredBy = result.model;
  } catch (error) {
    if (!(error instanceof AdapterError)) throw error;
    stopped = { kind: error.kind, message: error.message };
    tokens = error.tokens;
    log(`The call stopped: ${error.message}`);
  }
  const took = Math.round((Date.now() - began) / 6_000) / 10;
  report ??= await explore.readSavedReport(clone.scratch);
  await save("report.json", report);
  const taken = await explore.takeTests(git, clone, rule, join(out, "tests"));

  // The check runs on the branch's own code, with only the taken tests added.
  log("Running each bug's test twice on the branch's code.");
  for (const args of [
    ["reset", "--hard", "-q", clone.commit],
    ["clean", "-fdq"],
  ]) {
    await git.run("git", args, { cwd: clone.repo });
  }
  for (const file of taken.files) {
    await cp(join(out, "tests", file), join(clone.repo, file));
  }
  const listed = (report?.bugs ?? []).map((bug, i) => ({ ...bug.test, criterion: `BUG:${i + 1}` }));
  const runnable = listed.filter((test) => taken.files.includes(test.file) && test.command !== "");
  const check = () =>
    runRedCheck({
      worktree: new BuildWorktree(git, clone.repo, clone.repo, values.branch),
      tests: runnable,
      commands: plan.commands,
      holds: new Set(),
      shell: stopLeftovers(shell),
      signal: cancel.signal,
    });
  const first = await check();
  const second = await check();
  const bugs = (report?.bugs ?? []).map((bug, i) => {
    const id = `BUG:${i + 1}`;
    const runs = [first, second].map((round) => round.tests.find((t) => t.criterion === id));
    const basis = explore.basisProblem(bug.basis, plan);
    return {
      id,
      ...bug,
      basisProblem: basis,
      runs: runs.map((r) =>
        r ? { outcome: r.outcome, reason: r.reason, output: r.outputTail } : null,
      ),
      valid: basis === null && runs.every((r) => r?.outcome === "failed"),
    };
  });
  await save("result.json", {
    commit: clone.commit,
    vendor,
    model: answeredBy ?? null,
    maxInputTokens,
    tokens: tokens ?? null,
    minutes: took,
    stopped,
    reported: report !== null,
    bugs,
    undefinedBehavior: report?.undefinedBehavior ?? [],
    tried: report?.tried ?? [],
    notTried: report?.notTried ?? [],
    files: taken.files,
    ignored: taken.ignored,
  });
  const valid = bugs.filter((b) => b.valid);
  log(
    `${bugs.length} reported, ${valid.length} with a valid basis and a test that fails twice, in ${took} minutes. Tokens: ${JSON.stringify(tokens ?? null)}.`,
  );
  for (const bug of bugs) {
    process.stdout.write(
      `${bug.id} (${bug.severity}, ${bug.valid ? "valid" : "not valid"}): ${bug.title}\n`,
    );
  }
  process.stdout.write(`The results are in ${join(out, "result.json")}.\n`);
  if (stopped !== null) process.exitCode = 1;
}
