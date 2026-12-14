// The cluster step before verify: deterministic keys, the cluster call's
// answer, the representative, and the rank order of clusters.
import { fromVendorFinding, type Finding, type Severity } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import {
  CLUSTER_CALL_LIMIT,
  buildClusters,
  claimSimilarity,
  clusterChunks,
  keyLinks,
  modelLinks,
  rankRepresentatives,
} from "../../src/verify/cluster.js";

const TIP = "c".repeat(40);

interface Spec {
  title: string;
  failure: string;
  file?: string;
  lines?: [number, number];
  severity?: Severity;
  category?: string;
  origin?: "reviewer" | "pr_comment";
  alsoReportedBy?: string[];
}

function make(n: number, spec: Spec): Finding {
  const f = fromVendorFinding(
    {
      severity: spec.severity ?? "P3",
      title: spec.title,
      file: spec.file ?? "src/client/session.tsx",
      lines: spec.lines ?? [110, 125],
      failure_case: spec.failure,
      category: spec.category ?? "error-handling",
      introduced: true,
      verdict: "pending",
    },
    {
      id: `F-${String(n).padStart(4, "0")}`,
      fingerprint: `fp-${n}`,
      reportedBy: "claude-opus",
      runId: "01JB0000000000000000000001",
      round: 1,
      groupId: "G01",
      linesAt: TIP,
      origin: spec.origin ?? "reviewer",
    },
  );
  if (spec.alsoReportedBy) f.alsoReportedBy = spec.alsoReportedBy;
  return f;
}

// Four paraphrases of one bug: a failed first session load leaves the app on Loading.
const loading = [
  make(1, {
    title: "Failure on the first session load leaves the app on Loading with no retry",
    failure:
      "The first `loadSession` call fails on a network blip or a 5xx. The rejection handler does nothing, so `status` stays `loading` and every page shows Loading.",
    lines: [113, 127],
  }),
  make(2, {
    title: "Client stays on Loading forever when the first session check fails",
    failure:
      "When the first session check fails, the rejection handler leaves `status` at `loading`. `SessionGuard` shows Loading on every page and never retries.",
    lines: [110, 123],
  }),
  make(3, {
    title:
      "A failed first session load leaves every page on Loading forever with no error or retry",
    failure:
      "The server can't be reached on the first load. loadSession rejects, the rejection handler does nothing, status stays loading, and SessionGuard shows Loading with no retry.",
    lines: [113, 126],
  }),
];

// Two real bugs in one function: they must stay apart.
const undoUnique = make(10, {
  title: "Undo fails with a UNIQUE constraint error after an Admin edit opened a new Occurrence",
  failure:
    "An Admin edits the Chore after the action, which opens a new Open Occurrence. Undo reinserts the old Occurrence and the unique index rejects it, so the request returns 500.",
  file: "src/server/undo/service.ts",
  lines: [97, 106],
  category: "correctness",
});
const undoStale = make(11, {
  title: "Undo restores a stale Assignee and Due Date after a Chore edit",
  failure:
    "An Admin changes the Assignee after the action. Undo writes back the Assignee and Due Date it saved before the edit, which silently reverts the Admin's change.",
  file: "src/server/undo/service.ts",
  lines: [97, 106],
  category: "correctness",
});

const filler = (n: number, file: string): Finding =>
  make(n, {
    title: `Problem ${n} in ${file}`,
    failure: `Input ${n} gives wrong output.`,
    file,
    lines: [1, 2],
    category: "correctness",
  });

const corpus = [
  ...loading,
  undoUnique,
  undoStale,
  ...[20, 21, 22, 23].map((n) => filler(n, `src/f${n}.ts`)),
];

describe("claim similarity", () => {
  it("scores paraphrases of one bug well above two bugs in one function", () => {
    const similar = claimSimilarity(corpus);
    expect(similar(loading[0] as Finding, loading[1] as Finding)).toBeGreaterThan(0.5);
    expect(similar(undoUnique, undoStale)).toBeLessThan(0.35);
  });
});

describe("deterministic keys", () => {
  it("links paraphrases in one file at nearby lines and keeps distinct bugs apart", () => {
    const links = keyLinks([...loading, undoUnique, undoStale], corpus);
    const clusters = buildClusters([...loading, undoUnique, undoStale], links);
    const sets = clusters.map((c) => [c.representative, ...c.members].sort());
    expect(sets).toContainEqual(["F-0001", "F-0002", "F-0003"]);
    expect(sets).toContainEqual(["F-0010"]);
    expect(sets).toContainEqual(["F-0011"]);
  });

  it("never links findings in other files, far apart, in other categories, or imported", () => {
    const [a] = loading as [Finding];
    const text = { title: a.title, failure: a.failureCase };
    const otherFile = make(30, { ...text, file: "src/client/other.tsx" });
    const farAway = make(31, { ...text, lines: [140, 150] });
    const otherCategory = make(32, { ...text, category: "performance" });
    const imported = make(33, { ...text, origin: "pr_comment" });
    const all = [a, otherFile, farAway, otherCategory, imported];
    expect(keyLinks(all, [...corpus, ...all.slice(1)])).toEqual([]);
  });
});

describe("the cluster call's answer", () => {
  it("links findings across files, drops unknown ids, and places each id once", () => {
    const head = make(40, {
      title: "HEAD requests bypass the gate's access checks",
      failure: "matchRoute finds no HEAD entry, so the gate skips the 401 check.",
      file: "src/server/auth/gate.ts",
      category: "security",
    });
    const headAgain = make(41, {
      title: "Gate fails open for HEAD requests",
      failure: "The catalog lists no HEAD method, so GET handlers run without a session.",
      file: "src/shared/api/routes.ts",
      category: "security",
    });
    const links = modelLinks(
      {
        causes: [
          {
            title: "HEAD skips the gate",
            summary: "",
            findingIds: ["F-0040", "F-0041", "F-9999"],
            fixOrder: 1,
          },
          { title: "Again", summary: "", findingIds: ["F-0041", "F-0010"], fixOrder: 2 },
        ],
        rationale: "",
      },
      [head, headAgain, undoUnique],
    );
    // F-9999 is unknown, and F-0041 is already placed under the first cause.
    expect(links).toEqual([
      { a: "F-0040", b: "F-0041", source: "model", rootCause: "HEAD skips the gate" },
    ]);
    const clusters = buildClusters([head, headAgain, undoUnique], links);
    expect(clusters).toContainEqual(
      expect.objectContaining({
        representative: "F-0040",
        members: ["F-0041"],
        rootCause: "HEAD skips the gate",
        source: "model",
      }),
    );
    expect(clusters).toContainEqual(
      expect.objectContaining({ representative: "F-0010", members: [] }),
    );
  });

  it("keeps a member whose claim is of another category apart from the representative", () => {
    const slow = make(50, {
      title: "Session reload is slow",
      failure: "Two fetches per load.",
      category: "performance",
    });
    const sent = [loading[0] as Finding, slow];
    const links = modelLinks(
      {
        causes: [{ title: "Session", summary: "", findingIds: ["F-0001", "F-0050"], fixOrder: 1 }],
        rationale: "",
      },
      sent,
    );
    const clusters = buildClusters(sent, links);
    expect(clusters.every((c) => c.members.length === 0)).toBe(true);
  });
});

describe("the representative and the rank order", () => {
  it("makes the most severe member the representative, then the most reported", () => {
    const a = make(60, { title: "t", failure: "f", severity: "P3" });
    const b = make(61, { title: "t", failure: "f", severity: "P2" });
    const c = make(62, { title: "t", failure: "f", severity: "P2", alsoReportedBy: ["codex-x"] });
    const [cluster] = buildClusters(
      [a, b, c],
      [
        { a: "F-0060", b: "F-0061", source: "keys" },
        { a: "F-0061", b: "F-0062", source: "keys" },
      ],
    );
    expect(cluster?.representative).toBe("F-0062");
    expect(cluster?.members).toEqual(["F-0060", "F-0061"]);
  });

  it("orders representatives by severity, then by reports, then by id", () => {
    const p3 = make(70, { title: "a", failure: "a", severity: "P3" });
    const p3Reported = make(71, { title: "b", failure: "b", severity: "P3" });
    const nit = make(72, { title: "c", failure: "c", severity: "nit" });
    const p1 = make(73, { title: "d", failure: "d", severity: "P1" });
    const members = new Map([["F-0071", 2]]);
    expect(rankRepresentatives([nit, p3, p3Reported, p1], members).map((f) => f.id)).toEqual([
      "F-0073",
      "F-0071",
      "F-0070",
      "F-0072",
    ]);
  });
});

describe("the rank order and severity fields", () => {
  it("ranks a finding by the label its severity fields compute, not a stale label", () => {
    const stale = {
      ...make(80, { title: "a", failure: "a", severity: "P3" }),
      severityFields: {
        impact: "stored_data_lost_or_corrupted",
        reach: "ordinary_sequence",
        kind: "product_bug",
      } as const,
    };
    const p2 = make(81, { title: "b", failure: "b", severity: "P2" });
    expect(rankRepresentatives([p2, stale], new Map()).map((f) => f.id)).toEqual([
      "F-0080",
      "F-0081",
    ]);
  });
});

describe("the cluster call's chunks", () => {
  it("sends every finding once, keeps likely duplicates together, and stays under the limit", () => {
    const many = Array.from({ length: 2 * CLUSTER_CALL_LIMIT }, (_, i) =>
      filler(100 + i, `src/area${i % 7}/file${i}.ts`),
    );
    // Path order alone would put the first report in the first chunk and the
    // others in the last.
    const spread: Finding[] = loading.map((f, i) => ({
      ...f,
      file: i === 0 ? "src/aaa/session.tsx" : "src/zzz/session.tsx",
    }));
    const all = [...many, ...spread];
    const chunks = clusterChunks(all, all);
    expect(chunks.every((c) => c.length <= CLUSTER_CALL_LIMIT)).toBe(true);
    expect(
      chunks
        .flat()
        .map((f) => f.id)
        .sort(),
    ).toEqual(all.map((f) => f.id).sort());
    const withLoading = chunks.filter((c) => c.some((f) => spread.includes(f)));
    expect(withLoading).toHaveLength(1);
  });
});
