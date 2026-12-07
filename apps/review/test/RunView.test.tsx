import type { Decision, Finding, RunState } from "@aio/contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DecisionPanel, RunList, RunView, StageStepper } from "../src/screens/RunView.js";
import {
  RUN_ID,
  coverageOf,
  demoFindings,
  demoRounds,
  lastRun,
  loadDemoEvents,
} from "./helpers/data.js";
import { renderWithStore } from "./helpers/render.js";

const findings = demoFindings();
const byId = (id: string) => findings.find((f) => f.id === id)!;

function handlers(run: RunState = lastRun()) {
  return {
    "runs.get": () => run,
    "runs.rounds": () => ({ rounds: demoRounds() }),
    "findings.get": (c: { params: Record<string, string> }) => ({
      finding: byId(c.params.findingId!),
      diff: "@@ -1 +1 @@\n-a\n+b",
      fixDiff: null,
    }),
    "findings.list": () => ({ findings }),
    "runs.decide": (c: { body: unknown }) => ({
      ...run,
      status: "running",
      decision: null,
      body: c.body,
    }),
    "runs.pause": () => ({ ...run, status: "paused" }),
    "runs.assign": () => run,
    "runs.retry": () => ({ ...run, status: "running" }),
    "runs.profile": (c: { body: unknown }) => ({
      ...run,
      profile: (c.body as { profile: RunState["profile"] }).profile,
    }),
  };
}

describe("StageStepper", () => {
  it.each([
    ["find", "running", "find", "current"],
    ["merge", "waiting_decision", "merge", "blocked"],
    ["fix", "paused", "fix", "paused"],
    ["gate", "failed", "gate", "failed"],
  ] as const)("marks %s as %s", (stage, status, label, state) => {
    const run = lastRun();
    render(<StageStepper run={{ ...run, stage, status }} />);
    expect(screen.getByText(label).closest("li")).toHaveAttribute("data-state", state);
  });
});

describe("DecisionPanel", () => {
  const kinds: Array<[Decision["kind"], Decision["options"], string[]]> = [
    [
      "oscillation",
      ["resume", "resume_waive", "cancel"],
      ["Resume", "Resume and waive these findings", "Cancel the run"],
    ],
    ["round_cap", ["resume", "cancel"], ["Resume", "Cancel the run"]],
    ["ceiling", ["resume", "cancel"], ["Resume", "Cancel the run"]],
    ["budget", ["resume", "cancel"], ["Resume", "Cancel the run"]],
    [
      "gate_failed",
      ["resume_waive", "cancel"],
      ["Resume and waive these findings", "Cancel the run"],
    ],
    ["push_blocked", ["cancel"], ["Cancel the run"]],
  ];
  it.each(kinds)("%s shows its buttons", (kind, options, labels) => {
    render(
      <DecisionPanel
        decision={{ kind, options, findingIds: ["F-0007"], message: "Why it stopped." }}
        findings={[byId("F-0007")]}
        onDecide={() => undefined}
      />,
    );
    const region = screen.getByRole("region", { name: "Decision needed" });
    expect(
      within(region)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(labels);
    expect(within(region).getByText("Why it stopped.")).toBeInTheDocument();
  });

  it("shows a budget decision's spend against each limit and raises the budget on resume", () => {
    const onDecide = vi.fn();
    const decision: Decision = {
      kind: "budget",
      options: ["resume", "cancel"],
      findingIds: [],
      message: "The run reached its budget.",
      budget: {
        limits: { calls: 12, weightedTokens: 100_000 },
        spent: { weightedTokens: 96_500, calls: 12, minutes: 14 },
        projected: { candidates: 6, weightedTokens: 40_000, calls: 6 },
      },
    };
    render(<DecisionPanel decision={decision} findings={[]} onDecide={onDecide} />);
    const table = screen.getByRole("table", { name: "Budget" });
    const calls = within(table).getByRole("row", { name: /Calls/ });
    expect(calls).toHaveTextContent("12");
    expect(within(table).getByRole("row", { name: /Weighted tokens/ })).toHaveTextContent("96,500");
    expect(within(table).getByRole("row", { name: /Weighted tokens/ })).toHaveTextContent("40,000");
    expect(within(table).getByRole("row", { name: /Minutes/ })).toHaveTextContent("No limit");
    fireEvent.change(screen.getByLabelText("New calls limit"), { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Raise the budget and resume" }));
    expect(onDecide).toHaveBeenCalledWith("resume", "", { calls: 300 });
  });

  it("refuses a budget raise that isn't a positive number", () => {
    const onDecide = vi.fn();
    render(
      <DecisionPanel
        decision={{
          kind: "budget",
          options: ["resume", "cancel"],
          findingIds: [],
          message: "",
          budget: { limits: { calls: 12 }, spent: { weightedTokens: 1, calls: 12, minutes: 1 } },
        }}
        findings={[]}
        onDecide={onDecide}
      />,
    );
    fireEvent.change(screen.getByLabelText("New calls limit"), { target: { value: "-4" } });
    expect(screen.getByRole("button", { name: "Raise the budget and resume" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel the run" }));
    expect(onDecide).toHaveBeenCalledWith("cancel", "");
  });

  it("shows both versions for an oscillation and needs a reason to waive", () => {
    const onDecide = vi.fn();
    render(
      <DecisionPanel
        decision={{
          kind: "oscillation",
          options: ["resume", "resume_waive", "cancel"],
          findingIds: ["F-0007"],
          message: "",
        }}
        findings={[byId("F-0001"), byId("F-0007")] as Finding[]}
        onDecide={onDecide}
      />,
    );
    expect(screen.getByText("Before: closed by a fix")).toBeInTheDocument();
    expect(screen.getByText("Now: raised again")).toBeInTheDocument();
    const waive = screen.getByRole("button", { name: "Resume and waive these findings" });
    expect(waive).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Reason for waiving"), {
      target: { value: "Accepted for now" },
    });
    fireEvent.click(waive);
    expect(onDecide).toHaveBeenCalledWith("resume_waive", "Accepted for now");
  });
});

describe("RunView", () => {
  it("shows the run's depth, and thorough for a run with no depth", async () => {
    renderWithStore(<RunView runId={RUN_ID} />, handlers());
    expect(await screen.findByText(/depth thorough/)).toBeInTheDocument();
  });

  it("names the accounts a run asked for, and nothing for a run on the defaults", async () => {
    const base = lastRun();
    const run: RunState = {
      ...base,
      request: { ...base.request, accounts: { claude: "claude/work", codex: "codex/personal" } },
    };
    renderWithStore(<RunView runId={RUN_ID} />, handlers(run));
    expect(
      await screen.findByText(
        "Accounts: claude/work and codex/personal. Other vendors use their default accounts.",
      ),
    ).toBeInTheDocument();
  });

  it("badges the user the run's review roles ran as, and warns for the container user", async () => {
    const isolated: RunState = {
      ...lastRun(),
      isolation: { mode: "required", effective: "review-user", reason: "uid 64900" },
    };
    const { unmount } = renderWithStore(<RunView runId={RUN_ID} />, handlers(isolated));
    const badge = await screen.findByLabelText("Review isolation");
    expect(badge).toHaveTextContent("Review user (required)");
    expect(badge).toHaveAttribute("data-isolation", "review-user");
    unmount();

    const plain: RunState = {
      ...lastRun(),
      isolation: {
        mode: "auto",
        effective: "container-user",
        reason: "The image has no review launcher.",
      },
    };
    renderWithStore(<RunView runId={RUN_ID} />, handlers(plain));
    const warning = await screen.findByLabelText("Review isolation");
    expect(warning).toHaveTextContent("Container user (auto)");
    expect(warning).toHaveAttribute("data-isolation", "container-user");
    expect(warning).toHaveAttribute(
      "title",
      "Review roles ran as the container user, which can read the container's credentials: The image has no review launcher.",
    );
  });

  it("shows the coverage statement's isolation warning and Claude reroutes", async () => {
    const run: RunState = { ...lastRun(), status: "finished", stopReason: "clean", decision: null };
    const coverage = {
      ...coverageOf(run.id),
      isolation: {
        run: {
          mode: "auto" as const,
          effective: "container-user" as const,
          reason: "No launcher.",
        },
        reroutes: [{ role: "disprover" as const, from: ["codex"], round: 1 }],
      },
    };
    renderWithStore(<RunView runId={RUN_ID} />, {
      ...handlers(run),
      "runs.coverage": () => coverage,
    });
    const region = await screen.findByRole("region", { name: "Coverage" });
    expect(
      within(region).getByText(
        "Warning: review roles ran as the container user, which can read the container's credentials (setting auto): No launcher.",
      ),
    ).toBeInTheDocument();
    expect(
      within(region).getByText(
        "- The disprover role moved from codex to Claude in round 1, to run as the review user.",
      ),
    ).toBeInTheDocument();
  });

  it("badges a run from before the setting as the container user", async () => {
    renderWithStore(<RunView runId={RUN_ID} />, handlers());
    const badge = await screen.findByLabelText("Review isolation");
    expect(badge).toHaveTextContent("Container user");
    expect(badge).toHaveAttribute("data-isolation", "container-user");
  });

  it("leaves the accounts note out for a run on the default accounts", async () => {
    renderWithStore(<RunView runId={RUN_ID} />, handlers());
    await screen.findByText(/depth thorough/);
    expect(screen.queryByText(/^Accounts:/)).toBeNull();
  });

  it("qualifies a clean stop and shows what the run checked", async () => {
    const run: RunState = {
      ...lastRun(),
      status: "finished",
      stage: "done",
      stopReason: "clean",
      decision: null,
    };
    const base = coverageOf(run.id);
    const coverage = {
      ...base,
      outcome: "clean_withheld" as const,
      cleanWithheld: ["1 file group had no reviewer that finished."],
      candidates: {
        ...base.candidates,
        evidence: { executed: 1, staticScript: 1, reading: 2 },
        scriptChecks: { total: 3, reproduced: 1, clean: 1, failed: 0, notRun: 1 },
      },
    };
    renderWithStore(<RunView runId={RUN_ID} />, {
      ...handlers(run),
      "runs.coverage": () => coverage,
    });
    expect(
      await screen.findByText("Stopped: no confirmed findings left in what the run checked."),
    ).toBeInTheDocument();
    const region = await screen.findByRole("region", { name: "Coverage" });
    expect(within(region).getByText(coverage.summary)).toBeInTheDocument();
    expect(within(region).getByText("Not called clean")).toBeInTheDocument();
    expect(
      within(region).getByText("1 file group had no reviewer that finished."),
    ).toBeInTheDocument();
    expect(within(region).getByText(/^Runtime: /)).toBeInTheDocument();
    expect(
      within(region).getByText(
        "Evidence: 4 verdicts: 1 executed check (25%), 1 static script (25%), 2 code reading (50%). Script reruns: 1 reproduced the flaw, 1 ran clean, 0 failed, and 1 didn't run.",
      ),
    ).toBeInTheDocument();
    expect(within(region).getByRole("table", { name: "Reviewed" })).toHaveTextContent(
      "Full review",
    );
  });

  it("shows the run without coverage when the server has none", async () => {
    renderWithStore(<RunView runId={RUN_ID} />, handlers());
    await screen.findByText(/Needs your decision/);
    expect(screen.queryByRole("region", { name: "Coverage" })).not.toBeInTheDocument();
  });

  it("shows the policy file the run loaded", async () => {
    const policyFile = "/home/user/src/example-app/repos/app/.aio/policy.yaml";
    renderWithStore(<RunView runId={RUN_ID} />, handlers({ ...lastRun(), policyFile }));
    expect(await screen.findByText(policyFile)).toBeInTheDocument();
  });

  it("shows the flows the run derived from shared state, with their notes", async () => {
    const derivedFlows = {
      flows: [
        {
          id: "state-orders",
          title: "Shared state: orders, returns",
          files: ["src/edit.ts", "src/undo.ts", "src/week.ts"],
          brief: "B.",
          entities: [
            { kind: "table" as const, name: "orders" },
            { kind: "table" as const, name: "returns" },
          ],
          writers: ["src/edit.ts", "src/undo.ts"],
          readers: ["src/week.ts"],
        },
      ],
      notes: ["Left out 1 flow past the cap of 6: carts."],
    };
    renderWithStore(<RunView runId={RUN_ID} />, handlers({ ...lastRun(), derivedFlows }));
    const table = await screen.findByRole("table", { name: "Derived flows" });
    const row = within(table).getByText("state-orders").closest("tr")!;
    expect(row).toHaveTextContent("orders table, returns table");
    expect(row).toHaveTextContent("src/edit.ts, src/undo.ts");
    expect(within(row).getByText("3")).toBeInTheDocument();
    expect(screen.getByText("Left out 1 flow past the cap of 6: carts.")).toBeInTheDocument();
  });

  it("says why a run derived no flows", async () => {
    const note =
      "Found no shared state: no table, model, or state module that two or more changed source files write.";
    renderWithStore(
      <RunView runId={RUN_ID} />,
      handlers({ ...lastRun(), derivedFlows: { flows: [], notes: [note] } }),
    );
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Derived flows" })).not.toBeInTheDocument();
  });

  it("leaves out the derived flows section for a run that didn't derive flows", async () => {
    renderWithStore(<RunView runId={RUN_ID} />, handlers());
    await screen.findByText(/Needs your decision/);
    expect(screen.queryByRole("heading", { name: "Derived flows" })).not.toBeInTheDocument();
  });

  it("shows each group's tier and reason", async () => {
    const { server } = renderWithStore(<RunView runId={RUN_ID} />, {
      ...handlers(),
      "runs.groups": () => ({
        groups: [
          {
            id: "G01",
            files: ["a.ts"],
            kind: "minor",
            changedLines: 1,
            riskPath: false,
            hunks: [],
            tier: "medium",
            tierReason: "a.ts: changes code",
          },
        ],
      }),
    });
    expect(await screen.findByText("a.ts: changes code")).toBeInTheDocument();
    expect(screen.getByText("Model tiers")).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Model tiers" });
    expect(within(table).getByText("medium")).toBeInTheDocument();
    // One mount reads the groups once, after the run's round is known.
    expect(server.callsTo("runs.groups")).toHaveLength(1);
  });

  it("loads the run, shows the oscillation, and answers the decision", async () => {
    const { server } = renderWithStore(<RunView runId={RUN_ID} />, handlers());
    expect(await screen.findByText(/Needs your decision/)).toBeInTheDocument();
    expect(screen.getByLabelText("Round")).toHaveTextContent("2 of 25");
    await screen.findByText("Before: closed by a fix");
    expect(screen.getAllByText(/Retry loop never gives up/)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(server.callsTo("runs.decide")).toHaveLength(1));
    expect(server.callsTo("runs.decide")[0]!.body).toEqual({
      option: "resume",
      waiveFindingIds: [],
      reason: undefined,
    });
    await screen.findByText(/Running/);
  });

  it("sends a raised budget with the answer to a budget decision", async () => {
    const run: RunState = {
      ...lastRun(),
      decision: {
        kind: "budget",
        options: ["resume", "cancel"],
        findingIds: [],
        message: "The run reached its budget.",
        budget: { limits: { minutes: 60 }, spent: { weightedTokens: 10, calls: 4, minutes: 61 } },
      },
    };
    const { server } = renderWithStore(<RunView runId={RUN_ID} />, handlers(run));
    fireEvent.change(await screen.findByLabelText("New minutes limit"), {
      target: { value: "180" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Raise the budget and resume" }));
    await waitFor(() => expect(server.callsTo("runs.decide")).toHaveLength(1));
    expect(server.callsTo("runs.decide")[0]!.body).toEqual({
      option: "resume",
      waiveFindingIds: [],
      reason: undefined,
      budget: { minutes: 180 },
    });
  });

  it("leaves the fixed finding of an oscillation out of Resume and waive", async () => {
    const base = lastRun();
    const returned = base.decision!.findingIds[0]!;
    const fixed = findings.find((f) => f.id !== returned)!.id;
    // An oscillation names the fixed finding and the one that came back.
    const run = { ...base, decision: { ...base.decision!, findingIds: [fixed, returned] } };
    const { server } = renderWithStore(<RunView runId={RUN_ID} />, handlers(run));
    expect(await screen.findByText(/Needs your decision/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Reason for waiving"), {
      target: { value: "Accepted" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Resume and waive these findings" }));
    await waitFor(() => expect(server.callsTo("runs.decide")).toHaveLength(1));
    const body = server.callsTo("runs.decide")[0]!.body as {
      option: string;
      waiveFindingIds: string[];
    };
    expect(body.option).toBe("resume_waive");
    expect(body.waiveFindingIds).toEqual([]);
  });

  it("shows the round table, roles, and the run's agents from the stream", async () => {
    const { store } = renderWithStore(<RunView runId={RUN_ID} />, handlers());
    await screen.findByText("Round summaries");
    act(() => {
      for (const e of loadDemoEvents()) store.ingest(e);
    });
    const table = screen.getByRole("table", { name: "Roles" });
    expect(within(table).getByRole("checkbox", { name: "reviewer: Copilot" })).toBeChecked();
    expect(within(table).getByRole("radio", { name: "fixer: Claude" })).toBeChecked();
    expect(screen.getByText("5 / 2 / 1")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Agents in this run" })).toBeInTheDocument();
    expect(screen.getByText("$0.75 so far this round")).toBeInTheDocument();
  });

  it("assigns a role and switches the profile", async () => {
    const { server } = renderWithStore(<RunView runId={RUN_ID} />, handlers());
    const table = await screen.findByRole("table", { name: "Roles" });
    fireEvent.click(within(table).getByRole("radio", { name: "disprover: Claude" }));
    const row = within(table).getByRole("radio", { name: "disprover: Claude" }).closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(server.callsTo("runs.assign")[0]?.body).toEqual({
        role: "disprover",
        vendors: ["claude"],
      }),
    );
    fireEvent.change(screen.getByLabelText("Profile"), { target: { value: "fast" } });
    await waitFor(() =>
      expect(server.callsTo("runs.profile")[0]?.body).toEqual({ profile: "fast" }),
    );
  });

  it("follows run.changed events for this run", async () => {
    const run = { ...lastRun(), status: "running" as const, decision: null };
    const { store } = renderWithStore(<RunView runId={RUN_ID} />, handlers(run));
    await screen.findByRole("button", { name: "Pause" });
    const ev = loadDemoEvents().find((e) => e.type === "run.changed")!;
    act(() => store.ingest({ ...ev, run: { ...run, status: "paused" } } as typeof ev));
    expect(await screen.findByRole("button", { name: "Resume" })).toBeInTheDocument();
  });

  it("keeps a newer event's state when an older REST response arrives late", async () => {
    const run = { ...lastRun(), status: "running" as const, decision: null };
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const { store, server } = renderWithStore(<RunView runId={RUN_ID} />, {
      ...handlers(run),
      "runs.get": async () => {
        await gate;
        return run;
      },
    });
    await waitFor(() => expect(server.callsTo("runs.get")).toHaveLength(1));
    const later = new Date(Date.parse(run.updatedAt) + 60_000).toISOString();
    const ev = loadDemoEvents().find((e) => e.type === "run.changed")!;
    act(() =>
      store.ingest({
        ...ev,
        run: { ...run, status: "paused", updatedAt: later },
      } as typeof ev),
    );
    expect(await screen.findByRole("button", { name: "Resume" })).toBeInTheDocument();
    release();
    await new Promise((res) => setTimeout(res, 20));
    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  it("keeps a stage.changed stage when a reload returns the same updatedAt", async () => {
    const run = {
      ...lastRun(),
      status: "running" as const,
      decision: null,
      stage: "find" as const,
    };
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const { store, server } = renderWithStore(<RunView runId={RUN_ID} />, {
      ...handlers(run),
      "runs.get": async () => {
        calls += 1;
        if (calls > 1) await gate;
        return run;
      },
    });
    await screen.findByRole("button", { name: "Pause" });
    store.start();
    const hello = (streamId: string) =>
      act(() => {
        server
          .socketsFor("/api/v1/events")[0]!
          .serverSend({ type: "hello", streamId, lastSeq: 0, replaying: false });
      });
    await waitFor(() => expect(server.socketsFor("/api/v1/events")).toHaveLength(1));
    hello("first");
    hello("second");
    // The reset reloads the run; that request waits at the gate.
    await waitFor(() => expect(calls).toBe(2));
    const base = loadDemoEvents().find((e) => e.type === "stage.changed")!;
    act(() =>
      store.ingest({
        ...base,
        runId: RUN_ID,
        stage: "fix",
        previousStage: "find",
        time: run.updatedAt,
      } as typeof base),
    );
    expect(screen.getByText("fix").closest("li")).toHaveAttribute("data-state", "current");
    release();
    await new Promise((res) => setTimeout(res, 20));
    expect(screen.getByText("fix").closest("li")).toHaveAttribute("data-state", "current");
    store.stop();
  });
});

describe("Retry", () => {
  const failed = (): RunState => ({
    ...lastRun(),
    status: "failed",
    stage: "verify",
    stopReason: "error",
    error: "copilot kept hitting its limit",
  });

  it("sends the chosen verification floor, with the role table on offer", async () => {
    const { server } = renderWithStore(<RunView runId={RUN_ID} />, handlers(failed()));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("table", { name: "Roles" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Verification floor"), { target: { value: "P2" } });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(server.callsTo("runs.retry")[0]?.body).toEqual({ verifyFloor: "P2" }),
    );
  });

  it("isn't offered for a cancelled run", async () => {
    renderWithStore(
      <RunView runId={RUN_ID} />,
      handlers({ ...failed(), status: "cancelled", stopReason: "cancelled" }),
    );
    await screen.findByRole("table", { name: "Roles" });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

describe("RunList", () => {
  it("keeps a run created while the list loads", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const { store, server } = renderWithStore(<RunList />, {
      "runs.list": async () => {
        await gate;
        return { runs: [] };
      },
    });
    await waitFor(() => expect(server.callsTo("runs.list")).toHaveLength(1));
    const ev = loadDemoEvents().find((e) => e.type === "run.changed")!;
    act(() => store.ingest(ev));
    release();
    await new Promise((res) => setTimeout(res, 20));
    expect(screen.queryByText(/No runs yet/)).toBeNull();
    expect(screen.getByRole("link", { name: ev.run.id.slice(-6) })).toBeInTheDocument();
  });
});
