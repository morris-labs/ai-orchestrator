// The tool that runs the harden step's exploring call alone, with the mock
// Codex in place of the real CLI.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempBase } from "./harness.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TOOL = path.join(ROOT, "tools/explore/explore.mjs");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tempBase(), "aio-e2e-explore-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A repository whose `total()` ignores quantities, on the branch `build/cart`. */
function shop(): string {
  const repo = path.join(dir, "shop");
  write(
    path.join(repo, "src/cart.mjs"),
    "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n",
  );
  write(
    path.join(repo, "server.mjs"),
    'import { createServer } from "node:http";\ncreateServer((_q, r) => r.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");\n',
  );
  write(path.join(repo, "test/cart.test.mjs"), "// AC1\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "build/cart");
  git("add", "-A");
  git(
    "-c",
    "user.name=Example",
    "-c",
    "user.email=owner@example.com",
    "commit",
    "-q",
    "-m",
    "feat: add the cart",
  );
  return repo;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function testFile(items: string, sum: number): string {
  return `import assert from "node:assert/strict";\nimport { total } from "../src/cart.mjs";\nassert.equal(total(${items}), ${sum});\n`;
}

function bug(name: string, basis: string) {
  const file = `test/bug-${name}.test.mjs`;
  return {
    title: `The total is wrong: ${name}`,
    severity: "medium",
    steps: ["Read the total."],
    expected: "The total is right.",
    actual: "The total is wrong.",
    basis,
    test: { file, name, command: `node ${file}` },
  };
}

/** Runs the tool against the shop with the mock Codex, and returns its output folder. */
async function run(
  ...extra: string[]
): Promise<{ out: string; status: number | null; text: string }> {
  const plan = path.join(dir, "plan.json");
  write(
    plan,
    JSON.stringify({
      title: "Add a cart",
      size: "medium",
      criteria: [{ id: "AC1", text: "The cart reports its total." }],
      tasks: [
        {
          id: "T1",
          title: "Cart",
          description: "Add the cart.",
          ownedFiles: ["src/cart.mjs"],
          criteria: ["AC1"],
          tests: ["test/cart.test.mjs"],
        },
      ],
      commands: { test: [{ command: "node test/cart.test.mjs" }] },
    }),
  );
  const scenario = path.join(dir, "scenario.json");
  write(
    scenario,
    JSON.stringify({
      codex: {
        responses: [
          {
            key: "harden-use-1-1",
            tokens: { input: 1200, output: 30 },
            output: {
              summary: "Used the cart.",
              bugs: [bug("quantity", "AC1"), bug("passes", "AC1"), bug("basis", "AC8")],
              undefinedBehavior: [],
              tried: ["Totals"],
              notTried: ["Payment"],
            },
            writeFiles: {
              "test/bug-quantity.test.mjs": testFile("[{ price: 2, quantity: 3 }]", 6),
              "test/bug-passes.test.mjs": testFile("[{ price: 2 }]", 2),
              "test/bug-basis.test.mjs": testFile("[{ price: 2, quantity: 2 }]", 4),
              "src/cart.mjs": "export const total = () => 0;\n",
            },
          },
        ],
      },
    }),
  );
  const bin = path.join(dir, "bin");
  const log = path.join(dir, "calls.jsonl");
  write(
    path.join(bin, "codex"),
    `#!/bin/sh\nexec ${JSON.stringify(path.join(ROOT, "tools/mock-clis/bin/codex"))} "$@"\n`,
  );
  chmodSync(path.join(bin, "codex"), 0o755);
  const out = path.join(dir, "out");
  const port = await freePort();
  const args = [
    ...["--repo", shop(), "--branch", "build/cart", "--plan", plan, "--out", out],
    ...["--start", `PORT=${port} node server.mjs`, "--ready-port", String(port)],
    ...extra,
  ];
  const result = spawnSync(process.execPath, [TOOL, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      MOCK_CLI_SCENARIO: scenario,
      MOCK_CLI_LOG: log,
      CODEX_HOME: path.join(dir, "codex-home"),
    },
  });
  return { out, status: result.status, text: `${result.stdout}${result.stderr}` };
}

describe("tools/explore", () => {
  it("makes one exploring call, and checks each bug's basis and test", async () => {
    const { out, status, text } = await run();

    expect(text).toContain("3 reported, 1 with a valid basis and a test that fails twice");
    expect(status).toBe(0);
    const result = JSON.parse(readFileSync(path.join(out, "result.json"), "utf8")) as {
      bugs: { id: string; valid: boolean; basisProblem: string | null }[];
      ignored: { path: string }[];
    };
    expect(result).toMatchObject({
      vendor: "codex",
      maxInputTokens: 3_000_000,
      tokens: { in: 1200 },
      stopped: null,
      notTried: ["Payment"],
    });
    expect(result.bugs.map((b) => [b.id, b.valid])).toEqual([
      ["BUG:1", true],
      ["BUG:2", false],
      ["BUG:3", false],
    ]);
    expect(result.bugs[2]?.basisProblem).toContain("no AC8");
    expect(result.ignored.map((f) => f.path)).toEqual(["src/cart.mjs"]);
    expect(existsSync(path.join(out, "tests/test/bug-quantity.test.mjs"))).toBe(true);
    const [call] = readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n");
    expect(existsSync((JSON.parse(call ?? "{}") as { cwd: string }).cwd)).toBe(false);
  });

  it("makes no call in a dry run, and writes the prompt", async () => {
    const { out, status, text } = await run("--dry-run");

    expect(text).toContain("Made no call");
    expect(status).toBe(0);
    expect(readFileSync(path.join(out, "prompt.md"), "utf8")).toContain("node server.mjs");
    expect(text).toContain("The product starts with");
    expect(existsSync(path.join(dir, "calls.jsonl"))).toBe(false);
  });
});
