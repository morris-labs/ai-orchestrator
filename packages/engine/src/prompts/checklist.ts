// The checklist finder template (`finderTemplate: "checklist"`): a directed
// checklist of review areas for file group and flow reviewers at either
// depth, with no severity cutoff. Reviewers report every flaw
// with a failure case and its severity fields; the engine computes the label.
// The static part comes first, the same for every call of a run, so that a
// vendor that caches by prefix can reuse it. See "Finder templates" in the
// `docs/review-pipeline.md` file.
import {
  FLOW_REVIEW_AREAS,
  REVIEW_AREAS,
  type FindingKind,
  type Gain,
  type Impact,
  type Reach,
  type ReviewArea,
  type SeverityFieldName,
} from "@aio/contracts";
import { READ_ONLY_TOOLS_RULE } from "./tools.js";

/** What each area applies to and what it asks, keyed by area code. */
export const REVIEW_CHECKLIST: Readonly<Record<ReviewArea, { appliesTo: string; asks: string }>> = {
  contract: {
    appliesTo:
      "a changed signature, return value, error, default, config key, schema, stored format, or message that other code depends on",
    asks: "Does every caller and consumer still work, including unchanged files, the other side of a client and server pair, and data stored before the change? Did the change remove or alter a behavior that something still relies on?",
  },
  logic: {
    appliesTo: "conditions, loops, arithmetic, comparisons, dates and times",
    asks: "Is each condition right at its edges: empty, absent, zero, one, the largest value, the first and the last item? Do comparisons treat order, case, duplicates, and absent values the way the feature means them? Are time zones, day and month ends, clock changes, units, rounding, and overflow handled?",
  },
  errors: {
    appliesTo:
      "calls that can fail: I/O, parsing, network, database, subprocess, or a thrown error",
    asks: "What does the user or caller get on each failure: the right status and message, or a crash, a hang, a swallowed error, or a success that isn't one? When a step fails midway through several writes, what is left behind, and does a retry repeat a step that already ran?",
  },
  state: {
    appliesTo:
      "code that creates, edits, deletes, archives, undoes, restores, imports, migrates, or schedules stored or shared state, or that captures a value for later use in a closure, a memoized value, a handle, or a cache",
    asks: "Does every operation that writes this state keep the rules that the other writers and the schema enforce? After an edit, is every value derived from the edited fields recomputed, and nothing else reset? Does an operation that reverses or replays an earlier one stay correct when the state changed in between? For each value that a closure, memoized callback or value, imperative handle, effect, or cache captures, what happens when the value changes, or when the thing it points at is replaced, created again, or mounted again? Does the dependency list or cache key cover it, and which inputs can cause the replacement, including options passed through a spread that no caller in the change uses yet?",
  },
  access: {
    appliesTo:
      "entry points: routes, commands, message and event handlers, jobs, and lookups by an ID that the caller supplies",
    asks: "Does every way in pass the authentication and permission check, including methods, paths, and variants that the framework serves without the code naming them? Does the code check that the object a caller names belongs to that caller? Do sign-in, sign-out, lockout, expiry, and credential changes hold on every path?",
  },
  input: {
    appliesTo:
      "values from outside: requests, files, the environment, other services, stored data that another user wrote",
    asks: "Follow each value to where it's used. Can it reach a query, a shell, a file path, markup, a template, a deserializer, a URL fetch, or a pattern without the escaping or check that the sink needs? Is it validated on the trusted side, against what the intent allows, with a size limit? Is the value that gets used the value that was validated, not one that was cut, trimmed, coerced, or defaulted on the way? When a field that another service, a file, or an older record sends is optional, does the code tell an absent field from zero or empty, or does a default stand in for a value that a later step trusts?",
  },
  exposure: {
    appliesTo: "secrets, personal data, responses, logs, files, network settings",
    asks: "Is a key, token, or password in code, config, an image, a log, an error, a URL, or a command line or child process argument that other local users can read? Does a response, export, or error return more than its caller may see? Are the defaults safe: file modes, bind addresses, debug routes, cross-origin rules, certificate checks, and the source of random values used for security? Can a caller read a file outside the folder that the feature serves?",
  },
  resources: {
    appliesTo:
      "things acquired or accumulated: handles, connections, locks, listeners, timers, subprocesses, temporary files, caches, queues, memory",
    asks: "Is each one released on every path, the error path included? Is every collection, loop, recursion, and wait bounded as the input or the uptime grows, and does each outside call have a timeout? In a language without memory safety: are bounds, lifetimes, and integer sizes right?",
  },
  concurrency: {
    appliesTo: "state that two requests, tasks, tabs, or processes can touch",
    asks: "What happens when two of them interleave between a check and the write that relies on it, or between a read and the write-back? Is a repeated or doubled request safe? Does the code assume an order of asynchronous events that nothing enforces?",
  },
  ui: {
    appliesTo:
      "interface code: components, styles, layout, focus, keyboard and pointer handlers, and what assistive technology reads",
    asks: "Does each state that a person must tell apart, such as selected, checked, focused, disabled, invalid, or done, stay visible in every display mode the product supports, forced colors and high contrast, dark mode, zoom, and small screens included, and not only through a background fill or a fixed color? Does each key and pointer event reach the handler that the intent and the control's pattern expect, and does the component, or the library it builds on, stop or pass on the event that a parent such as a form needs? Does each control give assistive technology the right name, role, state, and value, and act the same way on every platform the code targets? Does each memoized callback or value, imperative handle, effect, or ref that captures an element, a prop, or a callback follow it when a prop change makes the component, or the library it builds on, render a different element or mount it again? Does each dependency list cover what the code captures, including props that arrive through a spread that no caller in the change passes yet?",
  },
  build: {
    appliesTo: "manifests, lockfiles, scripts, CI, container files, migrations, config",
    asks: "By reading only: does each documented or scripted command name files, scripts, and tools that exist on a clean checkout, in an order that works? Is each dependency declared, pinned, and from the expected source? Is each setting read under the name that sets it, with a safe default? Does each file that the build copies, packages, or installs get explicit modes, or does it keep whatever the builder's umask gave it?",
  },
  intent: {
    appliesTo: "code that implements something the sources of intent describe",
    asks: "Does the code do what the highest source of intent says, including its limits, exact values, and listed cases? Is a described behavior missing or partial? Does a test in the change assert a behavior that the intent contradicts?",
  },
};

/** The areas a reviewer gets: all of them for a file group, the cross-file ones for a flow. */
export function checklistAreas(flow: boolean): readonly ReviewArea[] {
  return flow ? FLOW_REVIEW_AREAS : REVIEW_AREAS;
}

/** The checklist section's lines for `areas`. */
export function checklistLines(areas: readonly ReviewArea[]): string[] {
  return areas.map(
    (a) => `- \`${a}\` (${REVIEW_CHECKLIST[a].appliesTo}): ${REVIEW_CHECKLIST[a].asks}`,
  );
}

/**
 * A gloss of 12 words or fewer for each value of each severity field. The
 * checklist prompt carries these and no severity table, so a reviewer has
 * nothing to rank against.
 */
const FIELD_GLOSSES: {
  impact: Readonly<Record<Impact, string>>;
  reach: Readonly<Record<Reach, string>>;
  gain: Readonly<Record<Gain, string>>;
  kind: Readonly<Record<FindingKind, string>>;
} = {
  impact: {
    stored_data_lost_or_corrupted:
      "saved or recorded data is lost, overwritten, reverted, or corrupted",
    access_without_authorization: "a caller gets past an access check that should refuse it",
    request_fails: "a 5xx status, a crash, a hang, or a stuck screen",
    wrong_result: "a wrong value or state is computed, shown, or stored",
    misleading_message: "a message or log misleads while the result is right",
    no_user_effect: "no user or stored data sees a difference",
  },
  reach: {
    default_path: "every user on the normal path, or one plain request",
    ordinary_sequence: "ordinary product actions any allowed user can take, or simple tampering",
    unusual_input_or_timing: "valid but unusual input, a race, a clock change, or huge data",
    operator_or_hostile_only:
      "only a trusted operator, a compromised machine, or a targeted attack chain",
  },
  gain: {
    code_execution: "the caller runs code of its choice",
    data: "the caller reads data it may not see, credentials included",
    state_change: "the caller changes data or state it may not change",
    runs_protected_code: "the caller runs protected handlers, such as admin-only work",
    nothing: "the caller gets nothing beyond what it may already do",
  },
  kind: {
    product_bug: "the shipped product misbehaves",
    test_gap: "a test is missing, or passes with the behavior broken",
    maintainability: "code that works but is hard to change or read",
    docs: "documentation or comments that are wrong or missing",
  },
};

/** The `SEVERITY_FIELDS` placeholder: one line for each field, its values, and their glosses. */
export function severityFieldLines(): string[] {
  return (Object.keys(FIELD_GLOSSES) as SeverityFieldName[]).map((field) => {
    const values = Object.entries(FIELD_GLOSSES[field])
      .map(([value, gloss]) => `\`${value}\` (${gloss})`)
      .join("; ");
    const only = field === "gain" ? " (only for `access_without_authorization`)" : "";
    return `- \`${field}\`${only}: ${values}.`;
  });
}

/** The scope block that opens the prompt: what the reviewer does and what other stages own. */
export const CHECKLIST_SCOPE = [
  "You review a code change for defects. You are read-only: read any file and run read-only commands, and change nothing.",
  "",
  "Your job is to find defects by reading code. Other stages own the rest, so don't do their work:",
  "",
  "- Don't run the test suite, the build, the install, or the program. The brief-driven tests and the fresh-clone check run them after you.",
  "- Don't write or run reproduction scripts or tests. A verifier checks each finding, and runs code to do it.",
  "- Don't decide whether a finding is real enough to report. Report every flaw with a failure case; the verifier removes false positives.",
  "- Don't assign a severity label, suggest fixes, or comment on style.",
  "",
  "Use commands only to read: search, list files, and show history or other versions of a file.",
  READ_ONLY_TOOLS_RULE,
].join("\n");

/** The method of a file group reviewer. */
export const CHECKLIST_GROUP_METHOD = [
  "1. For each hunk, work out what the code does and what it must keep true. The diff alone isn't enough: read the callers, the code it calls, and the unchanged code that depends on it.",
  "2. Go through the checklist. An area applies to a hunk when the hunk holds the kind of code that the area names. Answer each question that applies by tracing a value, a call, or a state to where it ends, not by how the code looks.",
  '3. When an answer is "no" or "I can\'t tell", work out the failure case: the input or state, the steps, the wrong behavior that a user, a caller, or stored data sees, and the behavior expected. Report it as a finding.',
].join("\n");

/** The method of a flow reviewer, in place of `FLOW_REVIEW_RULE`. */
export const CHECKLIST_FLOW_METHOD = [
  "1. Read the files of the flow as one feature flow, not file by file. Follow each request, command, or event from its entry point through the code that handles it to what it stores and what it shows, and back. Read the other files of the repository when the flow leads there.",
  "2. List the operations that write the flow's state, and what each one assumes about that state. For each pair of operations from different features, ask the checklist questions about the two together: one runs after, during, or instead of the other.",
  '3. When an answer is "no" or "I can\'t tell", work out the failure case: the operations in order, the state they leave, the wrong behavior that a user, a caller, or stored data sees, and the behavior expected. Report it as a finding.',
  "",
  "A file-group reviewer checks each file on its own. Report what shows only when two features meet: state that one feature changes and another reads, an order of steps that one assumes and another breaks, a check that one path makes and another skips, and data that one writes in a shape another doesn't expect.",
].join("\n");

/** The sentence after the method steps. */
export const CHECKLIST_EFFORT =
  "Spend the most effort where a failure loses or corrupts stored data, lets a caller past an access check, or makes an ordinary action fail or give a wrong result.";

/** The report rules before `INTRODUCED_RULE`. */
export const CHECKLIST_REPORT_RULES = [
  "Report every flaw for which you can state a failure case. Don't decide whether a flaw is serious enough to report: describe it with the severity fields, and the engine ranks it. Never leave a flaw out because it seems minor or unlikely.",
  "Leave out style, naming, preference, code that is only hard to read, wording in docs, and anything whose impact is `no_user_effect`.",
  "A verifier checks each finding, so report a flaw that you can't fully confirm. Don't write reproduction scripts. Don't run the tests, the build, or the program: other stages do.",
  "Report each distinct failure as its own finding, with its own input or steps, the wrong result, and the expected result. When one hunk causes several failures, report each one. Never fold two failures into one finding, and report the same failure once, at the code that must change. When the same mistake appears in several places, report each place that must change as its own finding.",
  "A changed test that passes with the behavior broken is a `test_gap`. Report the product bug that it hides as its own `product_bug`.",
  "Assume a trusted owner and trusted machines. Don't construct targeted attack chains, compromised-node or hostile-container scenarios, or exploit scripts. That assumption doesn't cover credentials: report a token or key that every tenant or install shares, or that ships in scripts, config, or images.",
  "List findings from the most serious to the least. There is no cap.",
];

/** The rule that follows the severity fields. */
export const CHECKLIST_FIELD_RULE =
  "Choose each field from the steps that the failure case takes, not from how sure you are and not to move the finding up or down. Reach counts the steps that lead to the failure, not how often users take them. There is no value for rare: a sequence of ordinary product actions is `ordinary_sequence` however seldom users take it. Only a `product_bug` ranks high: use `test_gap`, `maintainability`, or `docs` when that is what the finding is.";

/** The ledger section; a flow reviewer's `reason` names the operations it checked. */
export function checklistLedgerText(flow: boolean): string {
  return [
    "Return one entry for each hunk ID that you examined:",
    "",
    "- `areas`: the codes of the checklist areas that apply to the hunk and that you examined. Use an empty list for a hunk with no code, such as prose or a generated file.",
    "- `verdict`: `findings` when you report a finding in the hunk, or `sound`.",
    flow
      ? "- `reason`, for `sound`: the operations that you checked the hunk against, such as `edit then undo`."
      : "- `reason`, for `sound`: the fact that you checked for the riskiest area, such as where the check or the release happens.",
    "",
    "A `sound` reason never describes a flaw, a gap, an exception, or a doubt. If you would write one, report a finding instead. A ledger `reason` never stands in for a finding: report each failure behind a `findings` verdict as its own finding. Return no entry for a hunk that you didn't examine: the engine records it as not examined, which is better than a guess.",
  ].join("\n");
}

/** The continuation under the checklist template. */
export const CHECKLIST_CONTINUATION =
  "Keep reviewing. List flaws with a failure case that aren't on your list yet, one finding per distinct failure, with their severity fields; never leave one out because it seems minor or unlikely. Empty `findings` only when none remain. Repeat ledger entries, with their `areas`, only for changed verdicts or areas.";
