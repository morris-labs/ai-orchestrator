// The shared agent-call core, driven by a caller that isn't a review run.
import { describe, expect, it } from "vitest";
import type { LeaseRequest } from "@aio/contracts";
import { GrantingBroker, type EventDraft } from "../../src/core.js";
import { AdapterError } from "../../src/adapters/types.js";
import {
  CallHeld,
  RunCancelled,
  SHORT_ANSWER_NOTE_START,
  basicRouting,
  type FailedCallRecord,
} from "../../src/calls/index.js";
import { buildSampleRepo } from "../state/scenario.js";
import { uniqueRunId } from "../state/run-ids.js";
import {
  MemoryCache,
  answering,
  hanging,
  limited,
  makeCaller,
  spec,
  type Answer,
} from "./caller.js";

describe("AgentCalls for a caller that isn't a review run", () => {
  it("makes a leased call and reports its events under the caller's id", async () => {
    const repo = buildSampleRepo();
    const { id, calls, broker, emitted } = makeCaller({ codex: answering("codex") });

    const outcome = await calls.call<Answer>(spec(repo));

    expect(outcome.output).toEqual({ text: "from codex" });
    expect(outcome.vendor).toBe("codex");
    expect(broker.requests).toHaveLength(1);
    expect(broker.requests[0]?.leaseId).toBe(`${id}-L1`);
    expect(broker.settled.map((s) => s.leaseId)).toEqual([`${id}-L1`]);
    expect(emitted.map((e) => e.type)).toEqual([
      "agent.started",
      "agent.finished",
      "lease.settled",
    ]);
    const started = emitted[0] as Extract<EventDraft, { type: "agent.started" }>;
    expect(started).toMatchObject({ runId: id, agentId: `${id}-A1`, role: "fixer" });
    const finished = emitted[1] as Extract<EventDraft, { type: "agent.finished" }>;
    expect(finished).toMatchObject({ outcome: "ok", model: "codex-model" });
  });

  it("settles the lease when the granted vendor has no adapter", async () => {
    const repo = buildSampleRepo();
    const { id, calls, broker } = makeCaller({});

    await expect(calls.call<Answer>(spec(repo))).rejects.toThrow(/No adapter/);

    expect(broker.settled.map((s) => s.leaseId)).toEqual([`${id}-L1`]);
  });

  it("settles the lease once when saving the run before the call fails", async () => {
    const repo = buildSampleRepo();
    let saves = 0;
    const { id, calls, broker, emitted } = makeCaller(
      { codex: answering("codex") },
      undefined,
      undefined,
      {
        // The first save comes before the lease request, the second after the grant.
        persist: () => (++saves > 1 ? Promise.reject(new Error("disk full")) : Promise.resolve()),
      },
    );

    await expect(calls.call<Answer>(spec(repo))).rejects.toThrow(/disk full/);

    expect(broker.settled.map((s) => s.leaseId)).toEqual([`${id}-L1`]);
    expect(emitted.filter((e) => e.type === "lease.settled")).toHaveLength(1);
  });

  it("settles the lease with the call's usage when an event after the call fails", async () => {
    const repo = buildSampleRepo();
    let failed = false;
    const { id, calls, broker } = makeCaller({ codex: answering("codex") }, undefined, undefined, {
      emit: (draft) => {
        if (draft.type === "agent.finished" && !failed) {
          failed = true;
          return Promise.reject(new Error("event log closed"));
        }
        return Promise.resolve();
      },
    });

    await expect(calls.call<Answer>(spec(repo))).rejects.toThrow(/event log closed/);

    expect(broker.settled).toHaveLength(1);
    expect(broker.settled[0]).toMatchObject({
      leaseId: `${id}-L1`,
      actual: { tokens: { in: 10, out: 5 } },
    });
  });

  it("settles a failed call's lease with the tokens it spent before it failed", async () => {
    const repo = buildSampleRepo();
    let attempts = 0;
    const ok = answering("codex") as unknown as { fix: () => Promise<unknown> };
    const failing = {
      vendor: "codex",
      fix: () => {
        attempts += 1;
        if (attempts > 1) return ok.fix();
        const error = Object.assign(new Error("malformed answer"), {
          tokens: {
            input: 594_000,
            output: 1_800,
            fresh: 14,
            cacheWrite: 126_000,
            cacheRead: 467_986,
          },
        });
        return Promise.reject(error);
      },
      detectLimit: () => null,
    } as unknown as Parameters<typeof makeCaller>[0]["codex"];
    const { id, calls, broker, emitted } = makeCaller({ codex: failing });

    await calls.call<Answer>(spec(repo));

    expect(broker.settled[0]).toMatchObject({
      leaseId: `${id}-L1`,
      actual: {
        tokens: { in: 594_000, out: 1_800, fresh: 14, cacheWrite: 126_000, cacheRead: 467_986 },
      },
    });
    const failed = emitted.find((e) => e.type === "agent.finished");
    expect(failed).toMatchObject({ outcome: "error", tokens: { in: 594_000, out: 1_800 } });
  });

  it("settles a redirected lease when recording the move fails", async () => {
    const repo = buildSampleRepo();
    class Redirecting extends GrantingBroker {
      override async acquire(request: LeaseRequest) {
        const granted = await super.acquire(request);
        return { ...granted, vendor: "claude" as const, redirectedFrom: request.vendor };
      }
    }
    const routing = basicRouting({ fallbackOrder: ["codex", "claude"], timeoutMs: 60_000 });
    const { id, calls, broker } = makeCaller(
      { codex: answering("codex"), claude: answering("claude") },
      undefined,
      (clock) => new Redirecting(clock),
      { routing: { ...routing, moved: () => Promise.reject(new Error("routing file locked")) } },
    );

    await expect(calls.call<Answer>(spec(repo))).rejects.toThrow(/routing file locked/);

    expect(broker.settled.map((s) => s.leaseId)).toEqual([`${id}-L1`]);
  });

  it("names the build, seat, and step on a build call's lease and events", async () => {
    const repo = buildSampleRepo();
    const buildId = uniqueRunId();
    const { id, calls, broker, emitted } = makeCaller(
      { codex: answering("codex") },
      undefined,
      undefined,
      {
        owner: { runId: null, buildId },
      },
    );

    await calls.call<Answer>(spec(repo, { seat: "developer", step: "tasks" }));

    const owner = { runId: null, buildId, seat: "developer", step: "tasks" };
    expect(broker.requests[0]).toMatchObject({ leaseId: `${id}-L1`, ...owner });
    expect(emitted.map((e) => e.type)).toEqual([
      "agent.started",
      "agent.finished",
      "lease.settled",
    ]);
    for (const event of emitted) expect(event).toMatchObject(owner);
  });

  it("leaves the build fields out of a review run's lease and events", async () => {
    const repo = buildSampleRepo();
    const { id, calls, broker, emitted } = makeCaller({ codex: answering("codex") });

    await calls.call<Answer>(spec(repo));

    for (const record of [broker.requests[0], ...emitted]) {
      expect(record).toMatchObject({ runId: id });
      for (const key of ["buildId", "seat", "step"]) expect(record).not.toHaveProperty(key);
    }
  });

  it("passes a named session to the adapter, for a write call as for a continuation", async () => {
    const repo = buildSampleRepo();
    const adapter = answering("codex");
    const seen: (string | undefined)[] = [];
    const fix = adapter.fix.bind(adapter);
    adapter.fix = (request) => {
      seen.push((request as { sessionId?: string }).sessionId);
      return fix(request);
    };
    const { calls } = makeCaller({ codex: adapter });
    const base = spec(repo);

    await calls.call<Answer>({ ...base, request: { ...base.request, sessionId: "s-1" } });
    await calls.call<Answer>({ ...base, key: "task-2" });

    expect(seen).toEqual(["s-1", undefined]);
  });

  it("returns a finished call from the cache instead of calling again", async () => {
    const repo = buildSampleRepo();
    const codex = answering("codex");
    const first = makeCaller({ codex });
    await first.calls.call<Answer>(spec(repo));

    // A restarted caller with the same cache repeats nothing.
    const again = makeCaller({ codex }, first.cache);
    const outcome = await again.calls.call<Answer>(spec(repo));

    expect(outcome.output).toEqual({ text: "from codex" });
    expect(codex.calls).toBe(1);
    expect(again.broker.requests).toHaveLength(0);
  });

  it("retries a call that stopped at its output or time limit with a note that asks for a short answer", async () => {
    for (const kind of ["output_limit", "timeout"] as const) {
      const repo = buildSampleRepo();
      const prompts: string[] = [];
      const ok = answering("codex") as unknown as { fix: () => Promise<unknown> };
      const capped = {
        vendor: "codex",
        fix: (request: { prompt: string }) => {
          prompts.push(request.prompt);
          if (prompts.length > 1) return ok.fix();
          return Promise.reject(new AdapterError("codex", kind, `The codex call hit its ${kind}.`));
        },
        detectLimit: () => null,
      } as unknown as Parameters<typeof makeCaller>[0]["codex"];
      const failures: FailedCallRecord[] = [];
      const cache = Object.assign(new MemoryCache(), {
        failed: (record: FailedCallRecord) => {
          failures.push(record);
          return Promise.resolve();
        },
      });
      const { calls } = makeCaller({ codex: capped }, cache);

      await calls.call<Answer>(spec(repo));

      expect(prompts[0]).toBe("Write the code.");
      expect(prompts[1]).toContain("Write the code.");
      expect(prompts[1]).toContain(SHORT_ANSWER_NOTE_START);
      expect(failures).toEqual([
        expect.objectContaining({ cap: kind === "timeout" ? "time" : "output" }),
      ]);
    }
  });

  it("gives a call its role's turn cap, and records and retries a call that reached it", async () => {
    const repo = buildSampleRepo();
    const requests: { prompt: string; maxTurns?: number }[] = [];
    const ok = answering("claude") as unknown as { fix: () => Promise<unknown> };
    const claude = {
      vendor: "claude",
      fix: (request: { prompt: string; maxTurns?: number }) => {
        requests.push(request);
        if (requests.length > 1) return ok.fix();
        return Promise.reject(
          new AdapterError("claude", "turn_limit", "The Claude call stopped at its turn cap of 7."),
        );
      },
      detectLimit: () => null,
    } as unknown as Parameters<typeof makeCaller>[0]["claude"];
    const failures: FailedCallRecord[] = [];
    const cache = Object.assign(new MemoryCache(), {
      failed: (record: FailedCallRecord) => {
        failures.push(record);
        return Promise.resolve();
      },
    });
    const routing = basicRouting({
      fallbackOrder: ["claude"],
      timeoutMs: 60_000,
      maxTurns: (role) => (role === "fixer" ? 7 : undefined),
    });
    const { calls } = makeCaller({ claude }, cache, undefined, { routing });

    await calls.call<Answer>(spec(repo, { vendor: "claude" }));

    expect(requests.map((r) => r.maxTurns)).toEqual([7, 7]);
    expect(requests[1]?.prompt).toContain(SHORT_ANSWER_NOTE_START);
    expect(failures).toEqual([
      expect.objectContaining({
        outcome: "error",
        cap: "turns",
        error: expect.stringMatching(/turn cap of 7/),
      }),
    ]);
  });

  it("gives every attempt under one key what is left of its input token cap", async () => {
    const repo = buildSampleRepo();
    const budgets: (number | undefined)[] = [];
    const codex = {
      vendor: "codex",
      fix: (request: { maxInputTokens?: number }) => {
        budgets.push(request.maxInputTokens);
        const error = new AdapterError("codex", "timeout", "The codex call ran out of time.");
        error.tokens = { input: 400, output: 1 };
        return Promise.reject(error);
      },
      detectLimit: () => null,
    } as unknown as Parameters<typeof makeCaller>[0]["codex"];
    const failures: FailedCallRecord[] = [];
    const cache = Object.assign(new MemoryCache(), {
      failed: (record: FailedCallRecord) => {
        failures.push(record);
        return Promise.resolve();
      },
      failures: () => Promise.resolve(failures),
    });
    const { calls } = makeCaller({ codex }, cache);
    const call = spec(repo);
    call.request = { ...call.request, maxInputTokens: 1000 };

    await expect(calls.call<Answer>(call)).rejects.toThrow();
    const made = budgets.length;
    expect(budgets.slice(0, 2)).toEqual([1000, 600]);

    // A restarted engine's call goes on from the recorded failures.
    const left = 1000 - 400 * made;
    const again = makeCaller({ codex }, cache);
    const failed = again.calls.call<Answer>(call);
    if (left > 0) {
      await expect(failed).rejects.toThrow();
      expect(budgets[made]).toBe(left);
    }
    const last = makeCaller({ codex }, cache).calls.call<Answer>(call);
    const before = budgets.length;
    await expect(last).rejects.toMatchObject({ name: "AgentFailed", cap: "tokens" });
    expect(budgets).toHaveLength(before);
  });

  it.each([
    ["token_limit", "tokens"],
    ["timeout", "time"],
    ["output_limit", "output"],
  ] as const)(
    "doesn't repeat a call that stopped at its %s when its caller keeps what it left",
    async (kind, cap) => {
      const repo = buildSampleRepo();
      let made = 0;
      const codex = {
        vendor: "codex",
        fix: () => {
          made += 1;
          return Promise.reject(new AdapterError("codex", kind, "The codex call stopped."));
        },
        detectLimit: () => null,
      } as unknown as Parameters<typeof makeCaller>[0]["codex"];
      const { calls } = makeCaller({ codex });

      await expect(calls.call<Answer>(spec(repo, { keepCapped: true }))).rejects.toMatchObject({
        name: "AgentFailed",
        cap,
      });
      expect(made).toBe(1);
    },
  );

  it("adds the short-answer note to a call whose key failed at a limit before, such as after an escalation's retry", async () => {
    const repo = buildSampleRepo();
    const prompts: string[] = [];
    const ok = answering("codex") as unknown as { fix: () => Promise<unknown> };
    const codex = {
      vendor: "codex",
      fix: (request: { prompt: string }) => {
        prompts.push(request.prompt);
        return ok.fix();
      },
      detectLimit: () => null,
    } as unknown as Parameters<typeof makeCaller>[0]["codex"];
    const earlier: FailedCallRecord = {
      key: "task-1",
      agentId: "A1",
      vendor: "codex",
      model: "codex-model",
      outcome: "error",
      cap: "output",
      error: "stopped at the model's output limit",
      tokens: { in: 1, out: 128_000 },
      elapsedMs: 1,
    };
    const cache = Object.assign(new MemoryCache(), {
      failures: (key: string) => Promise.resolve(key === "task-1" ? [earlier] : []),
    });
    const { calls } = makeCaller({ codex }, cache);

    await calls.call<Answer>(spec(repo));
    await calls.call<Answer>(spec(repo, { key: "task-2" }));

    expect(prompts[0]).toContain(SHORT_ANSWER_NOTE_START);
    expect(prompts[1]).toBe("Write the code.");
  });

  it("moves a call to the next vendor when one reports a limit", async () => {
    const repo = buildSampleRepo();
    const { calls } = makeCaller({ codex: limited("codex"), claude: answering("claude") });

    const outcome = await calls.call<Answer>(spec(repo));

    expect(outcome.vendor).toBe("claude");
    expect(calls.limitOf("codex")).toMatchObject({ until: null, message: "usage limit" });
  });

  it("keeps a call that may not move and asks a person", async () => {
    const repo = buildSampleRepo();
    const { calls } = makeCaller({ codex: limited("codex"), claude: answering("claude") });

    await expect(calls.call<Answer>(spec(repo, { allowFallback: false }))).rejects.toThrow(
      /no reset time/,
    );
  });

  it("calls only the caller's single vendor, through a limit and a server redirect", async () => {
    const repo = buildSampleRepo();
    const codex = answering("codex");
    const { calls, broker } = makeCaller(
      { claude: limited("claude"), codex, copilot: answering("copilot") },
      undefined,
      undefined,
      { vendors: () => ["claude"] },
    );

    expect(calls.availableVendors).toEqual(["claude"]);
    expect(calls.usable("codex")).toBe(false);
    // The limit has no reset time, and no other vendor may take the call.
    await expect(calls.call<Answer>(spec(repo, { vendor: "claude" }))).rejects.toThrow(
      /no reset time/,
    );
    // The server may not move the call to another vendor either.
    expect(broker.requests[0]?.exclude).toEqual(["codex", "copilot"]);
    // A call that names another vendor never reaches it.
    const other = makeCaller({ claude: answering("claude"), codex }, undefined, undefined, {
      vendors: () => ["claude"],
    });
    await expect(other.calls.call<Answer>(spec(repo))).rejects.toThrow(/only claude/);
    expect(codex.calls).toBe(0);
    expect(other.broker.requests).toEqual([]);
  });

  it("stops a call under way when the caller cancels", async () => {
    const repo = buildSampleRepo();
    const { calls } = makeCaller({ codex: hanging("codex") });

    const pending = calls.call<Answer>(spec(repo));
    setTimeout(() => calls.requestCancel(), 10);

    await expect(pending).rejects.toBeInstanceOf(RunCancelled);
    expect(calls.cancelled).toBe(true);
  });

  it("holds calls while paused and lets them start after a resume", async () => {
    const repo = buildSampleRepo();
    const codex = answering("codex");
    const { calls, statuses } = makeCaller({ codex });

    calls.requestPause();
    const pending = calls.call<Answer>(spec(repo));
    await new Promise((r) => setTimeout(r, 20));
    expect(codex.calls).toBe(0);
    calls.requestResume();
    await pending;

    expect(codex.calls).toBe(1);
    expect(statuses).toEqual(["paused", "running"]);
  });

  it("stops a background call at a pause with CallHeld, before its vendor call, and keeps the caller held", async () => {
    const repo = buildSampleRepo();
    const codex = answering("codex");
    const { calls, statuses } = makeCaller({ codex });
    await calls.beginDrive();
    await calls.endDrive();

    calls.requestPause();
    await expect(calls.call<Answer>({ ...spec(repo), background: true })).rejects.toBeInstanceOf(
      CallHeld,
    );
    expect(codex.calls).toBe(0);
    expect(calls.held).toBe(true);
    expect(statuses).toEqual([]);

    const resumed = calls.untilResumed();
    calls.requestResume();
    await resumed;
    await calls.call<Answer>({ ...spec(repo), background: true });
    expect(codex.calls).toBe(1);
  });
});

describe("AgentCalls when a vendor can't run a call as the review user", () => {
  /** An adapter whose every `verify` and `continueReview` call refuses to run outside the review user. */
  function refusing(vendor: "codex" | "copilot") {
    const refuse = () => {
      adapter.calls += 1;
      return Promise.reject(
        new AdapterError(vendor, "isolation", `The ${vendor} sign-in expires too soon.`),
      );
    };
    const adapter = { vendor, calls: 0, verify: refuse, continueReview: refuse };
    return {
      ...adapter,
      detectLimit: () => null,
      get calls() {
        return adapter.calls;
      },
    };
  }
  function answeringClaude() {
    const inner = answering("claude") as unknown as { fix: () => Promise<unknown>; calls: number };
    return { vendor: "claude", verify: () => inner.fix(), detectLimit: () => null, inner };
  }
  const disprover = (repo: string, overrides: Parameters<typeof spec>[1] = {}) =>
    spec(repo, {
      role: "disprover",
      method: "verify",
      request: { prompt: "Check it.", repoPath: repo, toolPolicy: "read-only" },
      ...overrides,
    });

  it("moves the call to Claude and records the move with reason isolation", async () => {
    const repo = buildSampleRepo();
    const codex = refusing("codex");
    const moves: unknown[] = [];
    const routing = basicRouting({ fallbackOrder: ["codex", "claude"], timeoutMs: 60_000 });
    const { calls, broker } = makeCaller(
      { codex, claude: answeringClaude() } as never,
      undefined,
      undefined,
      {
        routing: {
          ...routing,
          // A person assigned the role to Codex: the move must still hold.
          assigned: (s, vendor) => (s.avoid?.includes("codex") ? vendor : "codex"),
          moved: (role, from, to, reason, announce) => {
            moves.push({ role, from, to, reason, announce });
            return Promise.resolve();
          },
        },
      },
    );

    const outcome = await calls.call<Answer>(disprover(repo));

    expect(outcome.vendor).toBe("claude");
    expect(outcome.output).toEqual({ text: "from claude" });
    expect(codex.calls).toBe(1);
    expect(moves).toEqual([
      { role: "disprover", from: "codex", to: "claude", reason: "isolation", announce: true },
    ]);
    expect(broker.requests.map((r) => r.vendor)).toEqual(["codex", "claude"]);
    expect(broker.settled).toHaveLength(2);
  });

  it("moves a Copilot call the same way", async () => {
    const repo = buildSampleRepo();
    const { calls } = makeCaller({
      copilot: refusing("copilot"),
      claude: answeringClaude(),
    } as never);

    const outcome = await calls.call<Answer>(disprover(repo, { vendor: "copilot" }));

    expect(outcome.vendor).toBe("claude");
  });

  it("fails the call with the reason when Claude can't take it", async () => {
    const repo = buildSampleRepo();
    const { calls } = makeCaller({ codex: refusing("codex") } as never, undefined, undefined, {
      vendors: () => ["codex"],
    });

    await expect(calls.call<Answer>(disprover(repo))).rejects.toThrow(
      /can't run as the review user.*sign-in expires too soon/s,
    );
  });

  it("fails a continuation instead of moving it: the session belongs to the vendor", async () => {
    const repo = buildSampleRepo();
    const claude = answeringClaude();
    const { calls } = makeCaller({ codex: refusing("codex"), claude } as never);

    await expect(
      calls.call<Answer>(
        spec(repo, {
          role: "reviewer",
          method: "continueReview",
          request: {
            prompt: "More.",
            repoPath: repo,
            toolPolicy: "read-only",
            sessionId: "thread-1",
          } as never,
        }),
      ),
    ).rejects.toThrow(/sign-in expires too soon/);
    expect(claude.inner.calls).toBe(0);
  });
});
