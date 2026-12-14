// Derived flows: one flow reviewer per shared entity that two or more changed
// files write, found in code with no model call and no build plan.
import { describe, expect, it } from "vitest";
import { deriveFlows } from "../../src/group/flows.js";

const file = (path: string, ...lines: string[]) => ({ path, content: lines.join("\n") });

describe("deriveFlows", () => {
  it("gives one flow for a table that two changed files write, naming the entity and its writers", () => {
    const { flows } = deriveFlows([
      file("src/undo/service.ts", "db.prepare('DELETE FROM occurrences WHERE id = ?').run(id);"),
      file("src/chores/service.ts", "db.prepare('UPDATE occurrences SET due_date = ?').run(d);"),
      file("src/week/service.ts", "db.prepare('SELECT * FROM occurrences').all();"),
    ]);
    expect(flows).toHaveLength(1);
    const [flow] = flows;
    expect(flow?.entities).toEqual([{ kind: "table", name: "occurrences" }]);
    expect(flow?.writers).toEqual(["src/chores/service.ts", "src/undo/service.ts"]);
    expect(flow?.readers).toEqual(["src/week/service.ts"]);
    expect(flow?.files).toEqual([
      "src/chores/service.ts",
      "src/undo/service.ts",
      "src/week/service.ts",
    ]);
    expect(flow?.title).toContain("occurrences");
    expect(flow?.brief).toContain("Find behavior that breaks when two features meet");
    expect(flow?.brief).toContain("- src/undo/service.ts: deletes from occurrences");
    expect(flow?.brief).toContain("- src/chores/service.ts: updates occurrences");
  });

  it("ignores prose and import lines that read like SQL", () => {
    const { flows, notes } = deriveFlows([
      file(
        "src/a.ts",
        "// Insert into the list, then delete from the cache.",
        'import { x } from "members";',
      ),
      file(
        "src/b.ts",
        "/* insert into the queue; delete from the cache */",
        "from members import x",
      ),
    ]);
    expect(flows).toEqual([]);
    expect(notes).toEqual([
      "Found no shared state: no table, model, or state module that two or more changed source files write.",
    ]);
  });

  // A small app with a SQL store, where Undo, chore edits, deactivation, and
  // Restore each write the same tables.
  const app = [
    file(
      "src/actions/service.ts",
      "INSERT INTO history (id) VALUES (?)",
      "INSERT INTO occurrences (id) VALUES (?)",
      "DELETE FROM occurrences WHERE id = ?",
    ),
    file(
      "src/chores/service.ts",
      "INSERT INTO chores (id) VALUES (?)",
      "UPDATE chores SET name = ?",
      "UPDATE occurrences SET due_date = ?",
      "INSERT INTO rotation_members (chore_id) VALUES (?)",
    ),
    file(
      "src/deactivation/service.ts",
      "UPDATE members SET is_active = 0",
      "UPDATE occurrences SET assignee_id = ?",
      "DELETE FROM rotation_members WHERE chore_id = ?",
    ),
    file(
      "src/undo/service.ts",
      "DELETE FROM history WHERE id = ?",
      "DELETE FROM occurrences WHERE id = ?",
      "INSERT INTO occurrences (id) VALUES (?)",
    ),
    file(
      "src/restore/write.ts",
      ...["members", "chores", "rotation_members", "occurrences", "history"].map(
        (t) => `INSERT INTO ${t} (id) VALUES (?)`,
      ),
    ),
    file("src/archive/service.ts", "UPDATE chores SET archived_at = ?"),
    file(
      "src/members/service.ts",
      "INSERT INTO members (id) VALUES (?)",
      "UPDATE members SET name = ?",
    ),
    file("src/week/service.ts", "SELECT * FROM occurrences JOIN chores ON chores.id = chore_id"),
  ];

  it("ranks flows by how many changed files touch the entity, and folds an entity whose writers a flow already holds", () => {
    const { flows, notes } = deriveFlows(app);
    expect(notes).toEqual([]);
    expect(flows.map((f) => f.entities.map((e) => e.name))).toEqual([
      ["occurrences", "history", "rotation_members"],
      ["chores"],
      ["members"],
    ]);
    expect(flows[0]?.writers).toEqual([
      "src/actions/service.ts",
      "src/chores/service.ts",
      "src/deactivation/service.ts",
      "src/restore/write.ts",
      "src/undo/service.ts",
    ]);
    expect(flows[0]?.title).toBe("Shared state: occurrences, history, rotation_members");
    expect(flows.map((f) => f.id)).toEqual(["state-occurrences", "state-chores", "state-members"]);
  });

  it("caps the flows and the files of each flow, keeping writers before readers, and says what it left out", () => {
    const { flows, notes } = deriveFlows(app, { maxFlows: 2, maxFilesPerFlow: 4 });
    expect(flows.map((f) => f.id)).toEqual(["state-occurrences", "state-chores"]);
    expect(flows[0]?.files).toHaveLength(4);
    expect(flows[1]?.files).toEqual([
      "src/archive/service.ts",
      "src/chores/service.ts",
      "src/restore/write.ts",
      "src/week/service.ts",
    ]);
    expect(notes).toEqual([
      "Flow state-occurrences: left out 2 of its 6 files past the cap of 4.",
      "Left out 1 flow past the cap of 2: members.",
    ]);
  });

  it.each([
    [
      "Prisma",
      "a.ts",
      "await prisma.chore.update({ where });",
      "b.ts",
      "await tx.chore.deleteMany({});",
      "model",
      "chore",
    ],
    [
      "Django",
      "a.py",
      "Chore.objects.create(name=n)",
      "b.py",
      "Chore.objects.filter(id=i).update(name=n)",
      "model",
      "Chore",
    ],
    [
      "Kysely",
      "a.ts",
      "db.insertInto('chores').values(v)",
      "b.ts",
      'db.updateTable("chores").set(v)',
      "table",
      "chores",
    ],
    [
      "Knex",
      "a.js",
      "knex('chores').insert(v)",
      "b.js",
      "await db('chores').where(w).del()",
      "table",
      "chores",
    ],
    [
      "Drizzle",
      "a.ts",
      "db.insert(chores).values(v)",
      "b.ts",
      "db.delete(chores).where(w)",
      "table",
      "chores",
    ],
    [
      "Active Record",
      "a.rb",
      "Chore.create!(name: n)",
      "b.rb",
      "Chore.where(id: i).update_all(name: n)",
      "model",
      "Chore",
    ],
    [
      "Mongoose",
      "a.js",
      "await Chore.updateOne({ _id }, v)",
      "b.js",
      "await Chore.findByIdAndDelete(id)",
      "model",
      "Chore",
    ],
    [
      "MongoDB",
      "a.js",
      "db.collection('chores').insertOne(v)",
      "b.js",
      'db.collection("chores").deleteMany({})',
      "collection",
      "chores",
    ],
  ])("finds %s writes", (_name, a, aLine, b, bLine, kind, name) => {
    const { flows } = deriveFlows([file(`src/${a}`, aLine), file(`src/${b}`, bLine)]);
    expect(flows.map((f) => [f.entities, f.writers])).toEqual([
      [[{ kind, name }], [`src/${a}`, `src/${b}`]],
    ]);
  });

  it("leaves out calls that only look like writes", () => {
    const { flows } = deriveFlows([
      file("src/a.ts", "cache.delete(key); const o = Object.create(null); map.update(k);"),
      file("src/b.ts", "seen.delete(key); Object.create(proto); list.insert(x).values()"),
    ]);
    expect(flows).toEqual([]);
  });

  it("finds a state module that two changed files change through its setters", () => {
    const { flows } = deriveFlows([
      file(
        "src/client/store.ts",
        "export function setFilter(f) {}",
        "export const useFilter = () => {};",
      ),
      file("src/client/List.tsx", 'import { setFilter, useFilter } from "./store";'),
      file("src/client/Reset.tsx", "import { clearFilter } from './store.js';"),
      file("src/client/Badge.tsx", 'import { useFilter } from "./store";'),
      file("src/app/state.py", "def set_mode(m): pass"),
      file("src/app/a.py", "from .state import set_mode"),
      file("src/app/b.py", "from app.state import reset_mode, mode"),
    ]);
    expect(flows.map((f) => [f.entities, f.writers, f.readers, f.files])).toEqual([
      [
        [{ kind: "module", name: "src/client/store.ts" }],
        ["src/client/List.tsx", "src/client/Reset.tsx"],
        ["src/client/Badge.tsx"],
        [
          "src/client/Badge.tsx",
          "src/client/List.tsx",
          "src/client/Reset.tsx",
          "src/client/store.ts",
        ],
      ],
      [
        [{ kind: "module", name: "src/app/state.py" }],
        ["src/app/a.py", "src/app/b.py"],
        [],
        ["src/app/a.py", "src/app/b.py", "src/app/state.py"],
      ],
    ]);
    expect(flows.map((f) => f.id)).toEqual(["state-store", "state-state"]);
    expect(flows[0]?.brief).toContain("- src/client/List.tsx: calls setFilter");
    expect(flows[0]?.brief).toContain("Defined in:\n- src/client/store.ts");
  });

  it("adds the file that defines a table to the table's flow", () => {
    const { flows } = deriveFlows([
      file("src/db/schema.sql", "CREATE TABLE IF NOT EXISTS occurrences (id INTEGER PRIMARY KEY);"),
      file("src/a.ts", "UPDATE occurrences SET x = 1"),
      file("src/b.ts", "DELETE FROM occurrences"),
    ]);
    expect(flows[0]?.files).toEqual(["src/a.ts", "src/b.ts", "src/db/schema.sql"]);
    expect(flows[0]?.brief).toContain("Defined in:\n- src/db/schema.sql");
  });

  it("leaves out modules that aren't state, such as an API client", () => {
    const { flows } = deriveFlows([
      file("src/client/api.ts", "export function createChore() {}"),
      file("src/a.tsx", 'import { createChore } from "./client/api";'),
      file("src/b.tsx", 'import { createChore } from "./client/api";'),
    ]);
    expect(flows).toEqual([]);
  });

  it("leaves out tests, docs, and generated files, which seed or describe a table without changing the app", () => {
    const { flows } = deriveFlows([
      file("src/a.ts", "UPDATE occurrences SET x = 1"),
      file("test/a.test.ts", "INSERT INTO occurrences (id) VALUES (1)"),
      file("docs/schema.md", "DELETE FROM occurrences"),
      file("dist/bundle.min.js", "DELETE FROM occurrences"),
    ]);
    expect(flows).toEqual([]);
  });

  it("reads an exported one-line query that calls .from(), and drops only import lines", () => {
    const { flows } = deriveFlows([
      file(
        "src/a.ts",
        'import { db } from "./db";',
        "export const del = () => db.delete(users).where(eq(id, db.select().from(x)));",
      ),
      file(
        "src/b.ts",
        'export * from "./other";',
        "export { y } from 'members';",
        "export const add = () => db.insert(users).values({ id: 1 });",
      ),
    ]);
    expect(flows.map((f) => [f.entities, f.writers])).toEqual([
      [[{ kind: "table", name: "users" }], ["src/a.ts", "src/b.ts"]],
    ]);
  });

  it("names a schema-qualified table by its own name, quoted or bare", () => {
    const { flows } = deriveFlows([
      file("src/a.ts", 'db.run(\'INSERT INTO "public"."users" (id) VALUES (1)\');'),
      file("src/b.ts", 'db.run(\'UPDATE "public"."users" SET name = 1\');'),
      file("src/c.ts", "db.run('DELETE FROM [dbo].[users] WHERE id = 1');"),
    ]);
    expect(flows.map((f) => [f.entities, f.writers])).toEqual([
      [[{ kind: "table", name: "users" }], ["src/a.ts", "src/b.ts", "src/c.ts"]],
    ]);
  });

  it("reads a parenthesized Python import over several lines", () => {
    const { flows } = deriveFlows([
      file("app/store.py", "def set_a(): pass"),
      file("app/a.py", "from app.store import (", "    set_a,  # the setter", "    reset_b,", ")"),
      file("app/b.py", "from .store import (\n    reset_b\n)"),
    ]);
    expect(flows.map((f) => [f.entities, f.writers])).toEqual([
      [[{ kind: "module", name: "app/store.py" }], ["app/a.py", "app/b.py"]],
    ]);
  });

  it("follows a path alias such as @/ to a changed state module", () => {
    const { flows } = deriveFlows([
      file("src/stores/filter.ts", "export function setFilter(f) {}"),
      file("src/components/List.tsx", 'import { setFilter } from "@/stores/filter";'),
      file("src/components/Reset.tsx", "import { resetFilter } from '~/stores/filter';"),
      // An npm scope isn't an alias.
      file("src/components/Other.tsx", 'import { setFilter } from "@scope/stores/filter";'),
    ]);
    expect(flows.map((f) => [f.entities, f.writers])).toEqual([
      [
        [{ kind: "module", name: "src/stores/filter.ts" }],
        ["src/components/List.tsx", "src/components/Reset.tsx"],
      ],
    ]);
  });
});
