// A credential that a reviewer or a disprover copies into a finding stays out
// of the run folder's findings and the `finding.changed` events, which feed
// the exports, the CLI, and the Review app. The sample token is synthetic and
// built at run time.
import { FindingInputSchema, type Finding } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { makeRun } from "./harness.js";

const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;

function finding(runId: string): Finding {
  return FindingInputSchema.parse({
    id: "F-0001",
    fingerprint: "F-0001",
    severity: "P2",
    severityFields: { impact: "wrong_result", reach: "default_path", kind: "product_bug" },
    title: `Token ${token} ships in config`,
    file: "shop/cart.py",
    lines: [1, 2],
    failureCase: `Anyone who reads the image gets ${token}.`,
    category: "exposure",
    introduced: true,
    reportedBy: "codex-gpt",
    verdict: "pending",
    runId,
    round: 1,
    groupId: "G01",
    origin: "reviewer",
  });
}

describe("findings that quote a credential", () => {
  it("are saved and announced with the credential redacted", async () => {
    const { ctx, events, run } = await makeRun();
    const f = finding(ctx.state.id);
    ctx.findings.push(f);
    await ctx.setVerdict(
      f,
      "confirmed",
      { kind: "agent", vendor: "claude", role: "disprover" },
      `The script printed ${token} from shop/cart.py line 1.`,
    );

    const saved = (await ctx.store.loadFindings())[0];
    const text = JSON.stringify(saved);
    expect(text).not.toContain(token);
    expect(saved?.title).toBe("Token [redacted GitHub token] ships in config");
    expect(saved?.history.at(-1)?.evidence).toBe(
      "The script printed [redacted GitHub token] from shop/cart.py line 1.",
    );

    const announced = events.events.filter((e) => e.type === "finding.changed");
    expect(announced.length).toBeGreaterThan(0);
    expect(JSON.stringify(announced)).not.toContain(token);

    // The engine API, the build's pull request, and the server read findings here.
    expect(JSON.stringify(run.findings)).not.toContain(token);
  });
});
