// Reads the run files that the coverage statement needs. Every file is
// optional: a run that stopped early, or one saved by an older engine,
// lacks some, and the statement says what it can from the rest.
import { readdir } from "node:fs/promises";
import {
  runDepth,
  yieldRules,
  type AioEvent,
  type CoverageReroute,
  type FileGroup,
  type Finding,
  type PolicyFile,
  type RunState,
} from "@aio/contracts";
import { REQUIREMENTS_FILE, type RequirementsRecord } from "../prompts/requirements.js";
import type { RunStore } from "../run/store.js";
import type { EngineState } from "../run/engine-state.js";
import { lowYieldKinds } from "../state/yield.js";
import type { FindOutput } from "../state/steps.js";
import type {
  CoverageCall,
  CoverageMerge,
  CoverageRecords,
  CoverageRoundRecords,
  CoverageVerifyRecord,
} from "./statement.js";

/** The file in which a round records the changed files that exclude globs left out. */
export const EXCLUDED_FILE = "excluded";

/** The file in which a round records what the disprovers' checkouts held. */
export const SCRIPT_ENVIRONMENT_FILE = "script-environment";

async function readOptional<T>(store: RunStore, relative: string): Promise<T | undefined> {
  try {
    return await store.readJson<T>(relative);
  } catch {
    // A file cut short by a crash says nothing; the statement goes without it.
    return undefined;
  }
}

/** A round's disprover answers, or none when the file is missing or isn't a list. */
async function readRecords(store: RunStore, relative: string): Promise<CoverageVerifyRecord[]> {
  const saved = await readOptional<unknown>(store, relative);
  return Array.isArray(saved) ? (saved as CoverageVerifyRecord[]) : [];
}

async function loadCalls(store: RunStore, round: number): Promise<CoverageCall[]> {
  let names: string[];
  try {
    names = (await readdir(store.path(`rounds/${round}/calls`))).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const calls = await Promise.all(
    names.sort().map(async (name) => {
      const saved = await readOptional<{ model?: unknown; tier?: { tier?: unknown } }>(
        store,
        `rounds/${round}/calls/${name}`,
      );
      return {
        key: name.slice(0, -".json".length),
        tier: typeof saved?.tier?.tier === "string" ? saved.tier.tier : undefined,
        model: typeof saved?.model === "string" ? saved.model : undefined,
      };
    }),
  );
  return calls;
}

/**
 * The roles that moved to Claude to run as the review user, from the run's
 * `role.reassigned` events. A run without the events file has none.
 */
async function loadReroutes(store: RunStore): Promise<CoverageReroute[]> {
  let events: AioEvent[];
  try {
    events = await store.loadEvents();
  } catch {
    return [];
  }
  return events.flatMap((e) =>
    e.type === "role.reassigned" && e.reason === "isolation"
      ? [{ role: e.role, from: [...e.from], round: e.effectiveRound }]
      : [],
  );
}

/** The records of a run for `buildCoverageStatement`. */
export async function loadCoverageRecords(input: {
  store: RunStore;
  state: RunState;
  findings: readonly Finding[];
  policy: PolicyFile;
  engine?: Pick<EngineState, "reviewRange">;
}): Promise<CoverageRecords> {
  const { store, state } = input;
  const rounds: CoverageRoundRecords[] = [];
  for (let n = 1; n <= state.round; n++) {
    const saved = await readOptional<Array<{ path: string; source: string }>>(
      store,
      store.roundFile(n, EXCLUDED_FILE),
    );
    // Runs saved before the excluded file keep the latest round's range.
    const range = input.engine?.reviewRange;
    const excluded = saved ?? (range && range.round === n ? range.excluded : undefined);
    rounds.push({
      round: n,
      groups: await readOptional<FileGroup[]>(store, store.roundFile(n, "groups")),
      find: await readOptional<FindOutput>(store, store.roundFile(n, "find")),
      merge: await readOptional<CoverageMerge>(store, store.roundFile(n, "merge")),
      sweep: await readOptional<CoverageMerge>(store, store.roundFile(n, "sweep")),
      excluded,
      verify: [
        ...(await readRecords(store, store.roundFile(n, "verify"))),
        ...(await readRecords(store, store.roundFile(n, "sweep-verify"))),
      ],
      calls: await loadCalls(store, n),
      scriptEnvironment: await readOptional<{
        kind: string;
        setupFailed?: string;
        baseSetupFailed?: string;
      }>(store, store.roundFile(n, SCRIPT_ENVIRONMENT_FILE)),
    });
  }
  // A find file saved before `ReviewTaskResult.question` doesn't say which
  // reviewers answered focused questions; the yield rule and the policy do.
  const questions =
    runDepth(state.request) === "thorough" && yieldRules(state.request).lowYieldGroups;
  const requirements = await readOptional<RequirementsRecord>(store, REQUIREMENTS_FILE);
  const reroutes = await loadReroutes(store);
  return {
    state,
    findings: input.findings,
    rounds,
    ...(requirements ? { requirements } : {}),
    ...(reroutes.length > 0 ? { reroutes } : {}),
    ...(questions ? { questionKinds: (g: FileGroup) => lowYieldKinds(g, input.policy) } : {}),
  };
}
