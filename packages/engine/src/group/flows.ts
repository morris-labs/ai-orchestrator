// Derives flow reviewers from shared state, with no model call and no build
// plan: one flow per entity, such as a database table, that two or more
// changed files write, with the changed files that read it.
import {
  WHOLE_PROJECT_EXCLUDES,
  type DerivedFlow,
  type DerivedFlows,
  type StateEntity,
} from "@aio/contracts";
import { matchesAny } from "../policy/glob.js";
import { fileKind, ImportIndex, importedModules } from "./classify.js";

/** A changed file and its content at the tip. */
export interface FlowSource {
  path: string;
  content: string;
}

type EntityKind = StateEntity["kind"];

type Operation = "inserts into" | "updates" | "deletes from";

interface Access {
  /** What the file does to the entity, such as `updates members`. */
  writes: Set<string>;
  reads: number;
  /** The file defines the entity, such as a table's `CREATE TABLE`. */
  defines: boolean;
}

/** The operation of an ORM or query builder method, by its name. */
function operationOf(method: string): Operation {
  const m = method.toLowerCase();
  if (/^(create|insert|bulk_?create|get_or_create|find_or_create)/.test(m)) return "inserts into";
  if (/^(delete|del$|destroy|remove|findbyidanddelete|findoneanddelete)/.test(m))
    return "deletes from";
  return "updates";
}

/**
 * A pattern that finds a write or a read of an entity. Its `name` group is
 * the entity, and its `op` group, when present, the method that sets the
 * operation. `files` limits it to one language's files.
 */
interface Detector {
  re: RegExp;
  kind: EntityKind;
  /** The operation when the pattern has no `op` group. */
  op?: Operation;
  files?: RegExp;
}

/**
 * A table name, bare or quoted, with its schema or database parts:
 * `users`, `public.users`, `"public"."users"`, `[dbo].[users]`.
 */
const NAME = String.raw`(?<name>(?:[\`"[]?[A-Za-z_]\w*[\`"\]]?\.)*[\`"[]?[A-Za-z_]\w*)`;
const QUOTED = String.raw`['"\`](?<name>[A-Za-z_]\w*)['"\`]`;
const JS = /\.[cm]?[jt]sx?$/;

const WRITES: readonly Detector[] = [
  // SQL in any language's strings.
  {
    re: new RegExp(String.raw`\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+${NAME}`, "gi"),
    kind: "table",
    op: "inserts into",
  },
  {
    re: new RegExp(String.raw`\bREPLACE\s+INTO\s+${NAME}`, "gi"),
    kind: "table",
    op: "inserts into",
  },
  {
    re: new RegExp(String.raw`\bUPDATE\s+(?:OR\s+\w+\s+)?${NAME}[\`"\]]?\s+SET\b`, "gi"),
    kind: "table",
    op: "updates",
  },
  {
    re: new RegExp(String.raw`\bDELETE\s+FROM\s+${NAME}`, "gi"),
    kind: "table",
    op: "deletes from",
  },
  // Query builders: Kysely, Knex, and Drizzle.
  {
    re: new RegExp(
      String.raw`\b(?<op>insertInto|replaceInto|updateTable|deleteFrom)\(\s*${QUOTED}`,
      "g",
    ),
    kind: "table",
  },
  {
    re: new RegExp(
      String.raw`\b(?:knex|db|trx)\(\s*${QUOTED}\s*\)[^;\n]*?\.(?<op>insert|update|upsert|del|delete)\(`,
      "g",
    ),
    kind: "table",
  },
  {
    re: new RegExp(
      String.raw`\.(?:table|into)\(\s*${QUOTED}\s*\)[^;\n]*?\.(?<op>insert|update|upsert|del|delete)\(`,
      "g",
    ),
    kind: "table",
  },
  {
    re: /\.insert\(\s*(?<name>[A-Za-z_]\w*)\s*\)\s*\.values\(/g,
    kind: "table",
    op: "inserts into",
  },
  { re: /\.update\(\s*(?<name>[A-Za-z_]\w*)\s*\)\s*\.set\(/g, kind: "table", op: "updates" },
  { re: /\.delete\(\s*(?<name>[A-Za-z_]\w*)\s*\)\s*\.where\(/g, kind: "table", op: "deletes from" },
  // Prisma, through its usual client names.
  {
    re: /\b(?:prisma|db|tx|client)\.(?<name>[a-z]\w*)\.(?<op>create|createMany|update|updateMany|upsert|delete|deleteMany)\(/g,
    kind: "model",
    files: JS,
  },
  // Mongoose models and MongoDB collections.
  {
    re: /\b(?<name>[A-Z]\w*)\.(?<op>insertMany|updateOne|updateMany|replaceOne|deleteOne|deleteMany|findOneAndUpdate|findByIdAndUpdate|findOneAndDelete|findByIdAndDelete)\(/g,
    kind: "model",
    files: JS,
  },
  {
    re: new RegExp(
      String.raw`\.collection\(\s*${QUOTED}\s*\)\s*\.(?<op>insertOne|insertMany|updateOne|updateMany|replaceOne|deleteOne|deleteMany|findOneAndUpdate|findOneAndDelete)\(`,
      "g",
    ),
    kind: "collection",
  },
  // Django and Active Record.
  {
    re: /\b(?<name>[A-Z]\w*)\.objects\b[^\n]*?\.(?<op>create|bulk_create|bulk_update|update|delete|get_or_create|update_or_create)\(/g,
    kind: "model",
    files: /\.py$/,
  },
  {
    re: /\b(?<name>[A-Z]\w*)\.(?:[^\n;]*?\.)?(?<op>create!?|insert_all!?|upsert_all|update_all|delete_all|destroy_all|find_or_create_by!?)(?![\w!])/g,
    kind: "model",
    files: /\.rb$/,
  },
];

const READS: readonly Detector[] = [
  { re: new RegExp(String.raw`\b(?:FROM|JOIN)\s+${NAME}`, "gi"), kind: "table" },
  { re: new RegExp(String.raw`\bselectFrom\(\s*${QUOTED}`, "g"), kind: "table" },
  { re: new RegExp(String.raw`\b(?:knex|db|trx)\(\s*${QUOTED}\s*\)`, "g"), kind: "table" },
  {
    re: /(?<!\b(?:Array|Buffer|Object|Uint8Array))\.from\(\s*(?<name>[A-Za-z_]\w*)\s*\)/g,
    kind: "table",
    files: JS,
  },
  {
    re: /\b(?:prisma|db|tx|client)\.(?<name>[a-z]\w*)\.(?:findMany|findUnique|findFirst|findUniqueOrThrow|findFirstOrThrow|count|aggregate|groupBy)\(/g,
    kind: "model",
    files: JS,
  },
  {
    re: /\b(?<name>[A-Z]\w*)\.(?:find|findOne|findById|countDocuments)\(/g,
    kind: "model",
    files: JS,
  },
  { re: new RegExp(String.raw`\.collection\(\s*${QUOTED}\s*\)`, "g"), kind: "collection" },
  { re: /\b(?<name>[A-Z]\w*)\.objects\b/g, kind: "model", files: /\.py$/ },
  { re: /\b(?<name>[A-Z]\w*)\.(?:where|find|find_by|all|count)\b/g, kind: "model", files: /\.rb$/ },
];

const DEFINES: readonly Detector[] = [
  {
    re: new RegExp(
      String.raw`\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`,
      "gi",
    ),
    kind: "table",
  },
  { re: /\b(?<name>[A-Za-z_]\w*)\s*=\s*(?:sqlite|pg|mysql)Table\(/g, kind: "table", files: JS },
  { re: /^\s*model\s+(?<name>[A-Z]\w*)\s*\{/gm, kind: "model", files: /\.prisma$/ },
  { re: /^\s*class\s+(?<name>[A-Z]\w*)\([^)]*\bModel\)/gm, kind: "model", files: /\.py$/ },
  { re: /\bmodel\(\s*['"](?<name>[A-Z]\w*)['"]/g, kind: "model", files: JS },
  {
    re: /^\s*class\s+(?<name>[A-Z]\w*)\s*<\s*(?:ApplicationRecord|ActiveRecord::Base)/gm,
    kind: "model",
    files: /\.rb$/,
  },
];

/** Words that follow "insert into" or "delete from" in prose, not table names. */
const PROSE_WORDS = new Set([
  "a",
  "all",
  "an",
  "any",
  "each",
  "every",
  "it",
  "its",
  "my",
  "our",
  "that",
  "the",
  "their",
  "them",
  "these",
  "this",
  "those",
  "your",
]);

/**
 * Import and re-export lines, whose `from` names a module, not a table: an
 * `import` line, an `export *` or `export { ... }` line that names a module,
 * the `} from "x"` line that ends a multi-line one, and a Python
 * `from x import y`. An `export const` line is code and stays.
 */
const IMPORT_LINE =
  /^\s*(?:import\b.*|export\s+(?:type\s+)?(?:\*|\{[^}]*\})[^\n]*?\bfrom\s*['"].*|\}\s*from\s*['"].*|from\s+\S+\s+import\b.*)$/gm;

/** The entity's name as it keys the map: a table's last part, in lower case. */
function entityName(kind: EntityKind, raw: string): string | undefined {
  const bare = raw.replace(/[`"[\]]/g, "");
  if (kind !== "table" && kind !== "collection") return bare;
  const name = (bare.split(".").pop() ?? bare).toLowerCase();
  return PROSE_WORDS.has(name) ? undefined : name;
}

/** Every entity a file writes or reads, by key `kind:name`. */
function accesses(source: FlowSource): Map<string, Access> {
  const out = new Map<string, Access>();
  const at = (kind: EntityKind, name: string): Access => {
    const key = `${kind}:${name}`;
    let access = out.get(key);
    if (!access) {
      access = { writes: new Set(), reads: 0, defines: false };
      out.set(key, access);
    }
    return access;
  };
  const content = source.content.replace(IMPORT_LINE, "");
  const applies = (d: Detector) => !d.files || d.files.test(source.path);
  for (const d of WRITES.filter(applies)) {
    for (const m of content.matchAll(d.re)) {
      const name = entityName(d.kind, m.groups?.name ?? "");
      const op = d.op ?? operationOf(m.groups?.op ?? "");
      if (name) at(d.kind, name).writes.add(`${op} ${name}`);
    }
  }
  for (const d of READS.filter(applies)) {
    for (const m of content.matchAll(d.re)) {
      const name = entityName(d.kind, m.groups?.name ?? "");
      if (name) at(d.kind, name).reads += 1;
    }
  }
  for (const d of DEFINES.filter(applies)) {
    for (const m of content.matchAll(d.re)) {
      const name = entityName(d.kind, m.groups?.name ?? "");
      if (name) at(d.kind, name).defines = true;
    }
  }
  return out;
}

/** A path whose name says it holds state: a store, a slice, a session, a repository. */
const STATE_MODULE =
  /(?:^|[/._-])(?:stores?|state|states|slices?|reducers?|contexts?|caches?|atoms?|signals?|sessions?|repos?|repository|repositories|models?|storage|db|database)(?:[/._-]|$)|(?:Store|State|Slice|Context|Cache)\.[^/]+$/i;

/** An imported name that changes state: `setFilter`, `reset_mode`, `dispatch`. */
const MUTATOR =
  /^(?:set|update|add|remove|delete|create|insert|save|put|clear|reset|dispatch|mutate|write|push|pop|append|toggle|increment|decrement|replace|upsert|apply|commit|record|mark|undo|redo|restore|revoke|archive|deactivate|activate|enqueue|dequeue|invalidate|patch|assign|move)(?:$|[A-Z_])/;

const JS_NAMED_IMPORT =
  /^\s*import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*(['"][^'"]+['"])/gm;
/** A Python `from x import a, b`, or the parenthesized form over several lines. */
const PY_FROM_IMPORT = /^\s*from\s+([.\w]+)\s+import\s+(?:\(([^)]*)\)|([\w ,]+))/gm;

/**
 * A path alias at the start of an import specifier: `@/`, `~/`, `#/`, `#`,
 * or `$name/`. An npm scope such as `@scope/pkg` has a name after the `@`,
 * so it isn't one.
 */
const PATH_ALIAS = /^(?:[@~#]\/|#(?=\w)|\$\w+\/)/;

/**
 * The state modules among `sources` that each file imports names from, with
 * the names, keyed by the module's path.
 */
function moduleImports(sources: readonly FlowSource[]): Map<string, Map<string, string[]>> {
  const modules = sources.map((s) => s.path).filter((p) => STATE_MODULE.test(p));
  const index = new ImportIndex(modules);
  const out = new Map<string, Map<string, string[]>>();
  for (const source of sources) {
    // Each statement as `importedModules` reads it, its names, and, for a
    // path alias such as `@/stores/filter`, the path after the alias.
    const statements: Array<[string, string[], string | undefined]> = [];
    for (const m of source.content.matchAll(JS_NAMED_IMPORT)) {
      const names = (m[1] as string)
        .split(",")
        .map((n) =>
          n
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0]!
            .trim(),
        )
        .filter(Boolean);
      const specifier = (m[2] as string).slice(1, -1);
      const alias = PATH_ALIAS.exec(specifier);
      statements.push([
        `import x from ${m[2]}`,
        names,
        alias ? specifier.slice(alias[0].length) : undefined,
      ]);
    }
    for (const m of source.content.matchAll(PY_FROM_IMPORT)) {
      const names = (m[2] ?? m[3] ?? "")
        .replace(/#[^\n]*/g, "")
        .split(",")
        .map((n) =>
          n
            .trim()
            .split(/\s+as\s+/)[0]!
            .trim(),
        )
        .filter(Boolean);
      statements.push([`from ${m[1]} import ${names.join(", ")}`, names, undefined]);
    }
    for (const [text, names, aliased] of statements) {
      const targets = aliased
        ? index.endingWith(aliased)
        : index.targetsOf(importedModules(source.path, text));
      for (const target of targets) {
        if (target === source.path) continue;
        let byFile = out.get(target);
        if (!byFile) out.set(target, (byFile = new Map()));
        byFile.set(source.path, [...(byFile.get(source.path) ?? []), ...names]);
      }
    }
  }
  return out;
}

export const NO_SHARED_STATE =
  "Found no shared state: no table, model, or state module that two or more changed source files write.";

/**
 * True when a changed file can write or read shared state for a flow: a
 * source file, not a test, a doc, a lockfile, or a generated file.
 */
export function isFlowSource(path: string): boolean {
  return fileKind(path) === "source" && !matchesAny(path, WHOLE_PROJECT_EXCLUDES);
}

/** The most flows a change gets, by default. */
export const MAX_DERIVED_FLOWS = 6;
/** The most files of one flow, by default; writers come before readers. */
export const MAX_FLOW_FILES = 16;

export interface DeriveFlowsOptions {
  /** The most flows to keep. Default `MAX_DERIVED_FLOWS`. */
  maxFlows?: number;
  /** The most files in one flow. Default `MAX_FLOW_FILES`. */
  maxFilesPerFlow?: number;
}

interface EntityUse {
  entity: StateEntity;
  files: Map<string, Access>;
  writers: string[];
  definers: string[];
  readers: string[];
}

interface Draft {
  uses: EntityUse[];
  writers: Set<string>;
}

/** Joins names as prose: `a`, `a and b`, `a, b, and c`. */
function listText(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function entityText(entity: StateEntity): string {
  return `the ${entity.name} ${entity.kind}`;
}

/** A short ID part for an entity: a module's file name, or the entity's name. */
function slug(entity: StateEntity): string {
  let name = entity.name;
  if (entity.kind === "module") {
    const parts = name.split("/");
    const file = (parts.pop() ?? name).replace(/\.[^.]+$/, "");
    name = (file === "index" || file === "__init__") && parts.length > 0 ? parts.pop()! : file;
  }
  return name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "entity";
}

export const DERIVED_FLOW_BRIEF =
  "Find behavior that breaks when two features meet. For each writer, work out what it assumes about the state it writes. Then look for an order of two operations from different writers that breaks another writer's assumption, such as one feature reverting or restoring a row that another feature changed after it; a writer that skips a rule that another writer keeps, or a constraint that the schema enforces, such as a unique key, a foreign key, or a check; and a reader that shows a state that a writer can leave half done.";

function writeCount(uses: readonly EntityUse[], path: string): number {
  return uses.reduce((n, u) => n + (u.files.get(path)?.writes.size ?? 0), 0);
}

function readCount(uses: readonly EntityUse[], path: string): number {
  return uses.reduce((n, u) => n + (u.files.get(path)?.reads ?? 0), 0);
}

/** Turns a draft into a flow, within the file cap. */
function finish(draft: Draft, id: string, maxFiles: number, notes: string[]): DerivedFlow {
  const { uses } = draft;
  const writers = [...draft.writers].sort(
    (a, b) => writeCount(uses, b) - writeCount(uses, a) || a.localeCompare(b),
  );
  const definers = [...new Set(uses.flatMap((u) => u.definers))]
    .filter((d) => !draft.writers.has(d))
    .sort();
  const readers = [...new Set(uses.flatMap((u) => u.readers))]
    .filter((r) => !draft.writers.has(r) && !definers.includes(r))
    .sort((a, b) => readCount(uses, b) - readCount(uses, a) || a.localeCompare(b));
  const all = writers.length + definers.length + readers.length;
  const keptWriters = writers.slice(0, maxFiles).sort();
  const keptDefiners = definers.slice(0, Math.max(0, maxFiles - keptWriters.length));
  const keptReaders = readers
    .slice(0, Math.max(0, maxFiles - keptWriters.length - keptDefiners.length))
    .sort();
  const kept = keptWriters.length + keptDefiners.length + keptReaders.length;
  if (kept < all) {
    notes.push(
      `Flow ${id}: left out ${all - kept} of its ${all} files past the cap of ${maxFiles}.`,
    );
  }
  const entities = uses.map((u) => u.entity);
  const names = entities.map((e) => e.name);
  const writerLines = keptWriters.map(
    (w) => `- ${w}: ${uses.flatMap((u) => [...(u.files.get(w)?.writes ?? [])]).join(", ")}`,
  );
  const brief = [
    `This flow follows shared state that several features change: ${listText(entities.map(entityText))}, which ${writers.length} changed files write. ${DERIVED_FLOW_BRIEF}`,
    "",
    "Writers:",
    ...writerLines,
    ...(keptDefiners.length > 0 ? ["", "Defined in:", ...keptDefiners.map((d) => `- ${d}`)] : []),
    ...(keptReaders.length > 0 ? ["", "Readers:", ...keptReaders.map((r) => `- ${r}`)] : []),
  ].join("\n");
  return {
    id,
    title: `Shared state: ${names.join(", ")}`,
    files: [...keptWriters, ...keptDefiners, ...keptReaders].sort(),
    brief,
    entities,
    writers: keptWriters,
    readers: keptReaders,
  };
}

/**
 * Derives the flows of a change from its changed source files, with no
 * model call. A flow follows an entity that two or more files write, with
 * the files that read it. Entities rank by how many files touch them. An
 * entity whose writers all sit in a higher-ranked flow joins that flow
 * instead of getting its own.
 */
export function deriveFlows(
  sources: readonly FlowSource[],
  options: DeriveFlowsOptions = {},
): DerivedFlows {
  const maxFlows = options.maxFlows ?? MAX_DERIVED_FLOWS;
  const maxFiles = options.maxFilesPerFlow ?? MAX_FLOW_FILES;
  const sorted = sources
    .filter((s) => isFlowSource(s.path))
    .sort((a, b) => a.path.localeCompare(b.path));
  const byEntity = new Map<string, EntityUse>();
  const add = (key: string, path: string, access: Access) => {
    let use = byEntity.get(key);
    if (!use) {
      const [kind, name] = key.split(/:(.*)/s) as [EntityKind, string];
      use = { entity: { kind, name }, files: new Map(), writers: [], definers: [], readers: [] };
      byEntity.set(key, use);
    }
    use.files.set(path, access);
    if (access.writes.size > 0) use.writers.push(path);
    else if (access.defines) use.definers.push(path);
    else use.readers.push(path);
  };
  for (const source of sorted) {
    for (const [key, access] of accesses(source)) add(key, source.path, access);
  }
  for (const [module, importers] of moduleImports(sorted)) {
    add(`module:${module}`, module, { writes: new Set(), reads: 0, defines: true });
    for (const [path, names] of [...importers].sort(([a], [b]) => a.localeCompare(b))) {
      const mutators = [...new Set(names.filter((n) => MUTATOR.test(n)))];
      add(`module:${module}`, path, {
        writes: new Set(mutators.length > 0 ? [`calls ${mutators.join(", ")}`] : []),
        reads: names.length,
        defines: false,
      });
    }
  }
  const shared = [...byEntity.values()]
    .filter((u) => u.writers.length >= 2)
    .sort(
      (a, b) =>
        b.files.size - a.files.size ||
        b.writers.length - a.writers.length ||
        a.entity.name.localeCompare(b.entity.name),
    );
  if (shared.length === 0) return { flows: [], notes: [NO_SHARED_STATE] };
  const drafts: Draft[] = [];
  for (const use of shared) {
    const home = drafts.find((d) => use.writers.every((w) => d.writers.has(w)));
    if (home) home.uses.push(use);
    else drafts.push({ uses: [use], writers: new Set(use.writers) });
  }
  const notes: string[] = [];
  const ids = new Set<string>();
  const flows = drafts.slice(0, maxFlows).map((draft) => {
    const stem = `state-${slug(draft.uses[0]!.entity)}`;
    let id = stem;
    for (let n = 2; ids.has(id); n++) id = `${stem}-${n}`;
    ids.add(id);
    return finish(draft, id, maxFiles, notes);
  });
  const dropped = drafts.slice(maxFlows);
  if (dropped.length > 0) {
    notes.push(
      `Left out ${dropped.length} ${dropped.length === 1 ? "flow" : "flows"} past the cap of ${maxFlows}: ${dropped.map((d) => d.uses.map((u) => u.entity.name).join(", ")).join("; ")}.`,
    );
  }
  return { flows, notes };
}
