// The plan gap checks a freeze runs: shared files without an owner, a task
// that uses a file another task owns without depending on it, and a task's
// tests that another task owns or that import another task's files.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BuildTaskSchema, type BuildTask } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { planGaps } from "../../src/build/plan-check.js";
import { tempDir } from "../tmp.js";

const API = "packages/contracts/src/api.ts";
const ROUTES = "packages/server/src/api/handlers.ts";

function task(id: string, fields: Partial<BuildTask> = {}): BuildTask {
  return BuildTaskSchema.parse({
    id,
    title: `Task ${id}`,
    description: `Build part ${id}.`,
    ownedFiles: [`src/${id}.ts`],
    criteria: ["AC1"],
    tests: [`test/${id}.test.ts`],
    ...fields,
  });
}

/** A repository with `files` in it, as the planning seats read it. */
function repo(files: Record<string, string>): string {
  const root = tempDir("aio-plan-gaps-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("planGaps", () => {
  it("finds no gap in a plan whose tasks depend on the owners of the files they use", async () => {
    const tasks = [
      task("T1", { ownedFiles: ["src/T1.ts", API], contracts: [API] }),
      task("T2", { contracts: [API], dependsOn: ["T1"] }),
      task("T3", { contracts: [API], dependsOn: ["T2"] }),
    ];

    expect(await planGaps({ tasks, sharedFiles: [API] }, repo({}))).toEqual([]);
  });

  it("finds a shared file that no task owns", async () => {
    const tasks = [task("T1", { contracts: [API] }), task("T2", { contracts: [API] })];

    expect(await planGaps({ tasks, sharedFiles: [API] }, repo({}))).toEqual([
      expect.stringMatching(
        /^No task owns the shared file packages\/contracts\/src\/api\.ts, so after the Contracts step no task can change it/,
      ),
    ]);
  });

  it("finds a task that uses a file another task owns without depending on it", async () => {
    const tasks = [
      task("T2", { ownedFiles: ["src/T2.ts", API], contracts: [API] }),
      task("T3", { contracts: [API] }),
    ];

    expect(await planGaps({ tasks, sharedFiles: [API] }, repo({}))).toEqual([
      "Task T3 lists packages/contracts/src/api.ts in its contracts, which task T2 owns, but T3 doesn't depend on T2. Add T2 to T3's dependsOn, so that T3 starts from T2's changes to it.",
    ]);
  });

  it("finds a task whose tests another task owns", async () => {
    const tasks = [
      task("T1", { ownedFiles: ["src/T1.ts", "test/T2.test.ts"] }),
      task("T2", { tests: ["test/T2.test.ts"] }),
    ];

    expect(await planGaps({ tasks }, repo({}))).toEqual([
      "Task T2 lists the test test/T2.test.ts, which task T1 owns. Give each task test files of its own.",
    ]);
  });

  it("finds an existing test of a task that imports a file another task owns", async () => {
    const root = repo({
      "packages/cli/test/cli.test.ts": [
        'import { describe } from "vitest";',
        'import { serve } from "../../server/src/api/handlers.js";',
        'import type { Api } from "@aio/contracts";',
        "",
      ].join("\n"),
      [ROUTES]: "export function serve() {}\n",
    });
    const tasks = [
      task("T2", { ownedFiles: [ROUTES] }),
      task("T3", {
        ownedFiles: ["packages/cli/src/program.ts"],
        tests: ["packages/cli/test/cli.test.ts"],
      }),
    ];

    expect(await planGaps({ tasks }, root)).toEqual([
      "Task T3's test packages/cli/test/cli.test.ts imports packages/server/src/api/handlers.ts, which task T2 owns, but T3 doesn't depend on T2. Add T2 to T3's dependsOn, or move the test to T2.",
    ]);
    const ordered = [tasks[0]!, { ...tasks[1]!, dependsOn: ["T2"] }];
    expect(await planGaps({ tasks: ordered }, root)).toEqual([]);
  });
});

describe("planGaps for an existing test that enumerates a contract", () => {
  const CATALOG = "packages/server/test/api/routes.test.ts";

  /** A workspace whose route catalog test checks that it has a case for every route in the contract. */
  function catalogRepo(spec = "@example/contracts"): string {
    return repo({
      "packages/contracts/package.json": JSON.stringify({ name: "@example/contracts" }),
      [API]: 'export const serverRoutes = { "usage.get": { kind: "http" } };\n',
      [CATALOG]: [
        `import { serverRoutes } from "${spec}";`,
        'import { expect, it } from "vitest";',
        'const cases = [{ key: "usage.get" }];',
        'it("has a case for every HTTP route", () => {',
        "  expect(cases.map((c) => c.key)).toEqual(Object.keys(serverRoutes));",
        "});",
        "",
      ].join("\n"),
    });
  }

  /** The plan that the catalog test broke: the contract task lists the test, but not as a contract. */
  function catalogTasks(contracts: readonly string[] = [API]): BuildTask[] {
    return [
      task("T1"),
      task("T2", {
        ownedFiles: [API, CATALOG],
        contracts: [...contracts],
        tests: [CATALOG],
        dependsOn: ["T1"],
      }),
    ];
  }

  it("finds a catalog test that the Contracts step can't change", async () => {
    expect(await planGaps({ tasks: catalogTasks() }, catalogRepo())).toEqual([
      `The existing test ${CATALOG} enumerates serverRoutes from the contract file ${API}, so a contract change that adds an entry to it fails the test until the test gets a case for the entry. The Contracts step can't change the test, because it is a test path or no task owns it. Add ${CATALOG} to the contracts of task T2, which lists ${API}, so that the Contracts step can add the case.`,
    ]);
  });

  it("finds the gap for a catalog test that imports the contract by a relative path", async () => {
    const gaps = await planGaps(
      { tasks: catalogTasks() },
      catalogRepo("../../../contracts/src/api.js"),
    );

    expect(gaps).toEqual([expect.stringContaining(`The existing test ${CATALOG} enumerates`)]);
  });

  it("finds no gap once the catalog test is a contract, or in a small build", async () => {
    const root = catalogRepo();

    expect(await planGaps({ tasks: catalogTasks([API, CATALOG]) }, root)).toEqual([]);
    expect(await planGaps({ tasks: catalogTasks(), size: "small" }, root)).toEqual([]);
  });

  it("finds no gap for a test that uses a contract without enumerating it", async () => {
    const root = repo({
      "packages/contracts/package.json": JSON.stringify({ name: "@example/contracts" }),
      [API]: 'export const serverRoutes = { "usage.get": { kind: "http" } };\n',
      [CATALOG]: [
        'import { serverRoutes } from "@example/contracts";',
        'it("reads a route", () => expect(serverRoutes["usage.get"]).toBeDefined());',
        "",
      ].join("\n"),
    });

    expect(await planGaps({ tasks: catalogTasks() }, root)).toEqual([]);
  });
});
