import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Launcher } from "../src/screens/Launcher.js";
import { DEFAULT_FORM, buildRunRequest } from "../src/screens/launcherModel.js";
import { EMPTY_REFS } from "../src/lib/repos.js";
import { BOX, PROJECT, boxView, lastRun, project } from "./helpers/data.js";
import { FakeApiError } from "@aio/ui/testing";
import { renderWithStore } from "./helpers/render.js";
import { StoreProvider } from "../src/state/store.js";

const preview = {
  baseSha: "4e1c2a9b7d3f",
  tipSha: "a1b2c3d4e5f6",
  diffBaseSha: "4e1c2a9b7d3f",
  changedLines: 312,
  tokenEstimate: {
    tokens: 3_200_000,
    low: 1_900_000,
    high: 5_100_000,
    basis: "2 groups and 312 changed lines.",
    lines: [
      { label: "Review", tokens: 3_000_000, low: 1_800_000, high: 4_800_000, source: "test" },
      { label: "Verification", tokens: 200_000, low: 100_000, high: 300_000, source: "test" },
    ],
    windows: [
      { vendor: "claude", window: "5h", low: 0.15, high: 0.25, measured: true, source: "test" },
      { vendor: "codex", window: "5h", low: 0.004, high: 0.03, measured: false, source: "test" },
    ],
  },
  dirty: true,
  policyFile: "/home/user/src/example-app/.aio/policy.yaml",
  groups: [
    {
      id: "g1",
      files: ["src/mail/send.ts"],
      kind: "major",
      changedLines: 250,
      riskPath: true,
      hunks: [],
    },
    { id: "g2", files: ["README.md"], kind: "minor", changedLines: 62, riskPath: false, hunks: [] },
  ],
};

function handlers() {
  return {
    "projects.list": () => ({ projects: [project] }),
    // The engine isn't up: the launcher falls back to the primary repository.
    "projects.repos.list": () => {
      throw new FakeApiError("not_found", "The project's engine isn't running.", 404);
    },
    "boxes.get": () => boxView(),
    "runs.preview": () => preview,
    "runs.create": () => lastRun(),
  };
}

describe("Launcher", () => {
  it("hides the base for a whole project, selects read-only, and shows exclusions", async () => {
    const { server } = renderWithStore(<Launcher prefill={{ project: null, box: BOX }} />, {
      ...handlers(),
      "runs.preview": () => ({
        ...preview,
        excluded: { count: 1, files: [{ path: "vendor/a.js", source: "built-in" }] },
      }),
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Tip branch")).toHaveValue("claude/Emails_not_sending"),
    );
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).not.toHaveValue(""));
    expect(screen.getByLabelText("Base")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Whole project"));
    expect(screen.queryByLabelText("Base")).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "Diff start" })).toBeNull();
    expect(screen.getByLabelText(/^Read-only/)).toBeChecked();
    fireEvent.change(screen.getByLabelText(/^Exclude paths/), {
      target: { value: "fixtures/**\n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview groups" }));
    expect(await screen.findByText("Excluded files: 1")).toBeInTheDocument();
    expect(screen.getByText("vendor/a.js (built-in)")).toBeInTheDocument();
    expect(server.callsTo("runs.preview")[0]).toMatchObject({
      body: { scope: "whole", readOnly: true, excludePaths: ["fixtures/**"] },
    });
    // Fixes stay possible.
    fireEvent.click(screen.getByLabelText(/^Read-only/));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]).toMatchObject({
      body: { scope: "whole", readOnly: false },
    });
  });

  it("prefills from the deep link box and starts a run", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Tip branch")).toHaveValue("claude/Emails_not_sending"),
    );
    expect(screen.getByLabelText("Container")).toHaveValue(PROJECT);
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    // The repository value comes from the box, so it can settle before the
    // failed repository listing does. Wait for the fallback hint itself.
    expect(await screen.findByText(/showing the project's primary repository/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Preview groups" }));
    expect(await screen.findByText(/2 groups, 312 changed lines/)).toBeInTheDocument();
    expect(screen.getByText("/home/user/src/example-app/.aio/policy.yaml")).toBeInTheDocument();
    expect(screen.getByLabelText(/^Depth/)).toHaveValue("standard");
    expect(screen.getByLabelText("Token estimate")).toHaveTextContent(
      /about 3,200,000.*likely 1,900,000 to 5,100,000.*rough estimate.*2 groups/,
    );
    const windows = within(screen.getByLabelText("Usage window estimate")).getAllByRole("listitem");
    expect(windows.map((li) => li.textContent)).toEqual([
      "Usage: about 15 to 25% of your 5-hour Claude window.",
      "Usage: up to 3% of your 5-hour Codex window (rough, no measurements yet).",
    ]);
    expect(screen.getByText(/The working tree has uncommitted changes/)).toBeInTheDocument();
    expect(screen.getByText("major (risk path)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: /Exact base/ }));
    fireEvent.change(screen.getByLabelText(/^Depth/), { target: { value: "thorough" } });
    fireEvent.change(screen.getByLabelText("Profile"), { target: { value: "fast" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({
      projectId: PROJECT,
      boxId: BOX,
      base: "origin/main",
      tip: "claude/Emails_not_sending",
      mergeBase: false,
      exactBase: true,
      profile: "fast",
      depth: "thorough",
      pipeline: "pre-push",
    });
    await waitFor(() => expect(window.location.hash).toBe(`#/runs/${lastRun().id}`));
  });

  it("shows effective reviewer effort from the preview", async () => {
    const { server } = renderWithStore(<Launcher prefill={{ project: null, box: BOX }} />, {
      ...handlers(),
      "runs.preview": () => ({
        ...preview,
        reviewerEfforts: [
          { vendor: "claude", model: "claude-opus-5-5", effort: "max" },
          {
            vendor: "codex",
            model: "gpt-5.5",
            effort: "xhigh",
            note: "The codex call uses xhigh effort instead of max.",
          },
        ],
      }),
    });
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).not.toHaveValue(""));
    fireEvent.change(screen.getByLabelText(/^Reviewer effort/), { target: { value: "max" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview groups" }));

    const list = await screen.findByRole("list", { name: "Effective reviewer effort" });
    expect(within(list).getByText(/claude.*max/)).toBeInTheDocument();
    expect(within(list).getByText(/xhigh effort instead of max/)).toBeInTheDocument();
    expect(server.callsTo("runs.preview")[0]?.body).toMatchObject({ reviewerEffort: "max" });
  });

  it("sends the reviewer effort only when a person picks one", async () => {
    const form = { ...DEFAULT_FORM, projectId: PROJECT, repoPath: "/repo", tip: "main" };
    const request = (f: typeof form) => {
      const built = buildRunRequest(f);
      if (!built.ok) throw new Error(built.errors.join("; "));
      return built.request;
    };
    expect(request(form)).not.toHaveProperty("reviewerEffort");
    expect(request({ ...form, reviewerEffort: "high" })).toMatchObject({ reviewerEffort: "high" });
  });

  it("asks for a Copilot review only when a person ticks the option", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    const option = screen.getByRole("checkbox", { name: /Request a Copilot review/ });
    expect(option).not.toBeChecked();
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({ copilotReview: true });
    const form = { ...DEFAULT_FORM, projectId: PROJECT, repoPath: "/repo", tip: "main" };
    const built = buildRunRequest(form);
    expect(built.ok && built.request).toMatchObject({ copilotReview: false });
  });

  it("asks for root causes only when a person ticks the option", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    const option = screen.getByRole("checkbox", { name: /Group confirmed findings by root cause/ });
    expect(option).not.toBeChecked();
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({ rootCauses: true });
    const form = { ...DEFAULT_FORM, projectId: PROJECT, repoPath: "/repo", tip: "main" };
    const built = buildRunRequest(form);
    expect(built.ok && built.request).not.toHaveProperty("rootCauses");
  });

  it("sends the yield rules a person turns off, and none when all stay on", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    const all = screen.getByRole("checkbox", { name: /^All yield rules/ });
    const sweep = screen.getByRole("checkbox", { name: /Sweep only product bugs/ });
    const batch = screen.getByRole("checkbox", { name: /Batch P3 and nit/ });
    expect(all).toBeChecked();
    fireEvent.click(all);
    expect(sweep).not.toBeChecked();
    expect(batch).not.toBeChecked();
    fireEvent.click(all);
    expect(sweep).toBeChecked();
    fireEvent.click(sweep);
    expect(all).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({ yieldRules: { sweep: false } });
    const off = { lowYieldGroups: false, continuations: false, sweep: false, batchVerify: false };
    const base = { ...DEFAULT_FORM, projectId: PROJECT, repoPath: "/repo", tip: "main" };
    const allOff = buildRunRequest({ ...base, yieldRules: off });
    expect(allOff.ok && allOff.request.yieldRules).toEqual(off);
    const form = { ...DEFAULT_FORM, projectId: PROJECT, repoPath: "/repo", tip: "main" };
    const built = buildRunRequest(form);
    expect(built.ok && built.request).not.toHaveProperty("yieldRules");
  });

  it("shows the profile's roles and follows a profile switch", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Tip branch")).toHaveValue("claude/Emails_not_sending"),
    );
    const table = screen.getByRole("table", { name: "Roles" });
    expect(within(table).getByRole("checkbox", { name: "reviewer: Codex" })).toBeChecked();
    expect(within(table).getByRole("checkbox", { name: "reviewer: Claude" })).not.toBeChecked();
    expect(within(table).getByRole("radio", { name: "disprover: Codex" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Reset to profile defaults" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    fireEvent.change(screen.getByLabelText("Profile"), { target: { value: "fast" } });
    expect(within(table).getByRole("checkbox", { name: "reviewer: Claude" })).toBeChecked();
    expect(within(table).getByRole("checkbox", { name: "reviewer: Copilot" })).not.toBeChecked();
    expect(within(table).getByRole("radio", { name: "disprover: Claude" })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    const body = server.callsTo("runs.create")[0]!.body as Record<string, unknown>;
    expect(body.profile).toBe("fast");
    expect(body).not.toHaveProperty("roles");
  });

  it("keeps edited roles over a profile switch, resets them, and sends only changes", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Tip branch")).toHaveValue("claude/Emails_not_sending"),
    );
    const table = screen.getByRole("table", { name: "Roles" });
    fireEvent.click(within(table).getByRole("radio", { name: "confirmer: Copilot" }));
    fireEvent.click(within(table).getByRole("checkbox", { name: "reviewer: Copilot" }));
    expect(screen.getByText("Changed from the profile's defaults.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Profile"), { target: { value: "balanced" } });
    expect(within(table).getByRole("radio", { name: "confirmer: Copilot" })).toBeChecked();
    expect(within(table).getByRole("checkbox", { name: "reviewer: Copilot" })).not.toBeChecked();
    expect(within(table).getByRole("checkbox", { name: "reviewer: Claude" })).not.toBeChecked();

    const reset = screen.getByRole("button", { name: "Reset to profile defaults" });
    fireEvent.click(reset);
    expect(reset).toHaveAttribute("aria-disabled", "true");
    expect(within(table).getByRole("checkbox", { name: "reviewer: Claude" })).toBeChecked();
    expect(within(table).getByRole("radio", { name: "confirmer: Codex" })).toBeChecked();

    fireEvent.click(within(table).getByRole("radio", { name: "fixer: Codex" }));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({
      profile: "balanced",
      roles: { fixer: "codex" },
    });
  });

  it("refuses to start with no reviewer", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Tip branch")).toHaveValue("claude/Emails_not_sending"),
    );
    const table = screen.getByRole("table", { name: "Roles" });
    fireEvent.click(within(table).getByRole("checkbox", { name: "reviewer: Codex" }));
    fireEvent.click(within(table).getByRole("checkbox", { name: "reviewer: Copilot" }));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText("Choose at least one reviewer.")).toBeInTheDocument();
    expect(server.callsTo("runs.create")).toHaveLength(0);
  });

  it("starts one run when the form is submitted twice", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    const form = screen.getByRole("button", { name: "Start" }).closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(window.location.hash).toBe(`#/runs/${lastRun().id}`));
    expect(server.callsTo("runs.create")).toHaveLength(1);
  });

  // Finding 24: the form used to re-enable before the route change.
  it("keeps the form disabled after a start succeeds", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      handlers(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    const form = screen.getByRole("button", { name: "Start" }).closest("form")!;
    fireEvent.submit(form);
    await waitFor(() => expect(window.location.hash).toBe(`#/runs/${lastRun().id}`));
    // This test has no router, so the launcher stays mounted.
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    fireEvent.submit(form);
    await new Promise((r) => setTimeout(r, 10));
    expect(server.callsTo("runs.create")).toHaveLength(1);
  });

  it("enables the form again after a start fails", async () => {
    renderWithStore(<Launcher prefill={{ project: null, box: BOX }} />, {
      ...handlers(),
      "runs.create": () => {
        throw new FakeApiError("conflict", "A run is already active for this box.", 409);
      },
    });
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText(/already active/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start" })).toBeEnabled();
  });

  // Finding 25: a start during a preview used to vanish without a word.
  it("says why a start during a preview does nothing", async () => {
    let release: () => void = () => undefined;
    const { server } = renderWithStore(<Launcher prefill={{ project: null, box: BOX }} />, {
      ...handlers(),
      "runs.preview": () =>
        new Promise((resolve) => {
          release = () => resolve(preview);
        }),
    });
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview groups" }));
    fireEvent.submit(screen.getByRole("button", { name: "Start" }).closest("form")!);
    expect(await screen.findByText(/The preview is still resolving/)).toBeInTheDocument();
    release();
    expect(await screen.findByText(/2 groups, 312 changed lines/)).toBeInTheDocument();
    expect(server.callsTo("runs.create")).toHaveLength(0);
  });

  // Finding 26: disabling the fieldset used to leave focus on the page body.
  it("gives focus back to the field that had it after a preview", async () => {
    let release: () => void = () => undefined;
    renderWithStore(<Launcher prefill={{ project: null, box: BOX }} />, {
      ...handlers(),
      "runs.preview": () =>
        new Promise((resolve) => {
          release = () => resolve(preview);
        }),
    });
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue(
        "/home/user/src/example-app/.worktrees/Emails_not_sending",
      ),
    );
    const roundCap = screen.getByLabelText("Round cap");
    act(() => roundCap.focus());
    fireEvent.click(screen.getByRole("button", { name: "Preview groups" }));
    await waitFor(() => expect(roundCap).toBeDisabled());
    // A browser moves focus to the body when the focused field becomes
    // disabled; jsdom doesn't, so the test does.
    act(() => {
      const tmp = document.createElement("button");
      document.body.append(tmp);
      tmp.focus();
      tmp.remove();
    });
    release();
    expect(await screen.findByText(/2 groups, 312 changed lines/)).toBeInTheDocument();
    expect(roundCap).toHaveFocus();
  });

  it("uses the server's repositories and refs when it has them", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: PROJECT, box: null }} />,
      handlers(),
    );
    server.on("projects.repos.list", () => ({
      repos: [
        {
          path: "/home/user/src/example-app",
          name: "example-app",
          currentBranch: "feature/x",
          headSha: "abcdef1",
          dirty: false,
        },
      ],
    }));
    server.on("projects.repos.refs", () => ({
      localBranches: ["feature/x", "main"],
      remoteBranches: ["origin/main", "origin/feature/shared"],
      tags: ["v1.0.0"],
      recentCommits: [
        { sha: "abcdef1", subject: "Fix it", author: "dev", time: "2026-10-28T09:00:00.000Z" },
      ],
      pullRequests: [
        {
          number: 7,
          title: "Feature X",
          headRef: "feature/x",
          baseRef: "feature/shared",
          url: "https://github.com/o/r/pull/7",
        },
      ],
    }));
    await waitFor(() => expect(screen.getByLabelText("Tip branch")).toHaveValue("feature/x"));
    await screen.findByRole("option", { name: "v1.0.0" });
    fireEvent.change(screen.getByLabelText("Base"), { target: { value: "origin/feature/shared" } });
    fireEvent.click(screen.getByRole("radio", { name: /Post-push/ }));
    fireEvent.change(screen.getByLabelText(/^Pull request number/), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({
      base: "origin/feature/shared",
      pipeline: "post-push",
      prNumber: 7,
    });
  });

  it("lists form problems and server refusals", async () => {
    const h = {
      ...handlers(),
      "runs.create": () => {
        throw new FakeApiError("dirty_tree", "The working tree has uncommitted changes.", 409);
      },
    };
    renderWithStore(<Launcher prefill={{ project: null, box: null }} />, h);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText("Select a container.")).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("Container"), { target: { value: PROJECT } });
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).not.toHaveValue(""));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText(/uncommitted changes\./)).toBeInTheDocument();
  });

  it("follows a later project-only deep link while it stays open", async () => {
    const OTHER = "other-app-9f8e7d6c";
    const other = {
      ...project,
      project: {
        ...project.project,
        id: OTHER,
        name: "other-app",
        root: "/home/user/src/other-app",
        primaryRepo: "/home/user/src/other-app",
      },
    };
    const r = renderWithStore(<Launcher prefill={{ project: PROJECT, box: null }} />, {
      ...handlers(),
      "projects.list": () => ({ projects: [project, other] }),
    });
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue("/home/user/src/example-app"),
    );
    r.rerender(
      <StoreProvider store={r.store}>
        <Launcher prefill={{ project: OTHER, box: null }} />
      </StoreProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText("Container")).toHaveValue(OTHER));
    await waitFor(() =>
      expect(screen.getByLabelText(/^Repository/)).toHaveValue("/home/user/src/other-app"),
    );
  });
});

describe("Launcher accounts", () => {
  const view = (id: string, isDefault: boolean) => {
    const [vendor, name] = id.split("/") as ["claude" | "codex", string];
    return {
      account: {
        id,
        vendor,
        name,
        label: name,
        overflow: false,
        signIn: { state: "signed_in" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      dir: `/home/user/.ai-orchestrator/accounts/${id}`,
      dirExists: true,
      isDefault,
    };
  };

  const withAccounts = () => ({
    ...handlers(),
    "accounts.list": () => ({
      accounts: [
        view("claude/personal", true),
        view("claude/work", false),
        view("codex/personal", true),
      ],
    }),
  });

  it("offers each vendor's accounts with the default selected, and sends none by default", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      withAccounts(),
    );
    const claude = await screen.findByLabelText("Claude account");
    expect(claude).toHaveValue("");
    expect(
      within(claude)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["personal (default)", "work"]);
    expect(screen.getByLabelText("Codex account")).toHaveValue("");
    expect(screen.queryByLabelText("Copilot account")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).not.toHaveValue(""));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).not.toHaveProperty("accounts");
  });

  it("sends the account a person picks", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: null, box: BOX }} />,
      withAccounts(),
    );
    const claude = await screen.findByLabelText("Claude account");
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).not.toHaveValue(""));
    fireEvent.change(claude, { target: { value: "claude/work" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({
      accounts: { claude: "claude/work" },
    });
  });

  it("hides the pickers when the server lists no accounts", async () => {
    renderWithStore(<Launcher prefill={{ project: null, box: BOX }} />, {
      ...handlers(),
      "accounts.list": () => {
        throw new FakeApiError("not_found", "No such route.", 404);
      },
    });
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).not.toHaveValue(""));
    expect(screen.queryByLabelText("Claude account")).toBeNull();
    expect(screen.queryByText(/No such route/)).toBeNull();
  });

  it("refuses accounts for a server too old to honour them", () => {
    const form = {
      ...DEFAULT_FORM,
      projectId: PROJECT,
      repoPath: "/repo",
      accounts: { claude: "claude/work" },
    };
    expect(buildRunRequest(form, { concurrency: "yes", accounts: "no" })).toEqual({
      ok: false,
      errors: [
        "The selected machine's server is too old to choose accounts. Select each vendor's default account, or update that machine's server.",
      ],
    });
    const built = buildRunRequest(form);
    expect(built.ok && built.request.accounts).toEqual({ claude: "claude/work" });
  });
});

describe("Launcher folder browsing", () => {
  const ROOT = "/home/user/src/example-app";
  const NESTED = `${ROOT}/repos/WideTrial`;
  const OUTSIDE_WORKTREE = "/home/user/src/wide-trial-fix";
  const repo = (path: string, name: string, currentBranch: string, dirty = false) => ({
    path,
    name,
    currentBranch,
    headSha: "abcdef1",
    dirty,
  });
  const folderHandlers = () => ({
    ...handlers(),
    "projects.repos.list": (r: { query: Record<string, unknown> }) =>
      r.query.folder === undefined
        ? { repos: [repo(ROOT, "example-app", "feature/x")] }
        : {
            folder: NESTED,
            repos: [
              repo(NESTED, "repos/WideTrial", "main"),
              repo(OUTSIDE_WORKTREE, "../wide-trial-fix", "fix/crash", true),
            ],
          },
    "projects.repos.refs": () => ({ ...EMPTY_REFS, localBranches: ["main"] }),
  });

  afterEach(() => {
    delete (globalThis as { aio?: unknown }).aio;
  });

  it("lists a browsed folder's repositories and worktrees, and selects the folder's own", async () => {
    const pickDirectory = vi.fn(async () => NESTED);
    (globalThis as { aio?: unknown }).aio = {
      takeToken: () => null,
      serverUrl: null,
      pickDirectory,
    };
    const { server } = renderWithStore(
      <Launcher prefill={{ project: PROJECT, box: null }} />,
      folderHandlers(),
    );
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT));
    expect(screen.getByLabelText("Tip branch")).toHaveValue("feature/x");
    expect(screen.queryByLabelText("Folder")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Browse..." }));
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(NESTED));
    expect(pickDirectory).toHaveBeenCalledWith(ROOT);
    expect(server.callsTo("projects.repos.list").at(-1)!.query).toEqual({ folder: NESTED });
    expect(screen.getByRole("option", { name: "repos/WideTrial (main)" })).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "../wide-trial-fix (fix/crash, uncommitted changes)" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "example-app (feature/x)" })).toBeNull();
    expect(screen.getByText("Repositories in repos/WideTrial and their worktrees.")).toBeVisible();
    // The tip that followed the old selection follows the new one.
    expect(screen.getByLabelText("Tip branch")).toHaveValue("main");

    fireEvent.change(screen.getByLabelText(/^Repository/), {
      target: { value: OUTSIDE_WORKTREE },
    });
    expect(screen.getByLabelText("Tip branch")).toHaveValue("fix/crash");
    expect(screen.getByRole("link", { name: "Edit this repository's policy" })).toHaveAttribute(
      "href",
      `#/policy?project=${PROJECT}&repo=${encodeURIComponent(OUTSIDE_WORKTREE)}`,
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview groups" }));
    await waitFor(() => expect(server.callsTo("runs.preview")).toHaveLength(1));
    expect(server.callsTo("runs.preview")[0]!.body).toMatchObject({ repoPath: OUTSIDE_WORKTREE });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(server.callsTo("runs.create")).toHaveLength(1));
    expect(server.callsTo("runs.create")[0]!.body).toMatchObject({
      repoPath: OUTSIDE_WORKTREE,
      tip: "fix/crash",
    });
  });

  it("goes back to the default list", async () => {
    (globalThis as { aio?: unknown }).aio = {
      takeToken: () => null,
      serverUrl: null,
      pickDirectory: async () => NESTED,
    };
    renderWithStore(<Launcher prefill={{ project: PROJECT, box: null }} />, folderHandlers());
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT));
    fireEvent.click(screen.getByRole("button", { name: "Browse..." }));
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(NESTED));
    fireEvent.click(screen.getByRole("button", { name: "Show the default list" }));
    expect(await screen.findByRole("option", { name: "example-app (feature/x)" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show the default list" })).toBeNull();
  });

  it("keeps the list when the dialog is canceled", async () => {
    (globalThis as { aio?: unknown }).aio = {
      takeToken: () => null,
      serverUrl: null,
      pickDirectory: async () => null,
    };
    const { server } = renderWithStore(
      <Launcher prefill={{ project: PROJECT, box: null }} />,
      folderHandlers(),
    );
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT));
    fireEvent.click(screen.getByRole("button", { name: "Browse..." }));
    await act(async () => {});
    expect(server.callsTo("projects.repos.list").every((c) => c.query.folder === undefined)).toBe(
      true,
    );
    expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT);
  });

  it("takes a typed folder without the native dialog, and Enter lists it", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: PROJECT, box: null }} />,
      folderHandlers(),
    );
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT));
    expect(screen.queryByRole("button", { name: "Browse..." })).toBeNull();
    const field = screen.getByLabelText(/^Folder/);
    fireEvent.change(field, { target: { value: "repos/WideTrial" } });
    // jsdom never submits a form on Enter, so the cancelled key press is
    // what shows that a browser doesn't start the run.
    expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(NESTED));
    expect(server.callsTo("projects.repos.list").at(-1)!.query).toEqual({
      folder: "repos/WideTrial",
    });
    expect(server.callsTo("runs.create")).toHaveLength(0);
  });

  it("lists the same folder again when asked again, as after a clone into it", async () => {
    const { server } = renderWithStore(
      <Launcher prefill={{ project: PROJECT, box: null }} />,
      folderHandlers(),
    );
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT));
    const folderCalls = () =>
      server.callsTo("projects.repos.list").filter((c) => c.query.folder !== undefined);
    fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: "repos/WideTrial" } });
    fireEvent.click(screen.getByRole("button", { name: "List repositories" }));
    await waitFor(() => expect(folderCalls()).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.getByText("Repositories in repos/WideTrial and their worktrees."),
      ).toBeVisible(),
    );
    fireEvent.click(screen.getByRole("button", { name: "List repositories" }));
    await waitFor(() => expect(folderCalls()).toHaveLength(2));
    await waitFor(() =>
      expect(
        screen.getByText("Repositories in repos/WideTrial and their worktrees."),
      ).toBeVisible(),
    );
  });

  it("shows the engine's refusal of a folder outside the project root", async () => {
    renderWithStore(<Launcher prefill={{ project: PROJECT, box: null }} />, {
      ...folderHandlers(),
      "projects.repos.list": (r: { query: Record<string, unknown> }) => {
        if (r.query.folder === undefined) return { repos: [repo(ROOT, "example-app", "main")] };
        throw new FakeApiError("validation", "The folder /etc is outside the project root.", 400);
      },
    });
    await waitFor(() => expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT));
    fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: "/etc" } });
    fireEvent.click(screen.getByRole("button", { name: "List repositories" }));
    expect(await screen.findByText(/outside the project root/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Repository/)).toHaveValue(ROOT);
  });
});
