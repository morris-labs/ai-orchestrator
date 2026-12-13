// The usage watcher: an account-wide check over builds and stand-alone
// review runs. It alerts when a window nears its limit at the current burn
// rate, on an abnormal jump, and when a build passes a multiple of its usage
// estimate. Alerts reach the owner through the apps and the desktop, never a
// box's session. It only alerts: nothing pauses because of it.
//
// Each rule alerts at most once for each account and window until the window
// resets, unless usage rises past the rule's next level: the limit itself for
// the ceiling rule, and another jump's worth for the jump rule.
import {
  WATCHED_WINDOWS,
  usageWatchOf,
  type AioEvent,
  type BuildSummary,
  type EventOf,
  type GlobalSettings,
  type TimedUsageSample,
  type UsageWatchWindow,
  type Vendor,
  type WatchedWindow,
} from "@aio/contracts";
import { FORECAST_SPAN_MS, accountLabel } from "./usage-service.js";
import type { UsageStore } from "./usage-store.js";

/** One alert, for the apps and the desktop. */
export interface UsageAlert {
  /** `ceiling`: near the limit at the burn rate; `jump`: an abnormal rise; `build_estimate`: past the estimate. */
  rule: "ceiling" | "jump" | "build_estimate";
  title: string;
  body: string;
  /** The vendor and window of a window alert; `null` for a build alert. */
  vendor: Vendor | null;
  account: string | null;
  window: WatchedWindow | null;
  /** The build of a build alert; `null` for a window alert. */
  buildId: string | null;
  /** The box of the build's Project manager, for a build alert. */
  boxId: string | null;
}

export interface UsageWatcherOptions {
  /** The store the usage service records into; it must ingest each event first. */
  store: UsageStore;
  settings: () => GlobalSettings;
  /** The mirrored build, for its usage estimate and box. */
  build: (buildId: string) => BuildSummary | undefined;
  /** Whether a build already got its estimate alert, such as before a restart. */
  alerted: (buildId: string) => boolean;
  alert: (alert: UsageAlert) => void;
}

/** Which rules hold at a sample. */
interface Crossing {
  ceiling: boolean;
  jump: boolean;
}

type WindowRule = keyof Crossing;

/** The last alert of one rule for one account and window. */
interface LastAlert {
  /** The reset time of the window the alert was in. */
  resetAt: string | null;
  /** The time of the sample that alerted. */
  time: string;
  /** The usage the alert reported. */
  level: number;
}

/** Two reset times this close apart name the same window; some vendors round them. */
export const SAME_RESET_MS = 5 * 60_000;

/**
 * True when two samples of one window fall in the same reset period: their
 * reset times are within `SAME_RESET_MS`, or both are unknown and the
 * samples are less than a window's length apart.
 */
function samePeriod(
  a: Pick<TimedUsageSample, "resetAt" | "time">,
  b: Pick<TimedUsageSample, "resetAt" | "time">,
  window: WatchedWindow,
): boolean {
  if (a.resetAt === null || b.resetAt === null) {
    return (
      a.resetAt === b.resetAt &&
      Math.abs(Date.parse(a.time) - Date.parse(b.time)) < WINDOW_MS[window]
    );
  }
  return Math.abs(Date.parse(a.resetAt) - Date.parse(b.resetAt)) < SAME_RESET_MS;
}

/**
 * True for a sample that measures usage: not the zero that a manual clear
 * records, which would make the next real sample look like a jump.
 */
function measured(sample: TimedUsageSample): boolean {
  return sample.sampleSource !== "manual_clear";
}

/** The length of each watched window, which bounds the samples of one reset period. */
const WINDOW_MS: Record<WatchedWindow, number> = {
  "5h": 5 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

const VENDOR_NAMES: Record<Vendor, string> = {
  claude: "Claude",
  codex: "Codex",
  copilot: "Copilot",
};

const WINDOW_NAMES: Record<WatchedWindow, string> = { "5h": "5-hour", "7d": "7-day" };

const percent = (share: number) => `${Math.round(share * 100)}%`;

function isWatched(window: string): window is WatchedWindow {
  return (WATCHED_WINDOWS as readonly string[]).includes(window);
}

/**
 * Which rules hold at `latest`, given the samples of the same reset period
 * up to it, oldest first. The ceiling rule holds when usage is at or past
 * `ceilingAt` and the burn rate over the last hour reaches the whole window
 * before it resets. The jump rule holds when usage rose by more than `jump`
 * since the lowest sample of the last `jumpMinutes`.
 */
export function crossingAt(
  latest: TimedUsageSample,
  history: readonly TimedUsageSample[],
  rules: UsageWatchWindow,
): Crossing {
  const at = Date.parse(latest.time);
  const window = latest.window as WatchedWindow;
  const period = history.filter(
    (s) => measured(s) && samePeriod(s, latest, window) && Date.parse(s.time) <= at,
  );
  const u = latest.utilization;

  let ceiling = false;
  if (u >= rules.ceilingAt) {
    if (u >= 1) ceiling = true;
    else {
      const span = period.filter((s) => Date.parse(s.time) >= at - FORECAST_SPAN_MS);
      const first = span[0];
      const dt = first ? at - Date.parse(first.time) : 0;
      const rate = first && dt > 0 ? (u - first.utilization) / dt : 0;
      if (rate > 0) {
        const left = latest.resetAt === null ? Infinity : Date.parse(latest.resetAt) - at;
        ceiling = u + rate * left >= 1;
      }
    }
  }

  const recent = period.filter((s) => Date.parse(s.time) >= at - rules.jumpMinutes * 60_000);
  const lowest = Math.min(u, ...recent.map((s) => s.utilization));
  const jump = u - lowest > rules.jump;
  return { ceiling, jump };
}

export class UsageWatcher {
  /** The last alert of each rule, per `vendor|account|window|rule`. */
  private readonly last = new Map<string, LastAlert>();
  /** The `vendor|account|window` keys whose earlier alerts are known since the server started. */
  private readonly seeded = new Set<string>();
  /** The latest reset time seen for each `vendor|account|window`, in milliseconds. */
  private readonly newestReset = new Map<string, number>();
  /** Builds that got their estimate alert since the server started. */
  private readonly overEstimate = new Set<string>();

  constructor(private readonly opts: UsageWatcherOptions) {}

  /** Handles `usage.sample` and `lease.settled`; ignores every other event. */
  ingest(event: AioEvent): void {
    if (event.type === "usage.sample") this.onSample(event);
    else if (event.type === "lease.settled" && event.buildId !== undefined)
      this.onBuildUsage(event.buildId);
  }

  private onSample(event: EventOf<"usage.sample">): void {
    const window = event.window;
    if (!isWatched(window)) return;
    const settings = this.opts.settings();
    const rules = usageWatchOf(settings)[window];
    const vendor = event.vendor;
    const account = accountLabel(vendor, event.account, settings);
    const at = Date.parse(event.time);
    const lookback = Math.max(FORECAST_SPAN_MS, rules.jumpMinutes * 60_000);
    const latest: TimedUsageSample = {
      vendor,
      account,
      window,
      utilization: event.utilization,
      spendUsd: event.spendUsd,
      ceiling: event.ceiling,
      resetAt: event.resetAt,
      sampleSource: event.sampleSource,
      time: event.time,
    };
    const key = `${vendor}|${account}|${window}`;
    if (this.stale(key, latest)) return;
    if (!this.seeded.has(key)) {
      this.seeded.add(key);
      this.seed(key, latest, rules, lookback);
    }
    const history = this.opts.store.recent(vendor, window, account, at - lookback);
    const due = this.due(key, latest, crossingAt(latest, history, rules), rules);

    const who = `${VENDOR_NAMES[vendor]} (${account})`;
    const span = WINDOW_NAMES[window];
    const resets =
      event.resetAt === null ? "" : ` The window resets at ${event.resetAt.slice(0, 16)}Z.`;
    const base = { vendor, account, window, buildId: null, boxId: null };
    if (due.ceiling) {
      this.opts.alert({
        ...base,
        rule: "ceiling",
        title: `${VENDOR_NAMES[vendor]} ${span} usage is at ${percent(event.utilization)}`,
        body:
          event.utilization >= 1
            ? `${who} reached the limit of its ${span} window.${resets}`
            : `${who} is past ${percent(rules.ceilingAt)} of its ${span} window, and at the current rate it reaches the limit before the window resets.${resets}`,
      });
    }
    if (due.jump) {
      this.opts.alert({
        ...base,
        rule: "jump",
        title: `${VENDOR_NAMES[vendor]} ${span} usage jumped`,
        body: `${who} used more than ${percent(rules.jump)} of its ${span} window in ${rules.jumpMinutes} minutes and is at ${percent(event.utilization)}.${resets}`,
      });
    }
  }

  /**
   * After a restart, replays the earlier samples of the window's reset
   * period without alerting, so an alert already sent isn't sent again.
   */
  private seed(
    key: string,
    latest: TimedUsageSample,
    rules: UsageWatchWindow,
    lookback: number,
  ): void {
    const window = latest.window as WatchedWindow;
    const at = Date.parse(latest.time);
    const earlier = this.opts.store
      .recent(latest.vendor, window, latest.account, at - WINDOW_MS[window] - lookback)
      .filter((s) => samePeriod(s, latest, window) && Date.parse(s.time) < at);
    let first = 0;
    for (const [i, sample] of earlier.entries()) {
      const time = Date.parse(sample.time);
      while (Date.parse(earlier[first]?.time ?? sample.time) < time - lookback) first += 1;
      this.due(key, sample, crossingAt(sample, earlier.slice(first, i + 1), rules), rules);
    }
  }

  /**
   * True for a sample of a reset period older than one already seen, such as
   * a lagging engine's replay: it alerts for nothing and changes no record.
   */
  private stale(key: string, sample: TimedUsageSample): boolean {
    if (sample.resetAt === null) return false;
    const reset = Date.parse(sample.resetAt);
    const newest = this.newestReset.get(key);
    if (newest !== undefined && reset < newest - SAME_RESET_MS) return true;
    if (newest === undefined || reset > newest) this.newestReset.set(key, reset);
    return false;
  }

  /** Which rules alert at `sample`, and records them as the last alerts. */
  private due(
    key: string,
    sample: TimedUsageSample,
    crossing: Crossing,
    rules: UsageWatchWindow,
  ): Crossing {
    const u = sample.utilization;
    const next: Record<WindowRule, (level: number) => boolean> = {
      ceiling: (level) => level < 1 && u >= 1,
      jump: (level) => u > level + rules.jump,
    };
    const due: Crossing = { ceiling: false, jump: false };
    for (const rule of ["ceiling", "jump"] as const) {
      if (!crossing[rule]) continue;
      const last = this.last.get(`${key}|${rule}`);
      const window = sample.window as WatchedWindow;
      if (last && samePeriod(last, sample, window) && !next[rule](last.level)) continue;
      this.last.set(`${key}|${rule}`, { resetAt: sample.resetAt, time: sample.time, level: u });
      due[rule] = true;
    }
    return due;
  }

  private onBuildUsage(buildId: string): void {
    if (this.overEstimate.has(buildId)) return;
    const build = this.opts.build(buildId);
    const estimate = build?.usageEstimate;
    if (!build || !estimate) return;
    const factor = usageWatchOf(this.opts.settings()).buildEstimateFactor;
    // The estimate covers the seats' tokens in, so the comparison leaves out
    // tokens out and the Project manager's session, which the total doesn't
    // count. The engine records a resumed session's own turns only, so the
    // total counts each session once.
    const used = this.opts.store.buildUsage(buildId).total.tokensIn;
    if (used <= estimate.high * factor) return;
    this.overEstimate.add(buildId);
    if (this.opts.alerted(buildId)) return;
    this.opts.alert({
      rule: "build_estimate",
      title: `Build ${build.slug} passed ${factor} times its usage estimate`,
      body: `The build ${build.slug} used ${used.toLocaleString("en-US")} tokens in against an estimate of ${estimate.low.toLocaleString("en-US")} to ${estimate.high.toLocaleString("en-US")}.`,
      vendor: null,
      account: null,
      window: null,
      buildId,
      boxId: build.boxId,
    });
  }
}
