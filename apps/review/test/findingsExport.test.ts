import { describe, expect, it } from "vitest";
import {
  exportFileName,
  findingsHtml,
  findingsJson,
  findingsMarkdown,
  renderExport,
  type FindingsExport,
} from "../src/screens/findingsExport.js";
import { coverageOf, demoFindings, lastRun } from "./helpers/data.js";

const run = { ...lastRun(), prUrl: "https://github.com/octo/app/pull/12", prNumber: 12 };

function sample(): FindingsExport {
  const findings = demoFindings();
  const [first, ...rest] = findings;
  return {
    run,
    exportedAt: "2026-01-02T03:04:05.000Z",
    findings: [
      {
        finding: {
          ...first!,
          introduced: false,
          title: "Breaks </script><img src=x onerror=alert(1)>",
          evidence: "a ``` fence",
          externalRef: { url: "javascript:alert(1)" } as never,
        },
        diff: "@@ -1 +1 @@\n-old\n+new",
        fixDiff: null,
      },
      ...rest.map((finding) => ({ finding, diff: null, fixDiff: null })),
    ],
  };
}

const ROOT_CAUSES = {
  createdAt: "2026-01-02T03:04:05.000Z",
  round: 2,
  causes: [
    { title: "Second <b>", summary: "Later.", findingIds: ["F-0007"], fixOrder: 2 },
    { title: "First", summary: "Fix this\nfirst.", findingIds: ["F-0001", "F-0007"], fixOrder: 1 },
  ],
  rationale: "Errors before retries.",
};

function withCauses(): FindingsExport {
  return { ...sample(), run: { ...run, rootCauses: ROOT_CAUSES } };
}

describe("root causes in the exports", () => {
  it("leaves them out when the run has no summary", () => {
    expect(findingsMarkdown(sample())).not.toContain("## Root causes");
    expect(findingsHtml(sample())).not.toContain('root-causes"');
    expect(JSON.parse(findingsJson(sample())).rootCauses).toBeNull();
  });

  it("adds them to the JSON next to the findings", () => {
    expect(JSON.parse(findingsJson(withCauses())).rootCauses).toEqual(ROOT_CAUSES);
  });

  it("lists them in fix order in the Markdown", () => {
    const md = findingsMarkdown(withCauses());
    expect(md).toContain(
      "## Root causes\n\n1. **First**: Fix this first.\n   Findings: F-0001, F-0007\n2. **Second <b>**: Later.\n   Findings: F-0007\n\nErrors before retries.",
    );
    expect(md.indexOf("## Root causes")).toBeLessThan(md.indexOf("## F-"));
  });

  it("links each finding ID in the HTML report and escapes the text", () => {
    document.documentElement.innerHTML = new DOMParser().parseFromString(
      findingsHtml(withCauses()),
      "text/html",
    ).documentElement.innerHTML;
    const card = document.querySelector("section.root-causes")!;
    const titles = [...card.querySelectorAll("li > strong")].map((s) => s.textContent);
    expect(titles).toEqual(["First", "Second <b>"]);
    expect(card.querySelector("b")).toBeNull();
    const links = [...card.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toEqual(["#F-0001", "#F-0007", "#F-0007"]);
  });
});

describe("findings export", () => {
  it("names files after the repository and run", () => {
    expect(exportFileName(run, "html")).toMatch(
      /^findings-[A-Za-z0-9._-]+-[A-Za-z0-9._-]{1,8}\.html$/,
    );
  });

  it("writes every finding with its diffs as JSON, most severe first", () => {
    const parsed = JSON.parse(findingsJson(sample())) as {
      findings: { severity: string; diff: string | null }[];
    };
    expect(parsed.findings).toHaveLength(demoFindings().length);
    const order = { P1: 0, P2: 1, P3: 2, nit: 3 } as Record<string, number>;
    const ranks = parsed.findings.map((f) => order[f.severity]!);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(parsed.findings.some((f) => f.diff?.includes("+new"))).toBe(true);
    expect(JSON.parse(findingsJson(sample())).findings[0].introducedLabel).toBe(
      "Already in the base",
    );
  });

  it("fences evidence with more backticks than it holds", () => {
    const md = findingsMarkdown(sample());
    expect(md).toContain("# Findings for");
    expect(md).toContain("Already in the base");
    expect(md).toContain("````\na ``` fence\n````");
    expect(md).toContain("```diff\n@@ -1 +1 @@");
  });

  it("builds one HTML file that can't be broken out of", () => {
    const html = findingsHtml(sample());
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    // The title appears only in escaped JSON, so it can't close the script.
    expect(html).not.toContain("</script><img");
    expect(html).toContain("\\u003c/script>");
    expect(html).toContain(`"sourceLink":null`);
    expect(html).not.toMatch(/<(link|script)[^>]+src=/);
    expect(html).toContain("Content-Security-Policy");
  });

  it("lists, filters, and opens findings in the exported page", async () => {
    const html = findingsHtml(sample());
    const doc = new DOMParser().parseFromString(html, "text/html");
    document.documentElement.innerHTML = doc.documentElement.innerHTML;
    const script = [...document.querySelectorAll("script:not([type])")][0]!.textContent!;
    new Function(script)();
    const total = demoFindings().length;
    expect(document.getElementById("count")!.textContent).toBe(`${total} of ${total} findings`);
    const severity = document.getElementById("f-severity") as HTMLSelectElement;
    severity.value = "P1";
    severity.dispatchEvent(new Event("change"));
    const p1 = demoFindings().filter((f) => f.severity === "P1").length;
    expect(document.getElementById("count")!.textContent).toBe(`${p1} of ${total} findings`);
    const row = document.querySelector<HTMLButtonElement>(".finding-row")!;
    row.click();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    const detail = document.querySelector("article.finding-detail")!;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain("Already in the base");
    expect(detail.querySelector("img")).toBeNull();
    expect(detail.querySelector(`a[href^="javascript"]`)).toBeNull();
    location.hash = "";
  });
});

describe("intent questions and disputed severity in the exports", () => {
  it("label an intent question with its question and a lowered P2 as disputed", () => {
    const [first, second] = demoFindings();
    const data: FindingsExport = {
      run,
      exportedAt: "2026-01-02T03:04:05.000Z",
      findings: [
        {
          finding: {
            ...first!,
            verdict: "pending",
            intentQuestion: "The brief counts from the last completion. Which is meant?",
          },
          diff: null,
          fixDiff: null,
        },
        {
          finding: {
            ...second!,
            verdict: "confirmed",
            severity: "P3",
            history: [
              {
                time: "2026-01-02T03:04:05.000Z",
                verdict: "confirmed",
                actor: { kind: "agent", role: "disprover" },
                severityChange: { from: "P2", to: "P3", fields: [] },
              },
            ],
          },
          diff: null,
          fixDiff: null,
        },
      ],
    };
    const md = findingsMarkdown(data);
    expect(md).toContain("intent question: The brief counts from the last completion.");
    expect(md).toContain("confirmed (code reading)");
    expect(md).toContain("severity disputed: P2 to P3");
  });
});

describe("triage declines in the exports", () => {
  it("label a finding a triage call declined with its basis, not as unread", () => {
    const [first] = demoFindings();
    const data: FindingsExport = {
      run,
      exportedAt: "2026-01-02T03:04:05.000Z",
      findings: [
        {
          finding: {
            ...first!,
            severity: "P3",
            verdict: "pending",
            verification: null,
            unverifiedReason: "triage_declined",
            triageDecline: { basis: "cannot_happen", evidence: "src/a.ts:9 clamps the count." },
          },
          diff: null,
          fixDiff: null,
        },
      ],
    };
    const md = findingsMarkdown(data);
    expect(md).toContain("pending (declined by triage: can't happen)");
    expect(md).not.toContain("below the verification floor");
    expect(findingsJson(data)).toContain('"triage_declined"');
  });
});

describe("the coverage statement in the exports", () => {
  const coverage = {
    ...coverageOf(run.id),
    outcome: "clean_withheld" as const,
    cleanWithheld: ["1 file group had no reviewer <b>that</b> finished."],
  };
  const withCoverage = (): FindingsExport => ({ ...sample(), coverage });

  it("leaves it out when the export has none", () => {
    expect(findingsMarkdown(sample())).not.toContain("## Coverage");
    expect(findingsHtml(sample())).not.toContain('aria-label="Coverage"');
    expect(JSON.parse(findingsJson(sample())).coverage).toBeNull();
  });

  it("adds it to the JSON, the Markdown, and the HTML report", () => {
    expect(JSON.parse(findingsJson(withCoverage())).coverage).toEqual(coverage);
    const md = findingsMarkdown(withCoverage());
    expect(md).toContain(
      `## Coverage\n\n- ${coverage.summary}\n- Not called clean:\n  - 1 file group`,
    );
    const html = findingsHtml(withCoverage());
    expect(html).toContain('aria-label="Coverage"');
    expect(html).toContain("1 file group had no reviewer &#60;b&#62;that&#60;/b&#62; finished.");
    expect(html).not.toContain("<b>that</b>");
  });

  it("leads the Markdown with the top findings, ranked, with clusters as one item", () => {
    const e = sample();
    const findings = e.findings.map((x) => x.finding);
    const [a, b] = findings.filter((f) => f.verdict !== "disproved" && f.verdict !== "waived");
    const member = { ...b!, duplicateOf: a!.id, severity: a!.severity };
    const md = findingsMarkdown({
      ...e,
      findings: e.findings.map((x) => (x.finding.id === b!.id ? { ...x, finding: member } : x)),
    });
    const top = md.slice(
      md.indexOf("## Top findings"),
      md.indexOf("\n## ", md.indexOf("## Top findings") + 1),
    );
    expect(top).toContain(`1. ${a!.id} [${a!.severity}]`);
    expect(top).toContain(`(also ${b!.id})`);
    expect(top).not.toMatch(new RegExp(`^\\d+\\. ${b!.id} `, "m"));
  });
});

describe("credentials in the exports", () => {
  it("are redacted in every format, also for a run saved before the engine redacted them", () => {
    // A synthetic token, built at run time so that no secret scanner flags it.
    const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
    const base = sample();
    const [first, ...rest] = base.findings;
    const e: FindingsExport = {
      ...base,
      findings: [
        { ...first!, finding: { ...first!.finding, evidence: `The log prints ${token}.` } },
        ...rest,
      ],
    };
    for (const format of ["json", "markdown", "html"] as const) {
      const text = renderExport(format, e);
      expect(text).not.toContain(token);
      expect(text).toContain("[redacted GitHub token]");
    }
  });
});
