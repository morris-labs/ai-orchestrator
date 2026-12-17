// The run launcher's form and its conversion into a `RunRequest`.
import {
  MAX_CONCURRENCY,
  RunRequestSchema,
  defaultContainerPath,
  type Box,
  type Effort,
  type ModelTierChoice,
  type Pipeline,
  type Profile,
  type Role,
  type RunAccounts,
  type RunDepth,
  type RunRequest,
  type Severity,
  type Vendor,
  type YieldRules,
  type YieldRulesInput,
} from "@aio/contracts";
import {
  followsProfile,
  profileDraft,
  roleOverrides,
  type RoleDraft,
} from "../components/rolesModel.js";
import type { CapabilitySupport } from "../state/fleet.js";

export type BaseMode = "merge-base" | "exact";

export interface LauncherForm {
  projectId: string;
  boxId: string;
  repoPath: string;
  /** A branch, tag, or commit, or `pr` for the open pull request's base. */
  base: string;
  baseMode: BaseMode;
  tip: string;
  pipeline: Pipeline;
  prNumber: string;
  profile: Profile;
  /**
   * Only the roles a person edited, or `null` when every role follows the
   * profile. A role left out follows the profile from round to round.
   */
  roles: Partial<RoleDraft> | null;
  /** When true, a vendor never disproves its own findings or confirms its own fixes. */
  crossVendor: boolean;
  modelTier: ModelTierChoice;
  /** Run Codex calls on Astra and Sol in place of Sol and Terra. */
  codexAstra: boolean;
  /** `default` takes the depth's floor; `all` checks every severity. */
  verifyFloor: Severity | "all" | "default";
  depth: RunDepth;
  /** Empty takes each vendor's default effort. */
  reviewerEffort: Effort | "";
  readOnly: boolean;
  includeWorktree: boolean;
  /** Empty takes the depth's round cap. */
  roundCap: string;
  /** Parallel calls, as typed; empty means the defaults. */
  concurrency: string;
  /** Review the project at the tip instead of a range. */
  wholeProject: boolean;
  /** Globs of files this run leaves out, one per line. */
  excludePaths: string;
  /** Group the confirmed findings by root cause when the run finishes. */
  rootCauses: boolean;
  /** Request a Copilot review of each head the post-push loop pushes. */
  copilotReview: boolean;
  /** Each yield rule, on unless a person clears it. */
  yieldRules: YieldRules;
  /**
   * The account id each vendor's calls use, such as `claude/work`. A vendor
   * left out, or empty, uses its default account.
   */
  accounts: Partial<Record<Vendor, string>>;
}

/** The launcher's yield rule checkboxes, with what each rule does. */
export const YIELD_RULE_OPTIONS: ReadonlyArray<{ rule: keyof YieldRules; label: string }> = [
  {
    rule: "lowYieldGroups",
    label: "Review test, config, and docs groups at the medium tier with one focused question",
  },
  { rule: "continuations", label: "Continue a reviewer only after a first-pass product bug" },
  { rule: "sweep", label: "Sweep only product bugs at P3 or above" },
  { rule: "batchVerify", label: "Batch P3 and nit verification at the thorough depth" },
];

/** The yield rules a form turns off, or `undefined` when every rule stays on. */
export function yieldRulesOff(rules: YieldRules): YieldRulesInput | undefined {
  const off = Object.fromEntries(
    Object.entries(rules)
      .filter(([, on]) => !on)
      .map(([rule]) => [rule, false]),
  );
  return Object.keys(off).length > 0 ? off : undefined;
}

/** The choices of a verification floor control, from checking everything to the least. */
export const VERIFY_FLOOR_OPTIONS: ReadonlyArray<{ value: Severity | "all"; label: string }> = [
  { value: "all", label: "All severities" },
  { value: "nit", label: "nit and above" },
  { value: "P3", label: "P3 and above" },
  { value: "P2", label: "P2 and above" },
  { value: "P1", label: "P1 only" },
];

export const DEFAULT_FORM: LauncherForm = {
  projectId: "",
  boxId: "",
  repoPath: "",
  base: "origin/main",
  baseMode: "merge-base",
  tip: "",
  pipeline: "pre-push",
  prNumber: "",
  profile: "offload",
  roles: null,
  crossVendor: true,
  modelTier: "auto",
  codexAstra: false,
  verifyFloor: "default",
  depth: "standard",
  reviewerEffort: "",
  readOnly: false,
  includeWorktree: false,
  roundCap: "",
  concurrency: "",
  wholeProject: false,
  excludePaths: "",
  rootCauses: false,
  copilotReview: false,
  yieldRules: { lowYieldGroups: true, continuations: true, sweep: true, batchVerify: true },
  accounts: {},
};

/** The accounts a form names, or `undefined` when every vendor uses its default. */
export function formAccounts(form: LauncherForm): RunAccounts | undefined {
  const named = Object.entries(form.accounts).filter(([, id]) => id);
  return named.length > 0 ? (Object.fromEntries(named) as RunAccounts) : undefined;
}

/**
 * Turns the whole-project scope on or off. Turning it on selects read-only,
 * which a person can clear to allow fixes, and the pre-push pipeline, the only
 * one with that scope.
 */
export function setFormWholeProject(form: LauncherForm, wholeProject: boolean): LauncherForm {
  return wholeProject
    ? { ...form, wholeProject, readOnly: true, pipeline: "pre-push" }
    : { ...form, wholeProject };
}

/**
 * Prefills the form from a box: its project, worktree, and branch. The
 * engine runs in the container, so the repository is the container path:
 * the box view's `containerWorkDir` when the server sends it, else the
 * host path mapped by its shape (the same path except on Windows).
 */
export function formFromBox(form: LauncherForm, box: Box, containerWorkDir?: string): LauncherForm {
  return {
    ...form,
    projectId: box.projectId,
    boxId: box.id,
    repoPath: containerWorkDir ?? defaultContainerPath(box.worktree ?? box.targetDir),
    tip: box.branch ?? form.tip,
  };
}

/** The roles the role table shows: the person's edits over the profile's round 1 roles. */
export function formRoles(form: LauncherForm): RoleDraft {
  return { ...profileDraft(form.profile), ...form.roles };
}

/** Keeps the edits that differ from what the profile gives in every round. */
function withEdits(form: LauncherForm, edits: Partial<RoleDraft>): LauncherForm {
  const kept = Object.entries(edits).filter(
    ([role, vendors]) => !followsProfile(form.profile, role as Role, vendors),
  );
  return {
    ...form,
    roles: kept.length > 0 ? (Object.fromEntries(kept) as Partial<RoleDraft>) : null,
  };
}

/** Gives a role to vendors in the form. */
export function setFormRole(form: LauncherForm, role: Role, vendors: Vendor[]): LauncherForm {
  return withEdits(form, { ...form.roles, [role]: vendors });
}

/**
 * Switches the profile. Roles a person edited stay; every other role follows
 * the new profile.
 */
export function setFormProfile(form: LauncherForm, profile: Profile): LauncherForm {
  return withEdits({ ...form, profile }, form.roles ?? {});
}

export type BuildResult = { ok: true; request: RunRequest } | { ok: false; errors: string[] };

/** What the launcher knows about the server that runs the review. */
export interface BuildTarget {
  /**
   * "no" when the server drops `concurrency`, as an older one does, and
   * "unknown" when the app can't confirm it yet. Either way the launcher
   * refuses the field instead of starting at the defaults.
   */
  concurrency: CapabilitySupport;
  /**
   * The same for `accounts`: an older server drops the field and runs on the
   * default accounts. Absent means "yes".
   */
  accounts?: CapabilitySupport;
  /** The same for `codexAstra`: an older server drops the field. Absent means "yes". */
  codexAstra?: CapabilitySupport;
}

/** Validates the form and builds the request body; lists every problem at once. */
export function buildRunRequest(
  form: LauncherForm,
  target: BuildTarget = { concurrency: "yes" },
): BuildResult {
  const errors: string[] = [];
  if (!form.projectId) errors.push("Select a container.");
  if (!form.repoPath) errors.push("Select a repository.");
  if (!form.wholeProject && !form.base.trim()) errors.push("Select a base.");
  const roundCap = form.roundCap.trim() === "" ? undefined : Number(form.roundCap);
  if (roundCap !== undefined && (!Number.isInteger(roundCap) || roundCap < 1))
    errors.push("The round cap must be a whole number of 1 or more.");
  const concurrency = form.concurrency.trim() === "" ? undefined : Number(form.concurrency);
  if (
    concurrency !== undefined &&
    (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY)
  )
    errors.push(`Parallel calls must be a whole number from 1 to ${MAX_CONCURRENCY}.`);
  else if (concurrency !== undefined && target.concurrency === "no")
    errors.push(
      "The selected machine's server is too old to set parallel calls. Clear Parallel calls, or update that machine's server.",
    );
  else if (concurrency !== undefined && target.concurrency === "unknown")
    errors.push(
      "The app can't confirm that the selected machine's server can set parallel calls, because the machine list hasn't loaded or the machine is unreachable. Wait for the machine to come online, or clear Parallel calls.",
    );
  let prNumber: number | undefined;
  if (form.pipeline === "post-push") {
    prNumber = Number(form.prNumber);
    if (!Number.isInteger(prNumber) || prNumber < 1)
      errors.push("A post-push run needs a pull request number.");
  }
  if (
    !form.wholeProject &&
    form.base.trim() === "pr" &&
    form.pipeline === "pre-push" &&
    !form.tip.trim()
  ) {
    errors.push("The pull request base needs a tip branch with an open pull request.");
  }
  const accounts = formAccounts(form);
  if (accounts && target.accounts === "no")
    errors.push(
      "The selected machine's server is too old to choose accounts. Select each vendor's default account, or update that machine's server.",
    );
  else if (accounts && target.accounts === "unknown")
    errors.push(
      "The app can't confirm that the selected machine's server can choose accounts, because the machine list hasn't loaded or the machine is unreachable. Wait for the machine to come online, or select each vendor's default account.",
    );
  if (form.codexAstra && target.codexAstra === "no")
    errors.push(
      "The selected machine's server is too old to use Astra and Sol for Codex. Clear that option, or update that machine's server.",
    );
  else if (form.codexAstra && target.codexAstra === "unknown")
    errors.push(
      "The app can't confirm that the selected machine's server can use Astra and Sol for Codex, because the machine list hasn't loaded or the machine is unreachable. Wait for the machine to come online, or clear that option.",
    );
  const draft = formRoles(form);
  if (draft.reviewer.length === 0) errors.push("Choose at least one reviewer.");
  if (errors.length > 0) return { ok: false, errors };
  // Only the roles a person edited go with the request; the others keep
  // following the profile from round to round. A read-only run has no fix
  // stage, so its fixer and confirmer choices don't apply.
  const { fixer: _fixer, confirmer: _confirmer, ...kept } = form.roles ?? {};
  const overrides = roleOverrides(form.readOnly ? kept : (form.roles ?? {}));
  const excludePaths = form.excludePaths
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const parsed = RunRequestSchema.safeParse({
    projectId: form.projectId,
    boxId: form.boxId || undefined,
    repoPath: form.repoPath,
    // A whole-project run ignores the base, but a later push still targets it.
    base: form.base.trim() || DEFAULT_FORM.base,
    tip: form.tip.trim() || undefined,
    mergeBase: form.baseMode === "merge-base",
    exactBase: form.baseMode === "exact",
    pipeline: form.pipeline,
    prNumber,
    profile: form.profile,
    ...(Object.keys(overrides).length > 0 ? { roles: overrides } : {}),
    modelTier: form.modelTier,
    ...(form.codexAstra ? { codexAstra: true } : {}),
    depth: form.depth,
    ...(form.reviewerEffort ? { reviewerEffort: form.reviewerEffort } : {}),
    // No severity ranks below `nit`, so that floor checks everything.
    ...(form.verifyFloor === "default"
      ? {}
      : { verifyFloor: form.verifyFloor === "all" ? "nit" : form.verifyFloor }),
    crossVendor: form.crossVendor,
    readOnly: form.readOnly,
    includeWorktree: form.includeWorktree,
    ...(roundCap !== undefined ? { roundCap } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(form.wholeProject ? { scope: "whole" } : {}),
    ...(excludePaths.length > 0 ? { excludePaths } : {}),
    ...(form.rootCauses ? { rootCauses: true } : {}),
    ...(form.copilotReview ? { copilotReview: true } : {}),
    ...(yieldRulesOff(form.yieldRules) ? { yieldRules: yieldRulesOff(form.yieldRules) } : {}),
    ...(accounts ? { accounts } : {}),
  });
  if (!parsed.success)
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    };
  return { ok: true, request: parsed.data };
}
