// The usage watcher: ceiling, jump, and build estimate alerts, each with an
// injected clock, and each at most once per window unless usage rises past
// the rule's next level.
import {
  EventSchema,
  type BuildSummary,
  type LeaseSettlement,
  type UsageSample,
  type Vendor,
} from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { BuildMirror } from "../../src/events/build-mirror.js";
import { UsageWatcher, type UsageAlert } from "../../src/usage/watcher.js";
import { MIN, T0, iso, setup } from "./helpers.js";

const BUILD = "01JB8Z5K3W6Q2V9X4T7R0M1N2Q";

function watch(options: { alerted?: (buildId: string) => boolean } = {}) {
  const t = setup();
  const builds = new BuildMirror(t.db);
  const alerts: UsageAlert[] = [];
  const make = () =>
    new UsageWatcher({
      store: t.store,
      settings: () => t.settings.value,
      build: (id) => builds.get(id),
      alerted: options.alerted ?? (() => false),
      alert: (a) => alerts.push(a),
    });
  let watcher = make();
  /** Takes a sample at `minutes` after T0 and feeds it to the usage service and the watcher. */
  const at = (minutes: number, utilization: number, fields: Partial<UsageSample> = {}) => {
    t.clock.now = T0 + minutes * MIN;
    watcher.ingest(t.sample("claude" as Vendor, { window: "5h", utilization, ...fields }));
  };
  let seq = 1000;
  const settle = (tokensIn: number, fields: Partial<LeaseSettlement> = {}) => {
    seq += 1;
    const event = EventSchema.parse({
      id: `s${seq}`,
      time: iso(t.clock.now),
      source: "engine:aio-agent-proj-example-app-1a2b3c4d",
      streamId: "S",
      seq,
      sourceSeq: seq,
      type: "lease.settled",
      leaseId: `L${seq}`,
      runId: null,
      buildId: BUILD,
      vendor: "claude",
      role: "fixer",
      tokens: { in: tokensIn, out: 0 },
      premiumRequests: 0,
      costEstimate: 0,
      ...fields,
    });
    t.usage.ingest(event);
    watcher.ingest(event);
  };
  const putBuild = (fields: Partial<BuildSummary> = {}) =>
    builds.upsert({
      id: BUILD,
      slug: "settings-page",
      projectId: "proj-1",
      container: "aio-agent-proj-example-app-1a2b3c4d",
      status: "running",
      step: "tasks",
      boxId: "box-1",
      createdAt: iso(T0),
      updatedAt: iso(T0),
      ...fields,
    });
  const restart = () => {
    watcher = make();
  };
  return { t, alerts, at, settle, putBuild, restart };
}

describe("ceiling alert", () => {
  it("alerts once when the 5-hour window passes 90% and the burn rate reaches 100% before the reset", () => {
    const w = watch();
    w.at(0, 0.8);
    w.at(10, 0.88);
    expect(w.alerts).toEqual([]);
    w.at(20, 0.91);
    w.at(30, 0.93);
    w.at(40, 0.95);

    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toMatchObject({ rule: "ceiling", vendor: "claude", window: "5h" });
    expect(w.alerts[0]?.title).toMatch(/91%/);
  });

  it("stays quiet past 90% when the window resets before the burn reaches 100%", () => {
    const w = watch();
    const soon = iso(T0 + 30 * MIN);
    w.at(0, 0.9, { resetAt: soon });
    w.at(10, 0.91, { resetAt: soon });
    w.at(20, 0.92, { resetAt: soon });

    expect(w.alerts).toEqual([]);
  });

  it("stays quiet when the burn rate eases and picks up again in the same window", () => {
    const w = watch();
    w.at(0, 0.8);
    w.at(10, 0.92);
    w.at(80, 0.92);
    w.at(150, 0.92);
    w.at(160, 0.94);

    expect(w.alerts.filter((a) => a.rule === "ceiling")).toHaveLength(1);
  });

  it("alerts a second time when the window reaches its limit", () => {
    const w = watch();
    w.at(0, 0.8);
    w.at(10, 0.92);
    w.at(20, 0.96);
    w.at(30, 1);
    w.at(40, 1);

    const ceilings = w.alerts.filter((a) => a.rule === "ceiling");
    expect(ceilings).toHaveLength(2);
    expect(ceilings[1]?.title).toMatch(/100%/);
    expect(ceilings[1]?.body).toMatch(/reached the limit/);
  });

  it("alerts again after the window resets and passes the threshold again", () => {
    const w = watch();
    w.at(0, 0.8);
    w.at(10, 0.95);
    const next = iso(T0 + 600 * MIN);
    w.at(310, 0.1, { resetAt: next });
    w.at(320, 0.5, { resetAt: next });
    w.at(330, 0.95, { resetAt: next });

    expect(w.alerts.filter((a) => a.rule === "ceiling")).toHaveLength(2);
  });
});

describe("burn alarm", () => {
  it("alerts once on more than 30% of the window in 15 minutes", () => {
    const w = watch();
    w.at(0, 0.1);
    w.at(5, 0.2);
    w.at(10, 0.3);
    expect(w.alerts).toEqual([]);
    w.at(14, 0.45);
    w.at(16, 0.5);

    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toMatchObject({ rule: "jump", vendor: "claude", window: "5h" });
  });

  it("doesn't alert on the same rise spread over a longer span", () => {
    const w = watch();
    w.at(0, 0.1);
    w.at(10, 0.2);
    w.at(20, 0.3);
    w.at(30, 0.4);
    w.at(40, 0.5);

    expect(w.alerts).toEqual([]);
  });

  it("alerts again during a steady burn only once usage rises by another jump", () => {
    const w = watch();
    w.at(0, 0.1);
    w.at(5, 0.2);
    w.at(10, 0.3);
    w.at(15, 0.45);
    w.at(20, 0.6);
    w.at(25, 0.72);
    expect(w.alerts.filter((a) => a.rule === "jump")).toHaveLength(1);
    w.at(30, 0.8);

    expect(w.alerts.filter((a) => a.rule === "jump")).toHaveLength(2);
  });
});

describe("7-day window", () => {
  it("uses the thresholds the owner set for the 7-day window, not the 5-hour ones", () => {
    const w = watch();
    w.t.settings.value = {
      ...w.t.settings.value,
      usageWatch: {
        "5h": { ceilingAt: 0.5, jump: 0.01, jumpMinutes: 10 },
        "7d": { ceilingAt: 0.9, jump: 0.4, jumpMinutes: 60 },
        buildEstimateFactor: 2,
      },
    };
    const weekly = { window: "7d" as const, resetAt: iso(T0 + 3 * 24 * 60 * MIN) };
    w.at(0, 0.6, weekly);
    w.at(30, 0.85, weekly);
    expect(w.alerts).toEqual([]);
    w.at(60, 0.92, weekly);

    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toMatchObject({ rule: "ceiling", window: "7d" });
  });

  it("alerts on a jump in the 7-day window by its own span", () => {
    const w = watch();
    const weekly = { window: "7d" as const, resetAt: iso(T0 + 3 * 24 * 60 * MIN) };
    w.at(0, 0.1, weekly);
    w.at(50, 0.16, weekly);
    expect(w.alerts).toEqual([]);
    w.at(55, 0.25, weekly);

    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toMatchObject({ rule: "jump", window: "7d" });
  });
});

describe("after a restart", () => {
  it("doesn't repeat an alert for a crossing it already reported", () => {
    const w = watch();
    w.at(0, 0.85);
    w.at(10, 0.92);
    expect(w.alerts).toHaveLength(1);
    w.restart();
    w.at(20, 0.95);

    expect(w.alerts).toHaveLength(1);
  });

  it("doesn't repeat an alert from earlier in the window after the burn rate eased", () => {
    const w = watch();
    w.at(0, 0.8);
    w.at(10, 0.92);
    w.at(80, 0.92);
    w.at(150, 0.92);
    w.restart();
    w.at(160, 0.94);

    expect(w.alerts).toHaveLength(1);
  });
});

describe("reset times and cleared samples", () => {
  it("treats reset times a few minutes apart as the same window", () => {
    const w = watch();
    w.at(0, 0.9);
    w.at(10, 1);
    w.at(20, 1, { resetAt: iso(T0 + 301 * MIN) });

    expect(w.alerts.filter((a) => a.rule === "ceiling")).toHaveLength(1);
  });

  it("alerts again after a window with unknown reset times has passed", () => {
    const w = watch();
    w.at(0, 0.9, { resetAt: null });
    w.at(10, 1, { resetAt: null });
    w.at(20, 1, { resetAt: null });
    expect(w.alerts.filter((a) => a.rule === "ceiling")).toHaveLength(1);

    w.at(400, 0.5, { resetAt: null });
    w.at(410, 1, { resetAt: null });

    expect(w.alerts.filter((a) => a.rule === "ceiling")).toHaveLength(2);
  });

  it("ignores a late sample from a window that already reset", () => {
    const w = watch();
    w.at(0, 0.5);
    const next = iso(T0 + 600 * MIN);
    w.at(310, 0.2, { resetAt: next });
    // A lagging engine replays a sample of the window that ended.
    w.at(311, 1);
    w.at(320, 0.25, { resetAt: next });

    expect(w.alerts).toEqual([]);
  });

  it("doesn't count the zero of a manual clear as the start of a jump", () => {
    const w = watch();
    w.at(0, 0.95);
    w.t.clock.now = T0 + 1 * MIN;
    expect(w.t.usage.clear("claude")).toBe(1);
    w.at(2, 0.95);

    expect(w.alerts.filter((a) => a.rule === "jump")).toEqual([]);
  });
});

describe("build estimate alert", () => {
  it("alerts once when a build passes three times its high usage estimate", () => {
    const w = watch();
    w.putBuild({ usageEstimate: { low: 500, high: 1000 } });
    w.settle(2500);
    expect(w.alerts).toEqual([]);
    w.settle(600);
    w.settle(600);

    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toMatchObject({
      rule: "build_estimate",
      buildId: BUILD,
      boxId: "box-1",
      vendor: null,
      window: null,
    });
  });

  it("compares only tokens in, which the estimate covers", () => {
    const w = watch();
    w.putBuild({ usageEstimate: { low: 500, high: 1000 } });
    w.settle(2900, { tokens: { in: 2900, out: 5000 } });

    expect(w.alerts).toEqual([]);
    w.settle(200, { tokens: { in: 200, out: 0 } });
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]?.body).toContain("3,100 tokens in");
  });

  it("never alerts for a build without an estimate", () => {
    const w = watch();
    w.putBuild();
    w.settle(1_000_000);

    expect(w.alerts).toEqual([]);
  });

  it("doesn't repeat the alert after a restart", () => {
    const fired = new Set<string>();
    const w = watch({ alerted: (id) => fired.has(id) });
    w.putBuild({ usageEstimate: { low: 500, high: 1000 } });
    w.settle(3500);
    fired.add(BUILD);
    w.restart();
    w.settle(100);

    expect(w.alerts).toHaveLength(1);
  });
});
