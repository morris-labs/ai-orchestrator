# Review pipeline

The review pipeline reviews a branch with several AI vendors, verifies each
finding, has Claude fix the real ones, and repeats until the branch is
clean. This page describes the vendors' roles, the profiles, the stages, the
conditions that stop a run, the decisions a run can ask you for, and the
guardrails after a push.

The engine inside each project container runs the pipeline. Every stage
writes its output as JSON under `PROJECT/.aio/runs/RUN_ID/`, so a run
can resume from any stage. Replace `PROJECT` with the project root and
`RUN_ID` with the run's ID.

In a multi-host setup, a run executes on the machine that holds its
project, and the Review app and the CLI reach it from any machine. For
more information, see
[Review runs on other machines](multi-host.md#review-runs-on-other-machines).

## Depth

A run's depth sets how much it spends looking for problems. You pick it when a
run starts, in the **Depth** dropdown of the run launcher, or with `--depth`:

```bash
aio review start --box BOX_ID --depth thorough

```

Replace `BOX_ID` with the box whose branch you want to review. The run view and
`aio review status RUN_ID` show the depth. A run from before depths existed has
no `depth` field and stays `thorough`.

The following table compares the depths. The `thorough` column describes the
`lean` shape that every `thorough` run starts with since 3.18.0:

| Setting | `standard` (default) | `thorough` |
|---|---|---|
| Reviewer asks for | Every flaw with a failure case, under the `checklist` [finder template](#finder-templates) | The same as `standard` |
| Finder passes | One per file group | Two per file group; see [Second finder pass](#second-finder-pass) |
| Reviewer passes | One per group, with no follow-up or continuation | Two on major groups, with ledger follow-ups; continuations while the last pass added a finding above `nit`, after a first-pass product bug, at most 3; one focused pass on a group of only tests, config, or docs |
| Group size limit | 1500 changed lines, with groups joined by feature | The same as `standard` |
| Disprover | One call per batch | One call per P1 or P2 cluster |
| P3 findings and nits | [Triage](#p3-triage) calls of up to 8 findings in a run that fixes | [Triage](#p3-triage) calls of up to 8 findings, in every run |
| Tiers in **Auto** | Medium; large for risk paths; small for docs only | Large for every file group and flow reviewer pass, whatever the group holds; medium for disprovers and sweeps; large for confirmers; the group's tier, at medium or above, for fixers |
| Round cap | 2 | 25 |
| Rounds after the first | Review only what changed since the last review | Review the whole range |
| Clean | One round confirms nothing above `nit` | Two rounds in a row |
| Verification floor | `P2` | `P2` |

A read-only run stops after its first round at either depth.

### The full thorough shape

A `thorough` run saved before 3.18.0 (state version 9 or earlier) resumes with
the `full` shape that it started with: 400-line groups with no joining, tiers
from the signals in [How a group gets its tier](#how-a-group-gets-its-tier),
with a disprover and a confirmer one tier above the group, every severity
verified with no floor, continuations only while a pass adds a P1 or P2
finding, and the `current` finder template. A request can name this shape with
the `thoroughShape` field set to `full`; the CLI has no option for it. The
[coverage statement](#coverage-statement) shows the shape after the depth, such
as `thorough depth (lean)`.

To change how hard reviewers think, set **Reviewer effort** in the launcher or
pass `--reviewer-effort` with `minimal`, `low`, `medium`, `high`, `xhigh`, or
`max`. Each reviewer uses the closest level its model supports. If Copilot
selects the model automatically, it also selects the effort. When you omit
the option, each vendor uses its own default. To see effective reviewer
effort, preview the run in the Review app or run `aio review status RUN_ID`
after the engine plans the reviews. Replace `RUN_ID` with the review run ID.

Settings you name win over the depth: `--round-cap`, `--continuation-cap`,
`--verify-floor`, `--tier`, `--role`, `--finder-template`, `--finder-passes`, and `groupSizeLimit`
in the policy file. A fixed tier, such as `--tier large`, applies to every role
at either depth. To check every severity, pass `--verify-floor all`, which the
request stores as the `nit` floor. A post-push request keeps the cap of 25 unless you
name one. A pre-push run that continues after `aio review push` gets a separate cap
of 25 for its post-push rounds, whatever its pre-push cap was. A policy file that
doesn't name `groupSizeLimit` uses the limit of the depth, and the policy editor
doesn't write the key when the value is the default of 400.

### Reviewers at the standard depth

A `standard` reviewer reports only findings that the
[severity table](#severity) ranks P1 or P2. A 5xx status, a wrong result, or a
lost or silently reverted edit that ordinary product actions reach is in,
however seldom users take those actions. A security flaw is in when an
unskilled attacker could use it with a public script or simple tampering:
missing auth checks, injection from outside input, path traversal, leaked or
logged secrets, unsafe defaults, and exposed ports without auth. The reviewer
assumes a trusted owner and trusted machines, and doesn't construct targeted
attack chains, compromised-node or hostile-container scenarios, or exploit
scripts. There is no cap on the number of findings.

Each group gets one reviewer, in turn among the role's vendors. Copilot reviews
the whole diff only when it is the only reviewer or you named it with `--role`.
A reviewer that reports a P3 or a `nit` anyway gets the ordinary
[verification floor](#verification-floor) treatment.

### Prompts in the run folder

The engine saves the rendered prompt of each agent call beside the call's
record, in the `rounds/N/calls/KEY.prompt.txt` file of the run folder, just
before the call starts. A retry replaces it. Read it to see exactly what a
reviewer, disprover, or other role got. A prompt that includes a large diff
takes as much space as the diff. The findings exports don't include the
prompt files, and the coverage statement and token history read only the
`.json` call records.

### Claude reviewers

A Claude file group or flow reviewer gets the brief, not a finder template.
The brief asks for a review the way an engineer asks another for one in a
session, and has the following parts:

- **One prompt.** The assignment, the change, the project's rules and
  limits from the policy file, the method, a checklist to choose from, the
  severity levels, and what the review reports, all in the call's prompt.
  Claude Code keeps its own system prompt.
- **The diff through Git.** The brief lists each file with its changed lines
  and has the reviewer run `git diff BASE TIP -- PATH` in the checkout, so
  the prompt carries no diff.
- **A written review.** The reviewer writes its review as Markdown to a
  file in its scratch folder, with no answer schema. A second call, at the
  medium tier and low effort, turns the review into findings for merge,
  verification, and the fixer. The run record keeps the review in the
  `rounds/N/reviews/find-KEY.md` file.
- **No ledger or continuations.** The reviewer makes one call and no ledger
  follow-ups or continuations, so its ledger records only the hunks that its
  findings touch. With `finderPasses: 2`, its second pass is a second brief.
- **The full checklist.** The brief carries the checklist template's
  areas with all their questions, and asks the reviewer to answer each
  question for the code it applies to and to list, for each area, what it
  read. A brief with one short line per area never checked forced colors.
- **Every place a flaw appears.** After it challenges its findings, the
  reviewer names the mistake behind each one and searches every file in
  scope, and the shared code they use, for the same mistake. It reports
  each place as its own finding and says where else it searched. The
  conversion call also splits a finding that still names several places
  into one finding for each place, so verification and the fixer see each
  file. A finding filed against one of four files that share a flaw left
  the other three unverified and unfixed.
- **Minor flaws as nits.** The brief asks the reviewer to report a minor
  flaw that has a failure case as a `nit` instead of leaving it out, as the
  finder templates do. Later stages decide which findings to fix.
- **The account's model settings only.** The reviewer runs at the
  account's effort, passed with `--effort`, and with none of the account's
  instructions, output style, plugins, skills, or MCP servers, whichever
  user it runs as. See
  [Claude calls as the review user](architecture.md#claude-calls-as-the-review-user)
  for what crosses.

On one benchmark group, Claude Opus found one flaw when it answered the
brief through an answer schema, and two to six in eight runs that wrote the
review as a document. A group of only tests, config, or docs keeps its focused
question, and reviewers of other vendors keep the finder template.

### Finder templates

A run's finder template sets the prompt that Codex and Copilot file group
and flow reviewers get. You pick it when a run starts. The default at both depths is
`checklist`. It beat `current` in an A/B run on the benchmark case at
`thorough`. At `standard`, the `current` prompt that
[Reviewers at the standard depth](#reviewers-at-the-standard-depth)
describes asks for P1 and P2 findings only. Under that cutoff, reviewers
marked every hunk sound and missed both P2 bugs of a benchmark case, with
Sonnet and with Opus; the `checklist` template found them. Pass
`--finder-template current` to get the older prompt. The `checklist` template has the following
parts:

- **A checklist of 12 review areas.** Each area names the kind of code it
  applies to and asks questions that a reviewer answers by tracing the code:
  `contract`, `logic`, `errors`, `state`, `access`, `input`, `exposure`,
  `resources`, `concurrency`, `ui`, `build`, and `intent`. The `ui` area
  covers interface code: states that must stay visible in every display
  mode, such as forced colors, key and pointer events that must reach or
  pass the right handler, what assistive technology reads on each
  platform, and whether a captured element follows a prop change that
  renders a different one. The `state` area also covers values that a
  closure, memoized value, imperative handle, effect, or cache captures:
  what happens when the value changes or is replaced, whether the
  dependency list covers it, and which inputs, including props passed
  through a spread, cause the replacement. A flow reviewer gets the
  six cross-file areas: `contract`, `errors`, `state`, `access`,
  `concurrency`, and `intent`, and a method that pairs the operations of
  different features.
- **A scope block first.** The prompt tells the reviewer not to run the test
  suite, the build, the install, or the program, not to write or run
  reproduction scripts or tests, and not to assign a severity label, suggest
  fixes, or comment on style. Other stages do that work.
- **One finding per failure.** The reviewer reports each distinct failure as
  its own finding, with its input or steps, the wrong result, and the
  expected result. A hunk that causes several failures gets a finding for
  each, and a ledger reason never stands in for a finding.
- **No severity cutoff.** The reviewer reports every flaw that has a failure
  case, with its severity fields and no label. The prompt glosses each field
  value and carries no severity table. The engine computes the label, as it
  does for every finding.
- **Areas in the ledger.** Each ledger entry lists the `areas` that the
  reviewer examined in the hunk, and a finding's `category` is an area code.
  Each checklist call passes the checklist's answer schema to the vendor's
  CLI, which requires `areas` in every ledger entry. The engine adds a
  finding's area to each hunk that the finding touches. When an entry for a
  hunk of code still states no area, the first ledger follow-up asks once
  for that hunk's areas, and the coverage statement counts the sound hunks
  of code that still state none as unexamined areas. A `sound` reason never
  describes a flaw or a doubt, and a hunk that the reviewer didn't examine
  gets no entry, so it counts as `missing`.
- **Continuations.** The continuation prompt asks for every remaining flaw
  with a failure case, not P1 or P2 only, and a reviewer continues while a
  continuation finds a finding above `nit`.
- **P3 triage in a read-only run.** Reviewers report P3 findings, so a
  read-only run triages them too. See [P3 triage](#p3-triage).

The static part of the prompt comes first and is the same for every call of
a run, so that a vendor that caches by prefix can reuse it. A group of only
tests, config, or docs keeps its focused question. The prompt is the same at
either depth, and a ledger follow-up asks for the checklist's fields and
areas.

To start a run with the checklist template, pass `--finder-template`:

```bash
aio review start --box BOX_ID --finder-template checklist

```

Replace `BOX_ID` with the box whose branch you want to review. In a box, run
`aio-box-review start --finder-template checklist`, and from a driving box,
`aio-drive review start PROJECT_ID --box BOX_ID --finder-template checklist`.
The run request's field is `finderTemplate`. A server that predates the
option lacks the `runs.finder-template.v1` capability, and `aio review start`
refuses the option rather than start a run with the current template. The
coverage statement names the template in its settings and adds one line for
each review area: the hunks a reviewer listed it for, the findings raised in
it, and those confirmed. It also counts the sound hunks of code files that
state no area.

To compare templates with the benchmark, run `tools/review-bench` with
`--finder-template`, described in `tools/review-bench/README.md`. Saved runs
move to state version 9; an older run loads with the current template.

### Second finder pass

The run request's `finderPasses` field takes `1` or `2`. The `thorough` depth
defaults to `2`, and the `standard` depth and the `full` thorough shape to
`1`. A run saved before 3.29.0 has no field and resumes with one pass. On the
review benchmark, finders raised 77% of the known bugs with two passes and
59% with one, for about twice the finder tokens. To set the passes, pass
`--finder-passes 1` or `--finder-passes 2` to `aio review start`. A server
that predates the option lacks the `runs.finder-passes.v1` capability and
reviews with one pass, so `aio review start` refuses `--finder-passes 2` for
it. With `2`, each file group reviewer makes a second, independent call under the
other finder template, `checklist` for a `current` run and `current` for a
`checklist` run, and the prompt lists the group's hunks in reverse order. A
whole-diff or flow reviewer, and a group that gets a focused question, makes
one pass. The second pass has its own call key, the first pass's key with
`-pass2` added, its own ledger follow-ups and continuations, and its own
ledger. The first pass keeps its key, so a resumed run replays its saved calls
and repeats none. Both passes run in parallel within the run's concurrency
limit. The findings of both passes go through the same merge as other
reviewers' findings, so a bug that both passes report becomes one finding.
The round summary counts it once for the vendor, and it adds nothing to the
overlap rate. The coverage statement counts a hunk as having findings when
either pass flagged it, and names the option in its settings. The token
estimate counts the review tokens of both passes. A finished two-pass run
feeds the token history with its first pass's review tokens, because the
estimate multiplies one pass by the passes. To start a benchmark run with two passes, add
`--finder-passes 2` after `--` in an `--engine` run of `tools/review-bench`.

### Groups at the standard depth

The engine first groups each file with its tests and matched docs, then joins
neighboring groups of one feature area while they fit the limit. The area is the
first two folders of the path, without `src`, `lib`, and test folders. Docs-only
groups and risk-path groups join only their own kind, so the first keep the small
tier and the second don't raise other code to the large tier.

### Batched verification

A `standard` disprover checks all of a group's pending findings in one call and
returns a verdict for each finding ID, so the same code isn't read once per
finding. The batches work as follows:

- **Partitions**: one batch per group, disprover vendor, and reporter vendor, so
  the cross-vendor rule holds for every member.
- **Size**: a batch splits only when its finding text and expected verdicts pass
  40,000 estimated tokens. It never splits on the number of findings.
- **Clusters**: only a cluster's representative is in a prompt, and its members
  take its verdict. See [Cluster step](#cluster-step).
- **Order**: batches go in the rank order of their most important finding.
- **Missing verdicts**: when an answer has no verdict for a finding in the
  batch, the engine asks the same session once more for the findings it left
  out, and then checks each one still without a verdict in a call of its own.
  A finding that the answer covers as a cluster member of another entry, with
  a verdict other than `differs` or `unverified`, has a verdict and takes it,
  as a cluster member does. A finding that the single check can't settle
  stays pending, and the next round checks it.
- **Resume**: the stage saves its batch plan before any call, and each call's key
  comes from the planned finding IDs, so a saved call still answers after a restart.
- **Scripts**: a verdict can name a reproduction script, which the engine reruns
  for that finding at the tip and the base. For more information, see
  [Executed verification](#executed-verification).
- **Effort**: a batch call asks for medium reasoning effort, and high from 5
  findings, because many checks share one call. Claude and Codex calls take the
  setting, and the log and the tier reason record it. Copilot calls don't.
- **Refusals**: a refused batch goes through the fallback in
  [Retry a failed run](#retry-a-failed-run). If nothing answers, each of its
  findings tries alone before the engine flags it, so one finding can't flag a whole
  group.

A `thorough` run gives each P1 and P2 cluster representative a call of its own
with the full disprover prompt. With the `batchVerify` [yield rule](#yield-rules),
a group's P3 and nit representatives share batches as at the `standard` depth,
and a representative that would sit alone in a batch gets a call of its own.
Calls start in rank order, and each member takes its representative's verdict
instead of getting its own call.

### Compact findings

At `standard`, agents write findings for other agents. The prompts ask for a
title that is a short claim of at most 80 characters, a failure case in the form
`input > wrong result` of at most 160, and evidence of `file:line` and a minimal
fact of at most 200. Reasons are at most 100 characters. These limits are
guidance in the prompts. The engine doesn't cut a field that decides a verdict,
and it cuts only the copy of the evidence that a fixer reads, at 400 characters.

Later agents also read less. A disprover gets the severity, location, title, and
failure case. A confirmer gets the location, title, and failure case. The apps
show the stored fields as they do at `thorough`, in shorter form.

### Rounds at the standard depth

Round 1 reviews the branch and fixes what the disprover confirms. If it confirms
nothing, the run stops. Round 2 reviews only the fixer's diff, not the whole
branch, verifies what is still pending, and can stop clean. When the fixer changed
nothing, round 2 makes no reviewer call.

### Estimate the tokens of a run

**Preview groups** in the run launcher shows a rough token estimate with a likely
range, and a line each for review, verification, and fixing. A read-only run has
no fixing line. Code computes the estimate with no model call, in
`estimateRunTokens` in `packages/contracts/src/runs.ts`.

When a run finishes, the engine stores its measured tokens, group sizes, and
settings in a `token-sample.json` file in the run folder. The file holds numbers
and settings only, never names, paths, or file contents. Each line takes its
figure from the first source that has one:

1. **Matching runs:** finished runs with the same depth, scope, and reviewer
   effort, and for review also the same vendor and tier. This project's runs come
   first. While it has fewer than 2, runs in the other projects on this host join
   them at half weight. The server reads those runs' sample files on the host and
   passes them into the preview, so no container sees another project's files.
2. **Runs at another effort:** runs with the same depth and scope, moved to this
   run's effort by the ratio between the efforts. The ratio is measured when runs
   at both efforts exist, and comes from the starting rates otherwise.
3. **The starting rates:** measured Claude rates at the `standard` depth.
4. **The older rate:** for a vendor or depth with none of these, such as a Codex
   reviewer before its first run. The preview says so, and this rate covers
   verification and fixing too.

Up to the newest 12 runs of each source count, and each run counts 0.8 times
the next newer one. Review tokens are fitted as a base per group plus a rate per
changed line, so a policy with a smaller group size limit gets a smaller figure
per group. Each line says where its figure comes from: this project, other
projects, or the starting rates, and how many runs.

Stored token counts include cached reads, so they overstate what counts against a
subscription allowance. The number of findings moves verification and fixing the
most, and the estimate can't see it, so those lines have a wide range.

### Estimate the share of a usage window

Beside the token estimate, the preview shows the share of each vendor's usage
windows that the run is likely to take, such as "about 15 to 25% of your 5-hour
Claude window". Each call records its tokens by kind: fresh input, cache writes,
cache reads, and output. Every kind counts with a weight relative to fresh input.
The starting weights are the vendors' API price ratios:

| Vendor | Fresh input | Cache write | Cache read | Output |
|---|---|---|---|---|
| Claude | 1 | 1.25 | 0.1 | 5 |
| Codex | 1 | 1 | 0.1 | 8 |

When a run finishes, its `token-sample.json` file also records, for each window,
how far the window's utilization rose between usage readings and the weighted
tokens of the calls in between. A stretch over a window reset doesn't count. The
preview divides the two over recent runs to get a share per weighted token.

The rate counts any other use of the account during the run, such as an
interactive session, so it errs high and the share is conservative. Until a run
measures a window, the Claude 5-hour window shows a rough share labeled "rough,
no measurements yet", from one observed run of 47.7 million tokens that used
about 60% of the window. Other vendors and windows show no share until a run
measures them. Copilot counts premium requests, not tokens, so its share comes
only from measurements.

## Vendors and roles

Claude writes and fixes all code. The other roles move between vendors
according to the profile and the usage ceilings.

| Vendor | CLI | Roles |
|---|---|---|
| Claude | `claude -p` | Fixer, always. Reviewer and disprover when the profile allows. |
| Codex | `codex exec` | Reviewer, disprover, and fix confirmer. |
| GitHub Copilot | `copilot -p`, with automatic model selection | Reviewer. Disprover of Codex findings in `offload`. Pull request reviewer after the push, when the run requests a Copilot review. |

A run has four roles: `reviewer` (one or more vendors), `disprover`,
`confirmer`, and `fixer`. By default, the disprover and the confirmer come
from a vendor other than the one that did the work.

## Profiles

A profile sets how much of the review Claude does. You pick one when a run
starts, and you can switch it during the run. The scheduler reads the
profile at the start of each round.

| Profile | Claude's share | Use it when |
|---|---|---|
| `offload` (default) | Fixes only. Codex and Copilot review and disprove each other's findings. | You want to keep your Claude usage for other work. |
| `balanced` | Reviews rounds 1 and 2, then fixes only. | You want a strong first pass. |
| `fast` | Reviews every round next to Codex, with focus-area reviewers on major groups, and disproves Codex findings. | You want the fewest rounds and the least time. |

To switch the profile of a running run, use the **Profile** control in the
run view, or run `aio review profile RUN_ID PROFILE`. A profile switch applies
from the next round. To move a role to another vendor, run
`aio review assign RUN_ID ROLE VENDOR`. An assignment applies at once to every
call of that role that hasn't started, including one waiting out a ceiling. A
later assignment of the same role replaces an earlier one, and a continuation
of a review stays with the vendor that holds its session.

### Choose roles when a run starts

To start a run with other vendors than the profile gives, change the roles
in the **Profile and roles** section of the run launcher. The role table
starts from the selected profile's round 1 roles and follows the profile
when you switch it, until you change a role. After that, a profile switch
keeps your changes; to drop them, click **Reset to profile defaults**. The
`reviewer` row takes one or more vendors, and every other row takes one.

From a terminal, pass `--role` to `aio review start` once for each role:

```bash
aio review start --box BOX_ID --role reviewer=codex,copilot --role confirmer=copilot
```

Replace `BOX_ID` with the box whose branch you want to review.

A run request carries only the roles you changed, in its `roles` field. Those roles hold from round 1, like roles you
assign with `aio review assign`; the roles you leave alone follow the
profile from round to round. The engine refuses a role for a vendor with no
adapter in the container, and the request schema refuses more than one
vendor for any role but `reviewer`. Switching the profile of the running
run drops the starting roles and every assigned role, and the run takes the
new profile's roles from the next round.

### Run on one vendor

To make every agent call of a run on one vendor, such as to measure
Claude on its own, pass `--vendor VENDOR` to the start command, where
`VENDOR` is `claude`, `codex`, or `copilot`:

```bash
aio review start --box BOX_ID --vendor claude

```

Replace `BOX_ID` with the box whose branch you want to review. From a box
session, pass the same option to `aio-box-review start` or
`aio-drive review start` (see [Drive other projects](box-drive.md)). In a
run request, set the `singleVendor` field.

A single-vendor run does the following:

- It gives every role, `reviewer`, `disprover`, `confirmer`, and `fixer`, to
  the vendor, and turns off the cross-vendor rule, so a fresh agent on the
  same vendor checks each finding and each fix. A profile switch keeps the
  roles on the vendor.
- It makes the pattern sweep, the P3 triage, and the root-cause call on the
  vendor.
- It never moves a call to another vendor: not after a limit, not after a
  safety refusal, and not when the server redirects a call off a usage
  ceiling. A limit pauses the run until the vendor resets, or stops it with
  a `ceiling` decision.
- It skips the post-push Copilot review unless the vendor is `copilot`.

The engine refuses a role, an assignment, or a retry with
**Finish with Claude** that names another vendor, and a vendor with no
adapter in the container. The `aio review status RUN_ID` command and the
run view show the vendor. The `aio review start` command refuses
`--vendor` for a server that predates the option, which would drop it.

A build sets the option on its review run when its plan sets
`singleVendor`. See [Planning](build-pipeline/planning.md).

## Model tiers

A tier sets how strong a model each call uses. The profile picks the vendors;
the tier picks the model on each vendor. In **Auto**, the default, code in the
engine chooses the tier for each group and role, with no model call. To fix
one tier for a whole run, use the **Model tier** section of the run launcher,
or pass `--tier` to `aio review start`:

```bash
aio review start --box BOX_ID --tier medium
```

Replace `BOX_ID` with the box whose branch you want to review. The values are
`auto`, `small`, `medium`, and `large`.

### How a group gets its tier

Each changed file asks for a tier, and the group takes the strongest. The
first row that matches a file decides:

| Signal | Tier |
|---|---|
| A `tierPaths` rule in the policy file matches | The rule's tier |
| A risk path matches | Large |
| A lockfile that adds a dependency source on a new host | Medium |
| A documentation file or a lockfile, by path | Small, whatever the size |
| An exported API changes, and a changed symbol appears in 3 or more other files | Large |
| A schema changes | Large |
| A changed symbol appears in 10 or more other files | Large |
| The changed code involves concurrency, migrations, or parsing | Large |
| Any other code | Medium |

A renamed file also keeps what its old path asks for: a `tierPaths` rule, a risk
path, or a schema path. The old path can only raise the file's tier.

Changed symbols come from `git diff -W` and per-language patterns for
TypeScript, JavaScript, Python, Go, Java, C, C++, and shell. Other languages
skip this signal. `git grep -l -w` counts the files at the tip that hold each
symbol. The count leaves out the file itself, its tests, documentation,
lockfiles, build output, and data files, and it skips names under four
characters and common words. The counts of one round have a 15-second limit;
after that, the other signals decide, an exported change stays large, and the
reason says so. These signals only raise a tier.

### How a role changes the tier

| Role | Tier |
|---|---|
| Reviewer | The group's tier |
| Disprover, confirmer | One tier up, at medium or above |
| Fixer | The group's tier, at medium or above |
| Sweeper | The group's tier, at medium at most |

At the `standard` depth, none of these moves up apply: a call takes its group's
tier, a fixer stays at medium or above, a confirmer takes the built-in large model even when `tierModels` lowers that tier, a sweeper stays at medium or
below, and a disprover on a docs-only group can use the small tier. A malformed
answer still retries one tier up.

A call moves one more tier up when its files have findings that persist from
an earlier round, and when the retry follows a malformed answer. A fixed tier
turns off these moves and applies to every role, except that disprovers,
confirmers, and fixers stay at medium or above.

Code never runs below medium. A fixed `small` tier or a `tierPaths` rule gives
a group that holds code the medium tier. Only files that are documentation or
lockfiles by path can get the small tier: Markdown, reStructuredText, and
AsciiDoc files, `README` and `LICENSE` style names, and known lockfiles. A
comment or formatting change in a code file counts as code. So do MDX files,
other text files, and Markdown that instructs an agent, such as `CLAUDE.md`,
`AGENTS.md`, `SKILL.md`, `*.prompt.md`, and files under `prompts`, `skills`,
`.claude`, or `.github` folders. A file renamed from code to a documentation
name also counts as code. A lockfile stays small for a version bump, but
goes to medium when its diff adds a URL on a host that no removed line names
and that isn't a common package registry, because that can move a dependency
to another source. To review lockfiles more closely, add them to `riskPaths`
or `tierPaths` in the policy file.

The run view lists each group's tier and reason. Each `agent.started` event
carries the call's tier and reason, and the engine logs each choice.

### Tier mappings

The built-in mappings are the following:

| Vendor | Small | Medium | Large |
|---|---|---|---|
| Claude | `claude-haiku-5-5` | `claude-sonnet-5-5` | `claude-opus-5-5` |
| Codex | `gpt-6-luna` | `gpt-6.1-terra` | `gpt-6.1-sol` |

GitHub Copilot has no mapping and keeps its automatic model selection
(`--model auto`). To change a mapping, set `tierModels` in the
[policy file](policy.md).

### Use Astra and Sol for Codex

To run a review's Codex calls on stronger models, pass `--codex-astra` to
the start command:

```bash
aio review start --box BOX_ID --codex-astra

```

Replace `BOX_ID` with the box whose branch you want to review. The option
moves the two upper Codex tiers up by one model:

| Tier | Standard | With `--codex-astra` |
|---|---|---|
| Small | `gpt-6-luna` | `gpt-6-luna` |
| Medium | `gpt-6.1-terra` | `gpt-6.1-sol` |
| Large | `gpt-6.1-sol` | `gpt-6.3-astra` |

The option changes only Codex calls, and only in the run that you start. It
wins over the policy file's `tierModels` for the medium and large Codex
tiers. A resumed run keeps it. In the Review app, select **Use Astra and Sol
for Codex, in place of Sol and Terra** in the launcher. From a box session,
pass the option to `aio-box-review start` or `aio-drive review start`. In a
run request, set the `codexAstra` field. The `aio review start` command and
the launcher refuse the option for a server that predates it.

A build uses these models for its seats and its review run when its plan sets
`codexAstra`. See [Planning](build-pipeline/planning.md).

### Blocked models

Review runs never use a Claude model whose name contains `fable`, or a Codex
model whose name contains `astra`, in any letter case, unless the run sets
[`--codex-astra`](#use-astra-and-sol-for-codex). That option lifts the block
for Codex models with `astra` in the name, in that run only. The
`BLOCKED_REVIEW_MODELS` list in `packages/contracts/src/tiers.ts` holds these
names. The engine enforces the rule in the following places:

- The policy schema refuses a blocked name in `tierModels`, with an error that
  names the model.
- The engine refuses a blocked name in its per-vendor model setting.
- Each call checks its model before it starts, and the adapter bridge checks
  again before it runs a CLI.
- A Claude or Codex call with no other model passes `claude-opus-5-5` or
  `gpt-6.1-sol`, so it never falls through to the CLI's default.
- After a call, the run fails if the CLI reports a blocked model. This backstop
  catches an alias that resolves to a blocked model. For Codex, the report
  comes from the session's rollout file.

GitHub Copilot has no block list of its own, and the rule doesn't cover its
automatic selection. Copilot serves other vendors' models, so the policy schema
and the per-call checks refuse a Copilot model name that contains any blocked
text.

## Accounts

Each model call of a run uses its vendor's default
account: the engine sets `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or
`COPILOT_HOME` to the account folder that the server names in the
read-only `/run/aio-config/account-dirs.json` file. A change of default applies
from the next call that starts a session, within what the container mounts.
Host vendor folders aren't mounted. For more information, see
[Accounts](accounts.md).

### Choose a run's accounts

To run a review under an account other than a vendor's default, such as a
work account, name the account when the run starts. Pass `--account
VENDOR=NAME` to `aio review start`, once for each vendor you choose:

```bash
aio review start --box BOX_ID --account claude=work --account codex=work

```

Replace the following:

- `BOX_ID`: the box whose branch the run reviews.

`VENDOR/NAME`, such as `claude/work`, works too. In the Review app, choose
an account in the **Accounts** section of the launcher; each vendor's
default account is selected, and a vendor you leave on its default keeps
following the default as before.

Every call of the run on that vendor uses the account: reviewers,
continuations, disprovers, the confirmer, the fixer, the sweep, and calls
that a usage limit moves from another vendor. A resumed run keeps its
accounts, and a continued session stays in the account folder that holds
it. Usage samples carry the account's id, such as `claude/work`, and the
server checks each lease against that account's ceiling, not the ceilings
of the vendor's other accounts. An engine sends each reading as the CLI
reports it, so the server sees usage climb during a long call, and drops a
reading that repeats the last one for its window. The server records each
sample with its own configured ceiling, which the usage chart shows. The run view and the coverage statement
name the accounts a run asked for.

Before the run starts, the server checks each account it names:

- The host must use account folders (`aio accounts mode accounts`).
- The account must exist. `aio accounts list` lists them.
- The account must be signed in. For an account recorded as signed out,
  the server asks the vendor's CLI again first. To sign one in, run the
  command that `aio accounts login VENDOR/NAME` prints, then
  `aio accounts check VENDOR/NAME`.
- A Claude account needs a `sessions` mount in the project container, which
  a container gets only for the accounts that exist when it starts. For an
  account added later, restart the container with
  `aio project restart PROJECT_ID` when no box is running.

The engine takes a named account's folder only from the server's list in
`account-dirs.json`, never from the request, and fails a call whose account
isn't listed instead of falling back to the default. The option needs a
server that lists the `runs.accounts.v1` capability; `aio review start`
refuses `--account` for an older one.

## Review isolation

Review roles run the code under review: its tests and package scripts, a
disprover's reproduction scripts, and any command that a prompt in the code
talks an agent into. To keep that code away from the project's secrets and
sign-ins, review roles run as a second user in the project container, the
review user `aio-review`, which can't reach the secrets broker, the engine
token, the account folders, or the box sessions. For why it works this way,
see ADR 0010 in `docs/adr/`.

### What runs as whom

The following table shows which user each part of a run runs as when the
run's review roles run as the review user:

| Part | User | Why |
| :--- | :--- | :--- |
| Reviewers, disprovers, the confirmer, the sweep, clustering, and other read-only calls | Review user | They read the code and can run it. |
| Disprover scratch folders, script reruns, and `setup` commands of the verify stage | Review user | They run untrusted scripts, on the review volume. |
| Fixers and other calls that write the checkout | Container user | The review user can't write the checkout. |
| The test and lint gate | Container user | It runs in the checkout that the fixer writes. |
| Calls with the team chat bus, and confined calls | Container user | The bus refuses another uid, and a confined call keeps its tool lists. |
| Codex review roles | Review user, or Claude as the review user | A Codex call that can't run as the review user moves to Claude. |
| Copilot review roles | Claude as the review user | Copilot has no path that runs as the review user. |

When a role moves to Claude, the run records the move with the reason
`isolation` in its state and in its `role.reassigned` event, and the
coverage statement lists it.

### The reviewIsolation setting

The `reviewIsolation` setting decides whether a run's review roles run as
the review user. It holds one of the following values:

- **`auto`**: the default. Review roles run as the review user when the
  image has the review launcher. On an image without it, such as one built
  before the review user, they run as the container user, and the coverage
  statement warns about it.
- **`required`**: review roles run as the review user, or the run doesn't
  start. A run that can't isolate fails to start with the reason and the
  fix.
- **`off`**: review roles run as the container user, as before the review
  user. The engine doesn't probe the launcher, run its `reap` mode, or
  sweep the review volume at startup.

In `auto` and `required`, a launcher that refuses the call, or that belongs
to another engine build, refuses the run: on an image that has the review
user, a review role never falls back to the container user. A run reads
the setting once, at its start, and records the result as its `isolation`
field: the mode, the user its review roles run as, and the reason. A run
keeps that user when it resumes, after an engine restart too. A run from
before the setting has no record and ran as the container user.

To see the setting, run the following command:

```bash
aio review isolation

```

To change it, run the following command:

```bash
aio review isolation MODE

```

Replace `MODE` with `auto`, `required`, or `off`. The setting is global, the
server hands it to every project's engine, and the next run of each project
follows it. There's no override per run.

An engine that runs beside another in the same container, such as a
benchmark engine, must start with `AIO_REVIEW_ISOLATION=off` in its
environment. The launcher's `reap` mode, which the engine runs at startup,
kills every process of the review user, including the other engine's
calls. The variable takes `auto`, `required`, or `off`, and overrides the
setting for every run of that engine.

### Check review isolation

To see the setting and whether each project's engine can run review roles
as the review user, run `aio doctor`:

```bash
aio doctor

```

The **review isolation** row shows the setting. Each **review launcher
PROJECT_ID** row shows one engine's launcher probe under that setting:

- **`ok`**: review roles run as `aio-review`.
- **`warn`**: review roles run as the container user, because the setting
  is `off`, the engine runs with `AIO_REVIEW_ISOLATION=off`, or the image
  has no launcher under `auto`.
- **`fail`**: the next run refuses to start, because the launcher refuses
  or belongs to another engine build, or the image has no launcher under
  `required`. Rebuild the `aio-agent` image with `scripts/build-image.sh`
  and restart the project's container.

The **Review isolation** line of `aio review status RUN_ID` shows the user
that the run's review roles ran as. The Review app shows the same user as
a badge next to the run's status, with a warning for the container user.
Replace `RUN_ID` with the run's ID.

For a checklist that checks the review user after an install, see
`docs/review-isolation-checklist.md`.

## Usage ceilings

Usage belongs to an account, not a container, so the server keeps one
ceiling per vendor across every project. Before each model call, the engine
asks the server for a lease. The server grants it, moves the role to another
vendor, or tells the run to pause until the vendor's window resets.

The default ceilings are the following:

| Vendor | Ceiling |
|---|---|
| Claude | 60% of the 5-hour window |
| Codex | 70% of the 5-hour window |
| Copilot | $70 per month |

When a vendor passes its ceiling, the server moves its pending review and
disprove roles to the next vendor that can take them. Codex and Copilot can
review and disprove, Claude can review and disprove, and only Codex confirms.
The fixer stays with its vendor: when that vendor passes its ceiling, the run
pauses until the window resets and notifies you. You can change the ceilings
in the settings, and override them per project.

Only the calls of a build that the server knows as live skip the ceilings: a
build in the server's records, in the same project, that hasn't finished,
failed, or been cancelled. A run whose request names any other build ID is a
plain run, and the ceilings apply to it. Every run's calls reach the server's
usage records, including a run that names an unknown build.

### Automatic resume after a usage reset

When a run waits for a vendor's usage window to reset, it goes on by itself
at the reset. A run with no live owner does so once at most. A live owner is
one of the following:

- The box the run belongs to, while the box's session runs in the container.
- The build that started the run, while the build hasn't ended.

At its second wait for a reset, a run with no live owner stops at a `ceiling`
decision instead and waits for you. When you resume the run, answer a
decision, or retry the run, it can go on by itself once more. A rate limit
that blocks a vendor for 15 minutes isn't a usage-window wait, and doesn't
count.

### When a vendor reports a limit

A vendor's CLI can report a usage or rate limit that the ceilings didn't
predict, such as a monthly quota. A limit never fails a run. The engine
remembers the vendor for the rest of the run, sends it no more calls, and tells
the server not to move calls to it. Calls already under way can still report
the same limit, so a vendor gets at most one call per parallel worker, not one
per finding.

The engine then acts in the following order:

1. It moves the call to another vendor that can take the role. The cross-vendor
   rule holds: a disprover is never the finding's reporter, and a confirmer is
   never the fixer. The fixer and a reviewer's continuation never move.
1. With no such vendor, and a reset time for the vendor or any other candidate,
   the run pauses until the earliest reset. The server's ceiling answer can also
   set this time.
1. With no reset time known, such as for a monthly quota message, the run stops
   with a `ceiling` decision. To go on, assign the role to another vendor or fix
   the vendor's quota, then resume.

A build's review run skips the first step for a limit with a reset time and
waits for the reset, like every build call. It moves a call only off a quota
with no reset time.

A stand-alone review run, one that no build started, needs no such
exception: it takes the first step for every limit, a quota with no reset
time included, so it waits for you only when no other vendor can take the
role. A build's review run reaches the same `ceiling` decision in that case.

A rate limit with no reset time blocks its vendor for 15 minutes. When you
resume or retry a run, the engine forgets the limits it remembers, and when you
assign a role to a vendor, it forgets that vendor's limit. If the vendor is
still at its limit, its next call reports that, and the steps start again.

### Clear a stale usage block

A stored sample counts until its reset time. If you buy a reset, the sample
still says the vendor is over its ceiling, and a blocked vendor gets no call
that could report the new figure. To clear the block, select **Clear block**
in the **Model usage** panel, or run the following command:

```bash
aio review clear-usage VENDOR

```

Replace `VENDOR` with `claude`, `codex`, or `copilot`. To clear one account,
add `--account VENDOR/NAME`. The command also clears a block that comes from a
project's ceiling override. The **Model usage** panel compares against the
global ceilings, so it shows **Clear block** only for a block at the global
ceiling. The vendor's next real sample replaces the cleared reading. A run waiting on the ceiling asks the server again every minute, so it
continues on its own. A run waiting after the vendor's CLI reported a limit
keeps waiting for the reported reset time, or for a decision, until you resume
it:

```bash
aio review resume RUN_ID

```

Replace `RUN_ID` with the run's ID.

To see each vendor's usage, ceiling, and reset time, open the usage view or
run `aio review usage`.

The **Model usage** panel on the **Usage** tab of the Boxes app shows one line
for each window that a vendor's CLI reports:

- **Claude**: the 5-hour block and the weekly window.
- **Codex**: the 5-hour block and the weekly window.
- **GitHub Copilot**: none. The output that the engine reads has no usage windows.

No vendor reports a monthly window through its CLI. A monthly line appears only
when a stored sample has that window.

The engine records samples from every review call that reports them, including
calls that fail or hit a limit, so a figure can be older than your last call
only when that call reported nothing. Each line shows the age of its sample.
After a window's reset time passes, its line shows **No recent data** instead
of a percentage, until a later call records a sample. `aio review usage` lists
the same windows, and shows `reset` for a window whose reset time has passed.

## Run budget

A run can carry a budget, so an unattended run or a measurement can't spend
more than you allow. A budget has one or more of the following limits:

- **Weighted tokens:** each call's tokens weighted by kind, as the usage
  estimate weights them. A cache read counts at its discounted weight, a
  tenth of a fresh input token.
- **Calls:** agent calls, retries included.
- **Minutes:** the time since the run started, waits included.

Before each agent call, the engine compares what the run spent with its
budget. At a limit, the run stops at a decision of kind `budget`. It keeps
the findings it has, and calls already under way finish. To start a run with
a budget and end it after the find stage of round 1, run the following
command:

```bash
aio review start --box BOX_ID --read-only \
    --budget-tokens 2000000 --budget-calls 150 --budget-minutes 120 \
    --stop-after find

```

Replace `BOX_ID` with the ID of the box whose branch the run reviews.

The `aio-box-review start` and `aio-drive review start` commands take the
same `--budget-tokens`, `--budget-calls`, `--budget-minutes`, and
`--stop-after` options. In the server API, the `runs.create` request takes
them as the `budget` field, with `weightedTokens`, `calls`, and `minutes`,
and the `stopAfter` field.

### Verify projection

The find stage decides how much verification costs: each cluster of
candidate findings needs one disprover call. After the find stage, a run with
a budget runs the [cluster step](#cluster-step) and projects the verify
stage's cost from the number of clusters, at one call per cluster. It prices
each call at the run's own average weighted tokens per call: its settled
disprover calls, or with none yet, its reviewer calls. Only a run that
measured no call uses a starting figure of 30,000 weighted tokens per call.
When what the run spent plus the projection passes the budget, the run stops
at a `budget` decision before it verifies anything. The decision's message
names the candidates, the clusters, the figure per call, and whether the run
measured it. In the decision, `projected.candidates` holds the candidate
count and `projected.calls` the cluster count.

### Answer a budget decision

The run view in **AI Orchestrator Review** shows a `budget` decision's spend
against each limit, and after a verify projection, what verifying the
candidates adds. To raise the budget and go on, enter a higher value for one
or more limits and click **Raise the budget and resume**. A limit you leave
empty keeps its value.

From a terminal, answer the decision with the limits that replace the run's.
Run the following command:

```bash
aio review decide RUN_ID resume --budget-tokens 5000000

```

Replace `RUN_ID` with the ID of the run.

The run refuses a resume that leaves it at a limit it already reached. After
a verify projection, you can resume without raising the budget: the run
verifies clusters in rank order until the budget ends, so the clusters it
leaves pending are the least important ones. To end the run with its findings, answer
`cancel`.

### Stop after a stage

The `--stop-after` option ends a run cleanly after a stage of round 1, with
the stop reason `stopped_after_stage`:

- `find`: the run reviews, merges the candidates into pending findings, and
  ends without verifying them. The merge makes no agent calls.
- `verify`: the run verifies the candidates and ends before the sweep and
  the fix stage.

The post-push pipeline doesn't take the option.

## Usage watcher

Beside the ceilings, an account-wide usage watcher covers builds and
stand-alone review runs. It only alerts: nothing pauses because of it. Each
alert appears in the **Usage alerts** list of both apps and as a desktop
notification from the Boxes app. No alert goes into a box's session, so the
Project manager never sees one. To pause a build after an alert, tell its
Project manager.

The watcher checks each vendor account's 5-hour and 7-day windows with two
rules, and each build with a third:

- **Ceiling alert:** the window's usage is at or past `ceilingAt`, and the
  burn rate over the last hour reaches the whole window before it resets. A
  window at 100% always counts.
- **Jump alert:** the window's usage rose by more than `jump` since the
  lowest reading of the last `jumpMinutes` minutes.
- **Build estimate alert:** a build's tokens in pass `buildEstimateFactor`
  times the high end of its plan's usage estimate. The count covers the
  build's agent calls and review runs, with each resumed session counted
  once, and leaves out the Project manager's session, as the estimate does.
  Each build gets this alert once.

Each window rule alerts at most once for each account and window until the
window resets, a server restart included. It alerts again in the same
window only when usage rises past the rule's next level: the limit itself
for the ceiling alert, and another `jump` above the last alert's usage for
the jump alert. Shares are fractions from 0 to 1, so `0.9` means 90%. The
default thresholds are the following:

| Setting | 5-hour window | 7-day window |
|---|---|---|
| `ceilingAt` | `0.9` | `0.9` |
| `jump` | `0.3` | `0.1` |
| `jumpMinutes` | `15` | `60` |

The default `buildEstimateFactor` is `3`.

The defaults leave room for a normal build. A build with several seats at
work can spend 15% to 25% of a 5-hour window in 10 minutes, so the jump
alert waits for 30% in 15 minutes, a pace that empties the window in under
an hour. On the 7-day window, 10% in an hour empties the week in 10 hours.
Measured builds of one size and task count vary by about a third either
way, so a build past three times its high estimate means something went
wrong, not that the estimate was off.

To change the thresholds, send the `usageWatch` setting. A patch changes
only the fields it names. For example, the following command sets the 7-day
ceiling alert to 95% and the build estimate factor to 4:

```bash
curl --cacert ~/.ai-orchestrator/server.crt \
    -H "Authorization: Bearer $(cat ~/.ai-orchestrator/server.token)" \
    -H "Content-Type: application/json" \
    -X PATCH -d '{"usageWatch": {"7d": {"ceilingAt": 0.95}, "buildEstimateFactor": 4}}' \
    https://127.0.0.1:21400/api/v1/settings

```

To go back to the defaults, send `{"usageWatch": null}`. The server stores
the thresholds in the `~/.ai-orchestrator/config.json` file.

## Review range

A run reviews the changes between a base and a tip:

- **Base**: a branch, tag, or commit. Default: `origin/main`. With `pr`, the
  base is the open pull request's base branch. The run pins the base to a
  commit when it starts.
- **Tip**: the branch to review and fix. Default: the checked-out branch.
  Each round reviews the tip as it stands after the previous round's fixes.
- **Merge base**: by default, the diff starts at the merge base, as
  `git diff BASE...TIP` does, so changes that landed on the base after you
  branched stay out. **Exact base** diffs against the base commit itself.
- **Read-only**: reviews without fixing. Use it with a commit as the tip.
- **Uncommitted changes**: a run refuses a dirty working tree unless you
  turn on **Include uncommitted changes**.

### Choose the repository

In the Review app's run launcher, the **Repository** list starts with the
project root, the worktrees in its `.worktrees` folder, and the Git
repositories nested up to four folder levels below the root, such as
`repos/app`. Each entry shows its path from the project root, its branch, and
whether it has uncommitted changes.

To review a repository or worktree that the list doesn't show, follow these
steps:

1. Click **Browse...**, and in the folder dialog, select a folder inside the
   project root. The dialog opens at the project root.
1. In the **Repository** list, select the repository or worktree. The list
   shows the following:
   - The chosen folder itself, when it's a repository. The launcher selects
     it.
   - The repositories up to four folder levels below the chosen folder.
   - Every worktree of each of those repositories, from `git worktree list`,
     wherever the worktree lives, including outside the project root.

To return to the starting list, click **Show the default list**.

The folder walk skips hidden folders, symbolic links, and dependency and build
folders such as `node_modules` and `dist`. The engine refuses a folder outside
the project root.

A run on a nested repository uses that repository's own `.aio/policy.yaml`
file when it has one, and the project's policy file otherwise. **Preview
groups** and the run's page show the file as **Policy file**. To edit the
selected repository's policy, click **Edit this repository's policy**. For
more information, see [Policy file](policy.md#location).

When the app runs outside Electron, or the project is on another machine or
reached through a hub, the folder dialog can't see the project's folders. In
that case, the launcher shows a **Folder** field instead of **Browse...**:
enter the folder as a path from the project root, such as `repos`, or as an
absolute path in the project's container, and then press Enter or click
**List repositories**.

### Fix confirmed bugs regardless of origin

The fixer repairs confirmed findings whether the change introduced them or they
already exist at the base. The `introduced` field records origin information;
it doesn't close a finding or remove it from the fix list. Severity floors,
nits, and findings you decline keep their usual behavior.

When the verifier reproduces a flaw at the base, the finding stays `confirmed`
with `introduced: false`. The Findings screen and exports show **Already in the
base**. A verifier's code-reading answer can set the same label. The engine
keeps reproduction at the base and doesn't override the label with file,
symbol, blame, or word-matching checks.

When you resume a run saved with the retired `pre-existing` verdict, a state
adaptation reopens each affected finding as `confirmed` with `introduced: false`.
The verdict trail retains the retired verdict. A later candidate for the same
bug merges into the reopened finding.

### Review the whole project

To review what ships at a tip instead of a change, select **Whole project** in
the launcher, or pass `--whole-project` to the `aio review start` command:

```bash
aio review start --box BOX_ID --whole-project --read-only --tip origin/main

```

Replace `BOX_ID` with the box to review. The tip works as usual, and a read-only
run can take a remote branch or a commit. The launcher selects read-only when you
choose the scope, and you can clear it to allow fixes. A whole-project run can't
use the post-push pipeline.

A whole-project run behaves differently in the following ways:

- **Base**: the engine ignores the base and diffs from a commit of Git's empty
  tree. The commit has fixed names and dates, so it needs no Git identity and
  always has the same SHA. No branch or tag points at it. If a garbage collection
  removes it, the engine recreates it when the run resumes or opens a round.
- **Findings**: whether a finding is new is unknown, so the engine records
  `introduced` as `null`, and the Findings screen and exports show "Unknown".
  The engine makes no base checkout and runs reproduction scripts at the tip only.
- **Rounds**: round 1 reviews the project, in file groups only, and later rounds
  review only the fixer's diff, at both depths. Copilot takes groups instead of a
  whole-diff call, and a sweep searches the checkout instead of reading a diff.
- **Tiers**: at the `thorough` depth, `auto` skips the function diff and reference
  counts in round 1, because every symbol changed.
- **Exclusions**: the built-in list applies, as the next section describes.

### Exclude paths

Excluded files never join a group, at any scope. A file is excluded when it
matches one of the following lists:

- The `excludePaths` globs in the [policy file](policy.md).
- The globs for the run: **Exclude paths** in the launcher, or `--exclude` on the
  `aio review start` command.
- In a whole-project run only, the built-in list: lockfiles, `*.min.js`, `*.min.css`,
  `*.map`, `*.pb.go`, `*_pb2.py`, `*.generated.*`, and anything under a `dist`,
  `vendor`, `node_modules`, `third_party`, or `__generated__` folder.

The preview shows the number of excluded files. Expand **Excluded files** to see
each file and the list that excludes it, for up to 1,000 files.

## Pre-push stages

Each round of a pre-push run goes through the following stages. The list
describes the `full` shape of the `thorough` [depth](#depth); the `lean` shape
and the `standard` depth change some of them, as the depth table shows.

1. **Preflight**: resolves the range and records a baseline run of the
   repository's tests and lint commands from the policy file.
1. **Group**: groups each changed file with its tests and docs and classifies
   each group as major or minor by size. A file that matches a risk path in
   the policy file makes its group major. A group larger than the policy's
   size limit splits.
1. **Find**: runs fresh, read-only reviewers in parallel. Each reviewer gets
   the findings already fixed or disproved, must give a verdict for every
   diff hunk, and continues in the same session until it finds nothing new.
   A reviewer whose first pass found no product bug at P3 or above doesn't
   continue, and a group of only tests, config, or docs gets one focused
   question. See [Yield rules](#yield-rules).
   Reviewers, disprovers, confirmers, and sweepers read a checkout of the
   tip that the engine owns, not your checkout, so you can keep working
   while they run. A run can add flow reviewers to the first round: each
   reads one feature flow's files, and the task list names it
   `Review flow M1`. When the group stage finds shared state that two or
   more changed files write, it derives a flow reviewer for it. See
   [Flow reviewers](#flow-reviewers).
1. **Merge**: removes duplicate findings, and records the overlap rate
   between reviewers. Two findings are duplicates when they have the same
   fingerprint, or when their lines overlap or sit within 3 lines of each
   other in the same commit and their titles or failure cases share at least
   half their words.
1. **Verify**: a disprover from another vendor tries to disprove each
   finding, with a reproduction script where it can, and checks whether the
   flaw already exists at the base. The engine reruns each script in a
   throwaway checkout of the tip and of the base that has the project's
   dependencies, and stops it when you cancel the run. For more information,
   see [Executed verification](#executed-verification). Verification works
   as follows:
   - **Cluster step**: before any call, the engine groups the reports of
     one flaw into a cluster, and a disprover checks only the cluster's
     representative, most important cluster first. See
     [Cluster step](#cluster-step).
   - **Related findings**: each disprover call lists the other findings
     within 20 lines in the same file, with their verdicts, and must give a
     finding that describes the same flaw the same verdict, or say what
     differs.
   - **Trust**: a disproof that rests on a trusted caller, a trusted machine,
     or an internal-only network needs evidence in the code of how the
     credential is issued and scoped. Without it, the finding stays pending.
   - **Severity**: reviewers describe each finding with structured fields,
     and a table in code computes the label. A disprover changes a field
     only with a reason. For more information, see [Severity](#severity).
   - **Intent**: reviewers and disprovers rank the run's statement of
     intent above the change's own tests and comments. A conflict between
     them becomes an intent question for a person. For more information,
     see [Intent](#intent).
1. **Sweep**: turns each product bug at P3 or above that the round
   confirmed into a pattern, and searches the whole diff for other
   instances. See [Yield rules](#yield-rules). A cluster member that
   reports the same flaw as its representative isn't a pattern of its
   own: the sweep searches for the representative once and lists the
   member's location as an instance it already knows. When the diff is
   too large for one prompt, the sweep works area by area: each pattern
   takes the largest folder around its file whose part of the diff fits in
   the prompt, and an area inside another pattern's area joins it when that
   outer area fits too. Each call reads its area's diff inline instead of
   paging through the whole diff from a file. Instances outside the area
   still count: the call greps the checkout for them and reads the whole
   diff, from a file, only for the files that grep points to. On one large
   review, this cut a sweep call's input tokens by about a third without
   losing instances in other folders. When even a pattern's own folder
   doesn't fit, its call reads that folder's diff from a file. A sweeper given many patterns at once searches for only a few,
   so the sweep splits each area's patterns into batches of at most four,
   most severe first and then by finding ID, with sizes that differ by one
   at most: 9 patterns make 3 batches of 3. Each batch gets its own sweeper
   call, and the calls run side by side, up to the run's concurrency. One
   batch's call has the key `sweep`; with more, each key is `sweep-`
   followed by a hash of the batch's area and patterns, so a resumed stage
   replays a saved answer only for the same batch. The findings of every
   batch merge together, so an instance that two batches report becomes
   one finding. The sweep leaves out the nits that sweepers report. When a
   batch's call fails, the other
   batches' findings stand, and a notice names the patterns that the sweep
   didn't search for. When every call fails, the stage fails, and a resumed
   stage makes the calls again. In a run that triages P3 findings, the
   stage works in this order:
   1. A triage call reads the unchecked P3 findings and nits below the
      verification floor, so a P3 product bug that it selects is a pattern.
      See [P3 triage](#p3-triage).
   1. The sweep searches for the patterns.
   1. Disprovers check the sweep's findings at or above the floor.
   1. A second triage call reads the sweep's findings below the floor.
1. **Fix**: Claude fixes the confirmed findings on the tip branch and commits
   each batch.
1. **Gate**: reruns tests, type checks, and lint in your checkout, where the
   dependencies are. A regression against the baseline sends the round back
   to the fix stage with the failing output. A type check or lint command
   that already failed at the baseline regresses when it prints an output
   line the baseline didn't have, such as another file that Prettier
   reports, or a problem more often than the baseline did, so a fix commit
   that leaves a file unformatted goes back to the fixer. The comparison
   ignores line numbers and summary lines, such as Prettier's count of
   files, and reads each ESLint problem with its file. In a build's review run, the gate runs the build plan's commands.
   The gate never deletes files: untracked files that appear while
   it runs, such as build output, stay, and the engine log lists them. Add
   build output to `.gitignore`, or the next run refuses the dirty tree.
1. **Confirm**: a reviewer from a vendor other than the fixer checks the fix
   diff for incomplete fixes and regressions.

### Cluster step

Reviewers often report one flaw several times, in other words and at
slightly different lines, and the merge's word test misses most of these
reports. Before the verify stage makes any disprover call, the cluster step
groups the pending findings into clusters, so one disprover call checks each
flaw and its reports can't get different verdicts. The step works as follows:

- **Keys**: two findings join a cluster with no model call when they are in
  one file and one category, their lines sit within 5 lines of each other in
  the same commit, and their claims are alike. The engine compares claims by
  the words of the title and the failure case, and a word counts less the
  more of the run's findings use it, so the names of the project's entities
  count little. The merge's own duplicate test also links two findings.
- **Cluster call**: with 8 or more findings to place, one read-only call on a
  small model reads at most 80 findings' IDs, severities, locations, titles,
  and failure cases, and groups the reports of the same flaw, across files
  too. It reads no code. Findings whose claims look alike go to the same
  call. A failed call adds a run notice, and its findings keep the clusters
  that the keys give them.
- **Separate claims**: a finding of another category than its cluster's
  representative, or an imported pull request comment or check failure,
  stays in a cluster of its own.
- **Representative**: the most severe finding in the cluster, then the one
  with the most reports, then the lowest ID. Each member gets `duplicateOf`
  set to the representative's ID. A run notice lists every member and its
  representative.
- **Member verdicts**: the representative's disprover call lists the members
  and returns a verdict for each one in the same call. A member's evidence
  names that call's key, such as `verify-F-0001`. A member that the
  disprover says describes another flaw, or that it can't judge, leaves the
  cluster and gets a disprover call of its own, in rank order and under the
  budget. Only a member that the answer leaves out takes the representative's
  verdict, and its evidence says so. The plan records the key of the call
  that answered each representative, and the engine reads member verdicts
  from that saved call, so a resumed stage applies them too.
- **Member rules**: a member's verdict follows the same rules as the
  representative's. The members section of the prompt carries the
  [intent](#intent) ranking and the rule that the change's own tests and
  comments are never evidence of intent. A member can get `intent_question`
  with a `question`, which leaves it pending for a person and keeps it from
  taking the representative's verdict, and `severityChanges`, which apply
  only with a reason and go into its history.
- **Rank order**: representatives go to disprovers by the severity that
  their [severity fields](#severity) compute, then by the
  number of reports in the cluster, then by ID. When a budget ends the stage,
  the clusters left pending are the least important ones.
- **Floor**: a member below the [verification floor](#verification-floor)
  whose representative is at or above it takes the representative's verdict,
  and its `floorBypassReason` field says why. A cluster whose representative
  is below the floor is listed without a disprover call. At the `standard`
  depth, the P3 triage call reads only representatives, and when it selects
  a P3 representative, the members take its verdict, and their evidence names
  the representative. A representative that triage confirms as a nit sends
  no member to the fixer: its members stay pending and labeled.
- **Resume**: the stage saves its clusters in the round's
  `verify-batches.json` file before any disprover call, and a resumed stage
  keeps them. A stage that a run saved before the cluster step existed
  resumes with the duplicates it saved.

### Root-cause summary

To end a run with a short list of root causes, select **Group confirmed
findings by root cause** in the Review app launcher, pass `--root-causes` to
the `aio review start` command, or set `rootCauses` to `true` in the run
request. It is off by default. When the run finishes, one read-only call on a small
model reads the confirmed and fixed findings' IDs, severities, locations,
titles, and failure cases, and reads no code. The engine stores the answer as
`rootCauses` in the run state: each root cause with its finding IDs, in a
suggested fix order. Duplicates go under their primary's root cause. A failed
call adds a run notice and doesn't fail the run.

The root causes appear in these places:

- The `aio review status RUN_ID` command.
- The Findings screen, in a **Root causes** card above the list. Click a
  finding ID to open that finding.
- The findings exports. The JSON export has a top-level `rootCauses` field, and
  the Markdown and HTML exports have a **Root causes** section before the
  findings.

### Flow reviewers

A flow reviewer reads by feature flow instead of by file group. It reviews
the changed lines of its flow's files in the run's first round, beside the
file group reviewers, and its findings go through verification like any
other. A build's review run gets one flow reviewer for each milestone. For
more information, see [Build review](build-pipeline/design.md#build-review).

To add flow reviewers to a stand-alone run, write the flows to a JSON file and
pass the file to the `aio review start` command:

```bash
aio review start --box BOX_ID --flows FLOWS_FILE

```

Replace the following:

- `BOX_ID`: the ID of the box whose branch the run reviews
- `FLOWS_FILE`: the path of the JSON file on this machine

The file holds a list of flows. Each flow has the following fields:

- `id`: a short ID of letters, digits, hyphens, and underscores, such as
  `M1`. The task list names the reviewer `Review flow ID`.
- `title`: the flow's name, which the reviewer's prompt quotes.
- `files`: the flow's files, as repository paths or globs.
- `brief`: what the flow does and what to check, which the reviewer's prompt
  carries.

The following file adds one flow:

```json
[
  {
    "id": "M1",
    "title": "Sign-in",
    "files": ["src/auth/**", "test/auth.test.ts"],
    "brief": "Sign-in issues a session after a PIN check. Check that a locked account can't sign in."
  }
]

```

In a `runs.create` request to the server API, set the `flowReviews` field to
the same list. A flow that covers no changed file gets no reviewer.
Lockfiles and generated, vendored, and minified files stay out of a flow,
because the file group reviewers read them. When a flow's diff is too large
for one prompt, the flow reviewer reads it with `git diff` instead.

The `--flows` option needs a server that lists the `runs.flow-reviews.v1`
capability, because an older server drops the field and reviews without the
flows. The command refuses the option for such a server. A build run saved
at state version 2 or earlier keeps its flows in the `build` option's
`flowReviews` field. When the engine loads such a run, the version 3 state
adaptation moves the flows to the request's own `flowReviews` field, so the
run resumes with its flows. The server moves them the same way when it reads
its stored record of such a run. For more information, see
[Saved review run compatibility](run-state-compatibility.md).

### Derived flows

The bugs that matter most often sit between features: one feature reverts a
row that another feature changed after it, or one path skips a rule that
another keeps. To find them in every review, the engine derives flow
reviewers from shared state when it groups the run's first round. It makes no
model call and needs no build plan.

The engine reads each changed source file at the tip and finds the shared
state that the file writes or reads. Tests, docs, lockfiles, and generated
files don't count. The engine finds the following kinds of state:

- **Tables**: SQL statements in any language's strings, such as
  `INSERT INTO`, `UPDATE ... SET`, and `DELETE FROM`, and the Kysely, Knex,
  and Drizzle query builders.
- **Models**: Prisma, Mongoose, Django, and Active Record calls that create,
  update, or delete records.
- **Collections**: MongoDB `collection("NAME")` calls.
- **State modules**: a changed file whose path names state, such as a store,
  slice, context, session, or repository module. A file that imports a
  setter from it, such as `setFilter` or `reset_mode`, writes it. The import
  can use a relative path, a path alias such as `@/stores/filter` or
  `~/stores/filter`, or Python's parenthesized form over several lines.

Each entity that two or more changed files write gets one flow. The flow
holds the entity's writers, the changed file that defines it, such as the
migration with its `CREATE TABLE` statement, and the changed files that read
it. The flow's brief names the entities and lists each writer with what it
does, such as `deletes from occurrences`. The brief tells the reviewer to
find behavior that breaks when two features meet: an order of two writers'
operations that breaks a third's assumption, a writer that skips a
constraint the schema enforces, and a reader that shows a half-done state.

The engine ranks entities by how many changed files touch them. An entity
whose writers all sit in a higher-ranked flow joins that flow instead of
getting its own, so a set of tables that the same features change gets one
reviewer. A run derives at most 6 flows, and a flow holds at most 16 files,
writers first. A flow whose diff is too large for one prompt reads it with
`git diff`, like any flow.

The run records what it derived in its state's `derivedFlows` field, in the
`flows.json` file in the run directory, and in a `handoff` event from the
group stage to the find stage with the artifact `flows`. When the run finds
no shared state, or a cap leaves something out, the field's `notes` list
says so, and the run has no derived flows. The `aio review status RUN_ID`
command lists each derived flow and note. Replace `RUN_ID` with the ID of
the run. In the Review app, the run view's **Derived flows** card shows each
flow's ID, shared state, writers, and file count, and the notes.

A run derives flows when its request names no `flowReviews`. To control
derived flows, set the request's `deriveFlows` field:

- `false`: the run never derives flows. With `aio review start`, pass
  `--no-derive-flows`.
- `true`: the run derives flows beside the request's own flows. With
  `aio review start`, pass `--derive-flows` with `--flows`. The option needs
  a server that lists the `runs.derived-flows.v1` capability.

A build's review run with milestone flows sets `deriveFlows` to `true`,
because flows from shared state cross the milestones. A build plan whose
`review` field sets `flowReviews` to `false` sets `deriveFlows` to `false`.

## Yield rules

A deep review spends most of its tokens where it finds the least. In one
measured thorough run, groups of only tests, config, and docs took about half
of the group find and verify cost and produced no P2 finding, continuations
ran on most groups, and a sweep of more than 300 patterns, nits and test
gaps included, raised no finding above P3. The yield rules move that spend to where findings come from. Each
rule is on unless the run turns it off:

- **`lowYieldGroups`**: at the `thorough` depth, a group whose files are all
  tests, config, or docs gets one reviewer with one focused question for
  each kind of file in place of the full brief. In a `full` thorough run,
  that reviewer takes the medium tier at most, even in a run with a fixed
  tier; a `lean` run gives it the same tier as every other reviewer:
  - Tests: does each test check what it claims, and what product behavior
    does it leave unchecked? A weak test is a `test_gap`, and a product bug
    that it hides is a `product_bug` of its own. The question names four
    patterns to look for: a mock that supplies the result under test, a
    check of the status code alone, a snapshot updated to match the change,
    and an assertion or a test that the change removed or skipped.
  - Config and docs: is anything wrong that breaks building, running, or
    using the product?

  Config means files that set up building, testing, linting, and running,
  such as CI workflows, Dockerfiles, `package.json` files, lockfiles,
  `tsconfig.json` files, and tool configs such as a `vite.config.ts` file. A
  product module that reads config, such as a `src/config.ts` file, is code.
  A group with a file that the policy lists in `riskPaths` or `tierPaths`
  keeps the full review.
- **`continuations`**: a group or flow reviewer makes continuation calls only
  when its first pass, the first call and its ledger follow-ups, found a
  product bug at P3 or above. A finding without severity fields counts by
  its severity. The round's `find.json` file records each reviewer's
  `continuation` field with its call count, and with `skipped`, the reason,
  when the rule stopped it. Once continuations start, a reviewer stops after
  a pass that adds no finding above `nit` under the `checklist` template, or
  no P1 or P2 finding under `current`, and after `--continuation-cap` passes,
  3 by default at `thorough`.
- **`sweep`**: the sweep takes only the product bugs at P3 or above that the
  round confirmed as patterns, whatever the verification floor. A P3 finding
  that triage selected, or that a disprover lowered to P3, counts. Test
  gaps, maintainability and docs findings, and nits stay out. With none,
  the sweep makes no call, and the round's `sweep.json` file records
  `skipped` with the reason. With the rule off, the sweep takes every
  finding the round confirmed at or above the floor, and a P3 finding that
  triage selected, but not a nit that triage confirmed.
- **`batchVerify`**: at the `thorough` depth, a group's P3 and nit clusters
  share batched disprover calls, and P1 and P2 clusters keep a call each. A
  batch reads the shared code once, so it writes the prompt cache once
  instead of once per finding. For more information, see
  [Batched verification](#batched-verification).

The `standard` depth already reviews each group once, with no continuation,
and batches every disprover call, so only the `continuations` rule with a
`--continuation-cap` value and the `sweep` rule change a `standard` run.

To turn rules off for one run, set the request's `yieldRules` field, such as
`{ "continuations": false }`. With `aio review start`, pass
`--yield-rules-off` with a comma-separated list of rule names, or `all`:

```bash
aio review start --box BOX_ID --depth thorough --yield-rules-off continuations,sweep

```

Replace `BOX_ID` with the box whose branch you want to review. In the Review
app's run launcher, clear a rule's checkbox under **Yield rules**, or clear
**All yield rules** to turn every rule off. Turning a rule off needs no server
capability, because an engine without the rules runs as
if every rule were off.

To turn rules off for a build's review run, set `yieldRules` in the build
plan's `review` field:

```json
{ "review": { "yieldRules": { "lowYieldGroups": false } } }
```

A run saved before the rules, at state version 6 or earlier, resumes with
every rule off, so it keeps the reviews and calls it started with.

## Severity

Reviewers and disprovers don't choose a finding's severity. A reviewer
describes each finding with the following fields, and a table in the
`packages/contracts/src/severity.ts` file computes `P1`, `P2`, `P3`, or
`nit` from them:

- `impact`: what goes wrong. One of `stored_data_lost_or_corrupted`,
  `access_without_authorization`, `request_fails` (a 5xx status, a crash, a
  hang, or a stuck screen), `wrong_result`, `misleading_message`, or
  `no_user_effect`.
- `reach`: who can make it happen, and with what steps. One of
  `default_path`, `ordinary_sequence` (product actions that any allowed user
  can take), `unusual_input_or_timing`, or `operator_or_hostile_only`.
- `gain`: for `access_without_authorization` only, what the caller gets.
  One of `code_execution`, `data`, `state_change`, `runs_protected_code`, or
  `nothing`. An access finding without a gain counts as `nothing`.
- `kind`: `product_bug`, `test_gap`, `maintainability`, or `docs`.

Reach counts the steps that lead to the failure, not how often users take
them, so no field has a value for rare. A request that fails after a user
completes a chore, edits it, and presses Undo is `request_fails` with
`ordinary_sequence`, which is `P2`.

The following table gives the label of a `product_bug` by impact and reach:

| Impact | `default_path` | `ordinary_sequence` | `unusual_input_or_timing` | `operator_or_hostile_only` |
|---|---|---|---|---|
| `stored_data_lost_or_corrupted` | P1 | P1 | P2 | P3 |
| `request_fails` | P2 | P2 | P3 | P3 |
| `wrong_result` | P2 | P2 | P3 | P3 |
| `misleading_message` | P3 | P3 | nit | nit |
| `no_user_effect` | nit | nit | nit | nit |

A misleading message that only unusual input, timing, or an operator meets
is a `nit`. The precision audit of a deep review run measured such `P3`
findings as nits: for example, a partly typed number that shows "Enter N.",
or a validation error that comes before a conflict error.

The following table gives the label of an `access_without_authorization`
product bug by gain and reach:

| Gain | `default_path` | `ordinary_sequence` | `unusual_input_or_timing` | `operator_or_hostile_only` |
|---|---|---|---|---|
| `code_execution` | P1 | P1 | P1 | P3 |
| `data` | P1 | P1 | P2 | P3 |
| `state_change` | P1 | P1 | P2 | P3 |
| `runs_protected_code` | P2 | P2 | P3 | P3 |
| `nothing` | P3 | P3 | P3 | nit |

A `test_gap` is `P3` at most, and a `maintainability` or `docs` finding is a
`nit`. A reviewer reports the product bug that a test gap hides as its own
`product_bug` finding.

A disprover that confirms a finding checks each field. To change one, it
returns a `severityChanges` entry with the field, the new value, and the
evidence for that value. The engine applies a change only with a reason,
recomputes the label, and records the change in the finding's history entry
as `severityChange`, with the old and new label and each field's old value,
new value, and reason. A change without a reason doesn't apply, and the
evidence says why. The rule that related findings get the same verdict
covers verdicts, not severity, so the order of verification doesn't set a
label.

When two reviewers report the same finding, the merge keeps the more severe
report's label and fields. A finding without fields, such as an imported
pull request comment or a finding saved before the fields existed, keeps its
label, and a disprover can still return another `severity` for it.

`aio review findings`, `aio-box-review`, the Findings screen, and the
findings exports label a `P1` or `P2` finding that a disprover lowered as
*severity disputed*, with the old and new label.

## Intent

A run can carry a statement of intent: what the change is meant to do.
Reviewers, the sweep, and disprovers see it in their prompts, and rank the
sources of intent in the following order:

1. The run's statement of intent.
1. Documents that existed at the base, such as a README, a glossary, or a
   design document.
1. Derived criteria.

Tests and comments that the change itself adds are never evidence of
intent, because they are part of the code under review. A reviewer reports
code that departs from a higher source even when its own tests agree. A
disprover never disproves a finding because tests or comments in the change
specify the behavior. When the code and its own tests agree but a higher
source says otherwise, the disprover answers `intent_question` with the
question a person must decide.

A comment, docstring, or commit message in the change that explains why the
code is safe, such as why a value can't be null or why a dependency list is
empty, is a claim to check on every path, including later renders, retries,
re-entry, and remounts. A reviewer never marks a hunk sound because of one,
and a disprover never takes one as evidence that a failure can't happen.

An intent question leaves the finding `pending` with its `intentQuestion`
field set. The finding doesn't hold the run open, no disprover checks it
again, and a retry keeps it. A run that ends with one stops at
`clean_with_followups`, with a notice that names each finding that waits for
an answer. `aio review findings` shows the verdict as
`pending (intent question)`, `aio-box-review` lists each question, and a
build's pull request lists them under **Review intent questions**.

To answer an intent question, run the following command:

```bash
aio review answer RUN_ID FINDING_ID ANSWER --note NOTE

```

Replace the following:

- `RUN_ID`: the ID of the review run
- `FINDING_ID`: the ID of the finding, such as `F-0201`
- `ANSWER`: `intended` when the code does what is meant, or `not-intended`
  when it doesn't
- `NOTE`: optional, why, in your words

`intended` disproves the finding, and `not-intended` confirms it. The
question, the answer, and the note become the finding's evidence, and the
history entry keeps the answer as `intentAnswer`. In a run that fixes, a
confirmed finding goes to the fixer like any other: a finished pre-push run
goes back to its fix stage. A run that stopped after a stage at your request
(`stopped_after_stage`) stays stopped. In the Review app, the Findings screen shows the
question with **Intended** and **Not intended** buttons and a note field. In
the server API, send `POST /api/v1/runs/RUN_ID/findings/FINDING_ID/intent-answer`
with a body of `answer` (`intended` or `not_intended`) and an optional
`note`.

To give a run its statement of intent, pass one of the following options
to `aio review start`, `aio-box-review start`, or `aio-drive review start`:

- `--intent TEXT`: the text itself, such as the owner's brief.
- `--intent-file FILE`: a file that holds the text, read on the machine that
  runs the command.
- `--intent-pr`: the pull request's title and description. The engine reads
  them when the run starts, from the pull request that `--pr` names, or else
  from the open pull request of the tip branch. When it finds none, the run
  goes on without intent and adds a notice.

A run with no statement of intent judges the change only against its own
code, comments, and tests, so it misses what the change was meant to do but
doesn't. `aio review start` warns when it starts a run without one, and the
run adds a notice that says so, whichever client started it. When you review
a local copy of a pull request, such as a branch named `review/pr-34`, the
tip branch has no open pull request: pass `--pr` with the number, or give
the brief with `--intent-file`.

For example, the following command reviews a box's branch against a brief:

```bash
aio review start --box BOX_ID --intent-file BRIEF_FILE

```

Replace the following:

- `BOX_ID`: the ID of the box whose branch the run reviews
- `BRIEF_FILE`: the path of the file that holds the brief

In a `runs.create` request, set the `intent` field to an object with a
`source` of `owner`, `pull_request`, or `build`, and a `text` of up to
20,000 characters. A `pull_request` source can leave out the text. The
prompts fence a pull request's text as untrusted data. A build's review run
sets the `build` source with the owner's criteria first, then the Analyst's
spec, then the derived acceptance criteria.

The options need a server that lists the `runs.intent.v1` capability,
because an older server drops the field. `aio review start` refuses them for
such a server.

### Requirements inventory

A reviewer sees the whole statement of intent, but a requirement that falls
between file groups can go unchecked: no reviewer owns it. The requirements
inventory names each requirement to the reviewer whose files implement it.
The inventory is off by default until a benchmark measures it.

When a run turns it on and has a statement of intent, the engine makes one
call at the start of the first find stage, at the medium tier in a run with
a model tier. The call reads the statement and the list of changed files, and
no code. It returns numbered requirements, each with the following fields:

- `id`: `R-01` and up.
- `text`: the requirement in one sentence, with its exact values, limits,
  and listed cases.
- `quote`: the words of the statement that it comes from.
- `actor`: who observes the behavior.
- `paths`: the changed files or folders that most likely implement it, or
  an empty list.
- `inferred`: true when the statement implies it without saying it.

The call also lists `conflicts`: statements that can't both hold. The engine
drops a requirement whose quote isn't in the statement, with case and
spacing ignored, and saves the result in the `requirements.json` file of the
run folder, with the dropped IDs and the conflicts. A resumed run reads the
file and makes no second call. The call's prompt and record are in the
`rounds/1/calls/requirements.*` files.

Each reviewer's prompt gets a **Requirements** section after the intent with
the requirements whose `paths` hold one of its files. A requirement with no
path goes to every flow reviewer, or to every reviewer when the round has no
flow reviewer. A reviewer with no requirement gets no section. Under the
`checklist` template, the section is in the part of the prompt that changes
for each call, so the static part stays the same. When the statement comes
from a pull request, the section fences the requirements as untrusted data.

The coverage statement's settings line counts the requirements and the
dropped ones. A run with the option and no statement of intent makes no call
and adds a notice. When the call fails, the run goes on without requirements
and adds a notice.

To turn on the inventory, pass `--requirements-inventory` to
`aio review start` with a statement of intent:

```bash
aio review start --box BOX_ID --intent-file BRIEF_FILE --requirements-inventory

```

Replace the following:

- `BOX_ID`: the ID of the box whose branch the run reviews
- `BRIEF_FILE`: the path of the file that holds the brief

In a run request, set the `requirementsInventory` field to `true`. The
option needs a server that lists the `runs.requirements-inventory.v1`
capability, because an older server drops the field. `aio review start`
refuses the option for such a server.

## Executed verification

A disprover's verdict rests on one of three kinds of evidence, which the
engine records in the finding's `evidenceKind` field:

- `executed`: the engine reran a check that runs the changed code, and its
  result agreed with the verdict.
- `static-script`: the engine reran a script that only inspects source text,
  and the script reproduced the flaw.
- `reading`: the disprover's reading of the code. A verdict whose script
  didn't reproduce the flaw, failed, or didn't run rests here.

A precision audit of a deep review run found that every `script`
verification was a static check over source text, and that it was no more
reliable than reading. So a static script doesn't count as stronger than
reading, and only an executed check counts as having run the code. A
finding saved before evidence kinds counts a `script` verification as
`static-script`.

### Where a script reruns

A disprover writes its script in a scratch directory. The script takes the
repository directory as its first argument, exits with status 1 when the
flaw reproduces, exits with status 0 when it doesn't, and exits with another
status on any other failure. The engine reruns the script in a fresh
checkout of the tip, and of the base when it reproduced at the tip. The
checkout gets the project's dependencies in one of the following ways:

- When the [policy file](policy.md) lists `setup` commands, the engine runs
  them once for each side and commit, in a checkout of its own, and gives
  each script's checkout every ignored folder they made. It links the
  installed dependencies, such as `node_modules`, and copies other folders,
  such as build output in `dist`, so that a script that writes there
  doesn't change what another script reads. A script can then import the
  built code.
- Otherwise, the engine links the dependency folders installed in the
  checkout under review, such as `node_modules`, `.venv`, and `venv`, into
  each script's checkout.
- When neither gives any dependency folder, the script has only the
  language's runtime and standard library. The disprover prompt says that
  nothing can run the repository's test runner or code that imports its
  packages, and asks for an executed check only where the code runs on the
  runtime alone. The coverage statement's **Not checked** list says so too.

File group and flow reviewers read the dependencies too. When the project
has no `setup` commands, the engine links the dependency folders installed
in the checkout under review into the checkout that each reviewer reads,
before each call, and the finder prompt names them. A reviewer can then
read a library's source to check how it behaves, such as which key events
a component of the library stops. A reviewer never waits for the `setup`
commands.

Before the disprovers start, the engine links the same dependency folders
into the tip and base checkouts that they read, so a disprover can run its
own script there before it answers, and gets the result that the engine's
rerun gets. A Claude disprover may run these commands, and Codex runs
commands in its own sandbox:

- `node`, `python3`, `bash`, or `sh` on a script in its scratch directory,
  such as `node SCRATCH_DIR/repro.mjs TIP_DIR`. Replace `SCRATCH_DIR` with
  the scratch directory and `TIP_DIR` with the tip or base checkout that the
  prompt names.
- Each `tests` command of the policy file that has no `cwd`, with or
  without arguments, from the tip checkout, when the checkouts have the
  dependencies.
- Read-only Git subcommands in another checkout, such as
  `git -C BASE_DIR log`. Replace `BASE_DIR` with the checkout's path.
  Claude Code denies `cd` into another checkout followed by `git`.
- Read-only commands that Claude Code allows by itself, such as `ls`,
  `cat`, `grep`, `sed -n`, and `find` without `-exec` or `-delete`, in the
  checkouts and in the folders that their linked dependency folders point
  to.

A denied command doesn't stop the script: the prompt tells the disprover to
write the script, or return its text, even when it can't run it, because the
engine reruns it.

The prompt, and the script follow-up's prompt, also tell the disprover to
create the script with its file-writing tool, which creates missing folders,
and to run it alone in the allowed form. Claude Code denies `mkdir`, and a
redirect or heredoc after `cd` or into a path held in a variable. It also
denies the run form with `cd` before it or `; echo $?` after it, and no
allow rule can cover `$?`. The Bash tool reports a nonzero exit status by
itself.

A Copilot disprover can't write files or run commands in a read-only call,
so it returns its script's text instead. A setup command that fails before
the disprovers start leaves their checkouts without dependencies, and the
prompt and the coverage statement name the failure.

A rerun that the environment keeps from running the code isn't evidence for
or against the finding. A setup command that fails or times out, a script
that doesn't exist, and a script that can't load an installed dependency,
such as `Cannot find module` or `ModuleNotFoundError`, count as not run.
The finding's evidence names the reason, and the verdict rests on reading.

### Executed checks for behavior findings

A finding whose impact is `request_fails`, `wrong_result`,
`stored_data_lost_or_corrupted`, or `access_without_authorization` claims a
runtime behavior. For such a finding, the disprover prompt asks for an
executed check: a test or script that runs the changed code and drives the
failure case. The disprover writes it before it decides, so that it fails
(exits with status 1) when the claimed failure happens, sets
`script.runsCode` to true, and returns it with any verdict.

When a disprover that checks one finding confirms it, or disproves it other
than by design, without a script, and the tip checkout has the project's
dependencies, the engine asks once more in the same session, with the same
tools, for the script. The follow-up answer replaces the first one only when
it names a script; otherwise the first answer stands. A batch call gets no
such follow-up.

The engine reruns an executed check behind a confirmation or a disproof,
and its result decides as follows:

- A confirmation whose check reproduces the flaw rests on `executed`
  evidence.
- A disproof whose check runs clean rests on `executed` evidence.
- A disproof whose check reproduces the flaw, or the confirmation of a
  behavior finding whose check runs clean, contradicts the disprover. The
  finding stays pending, and the evidence says why. A disproof by design
  whose citation passes the check is the exception: it concedes that the
  behavior occurs, so its check reproducing the behavior agrees with it.
- A check that fails or doesn't run leaves the verdict on reading.

### Disproofs by design

A disprover that agrees the behavior occurs but rules it intended sets
`disproofBasis` to `by_design` and cites the source of intent in
`designCitation`: the run's statement of intent (`intent`), an architecture
decision record (`adr`), or code or docs that existed at the base
(`base_code`), with the exact words. The engine checks the citation:

- An `intent` quote must appear in the run's statement of intent.
- An `adr` citation must name a file under an `adr` or `decisions` folder,
  or a file named like `adr-0003`, and its quote must appear in that file.
- A `base_code` quote must appear in the named file in the base checkout,
  so code or comments that the change wrote don't count.

A disproof by design without a citation that passes the check becomes an
intent question for a person, as described in [Intent](#intent). When a
disprover gives no `disproofBasis`, the engine reads the evidence for words
such as "by design" or "intended behavior". A cluster member's disproof
can't carry a citation, so one that rules the behavior intended becomes an
intent question too.

## Verification floor

To limit how many findings go to a disprover, set a verification floor. The
floor is the lowest severity that a disprover checks. The severities, from the
strongest, are `P1`, `P2`, `P3`, and `nit`. No severity ranks above `P1`. With
no floor, a disprover checks every severity. The `standard` [depth](#depth) sets a
floor of `P2` unless you name another. A build's review run always has the `P3`
floor, so it fixes every confirmed finding above `nit` and lists a `nit`
without a disprover call. The floor applies to a cluster's representative: a
finding below the floor that shares a cluster with one at or above it takes
that finding's verdict (see [Cluster step](#cluster-step)).

Set the floor in the **Verification** section of the run launcher, or pass
`--verify-floor` to `aio review start`:

```bash
aio review start --box BOX_ID --verify-floor P2

```

Replace `BOX_ID` with the box whose branch you want to review.

Findings below the floor behave as follows:

- They stay `pending` and stay listed. The Findings screen and
  `aio review findings` label them as not verified because of the floor, and the
  finding carries `unverifiedReason: below_verify_floor`.
- They never count as confirmed and never go to the fixer or the sweep.
- They don't hold a run open. The clean test ignores them, so a run can finish.
- They keep a run from reporting `clean`. Where a run would stop clean, it stops
  with `clean_above_floor` instead, and you get the ordinary **Run finished**
  notification, not **Branch is ready to push**. You can still push the run.
- Every finish with such findings, for any stop reason, adds a notice with their
  count to the run.

A confirmed finding below the floor also stays away from the fixer, even when
a disprover confirmed it before a retry set the floor. Under the `sweep`
[yield rule](#yield-rules), a confirmed P3 product bug still becomes a sweep
pattern; with the rule off, the floor keeps it from the sweep too. It stays
`confirmed` and listed, with a label that says the floor kept it from the fixer
(`fixHeldReason: below_verify_floor`), and it makes the run stop with
`clean_above_floor` instead of `clean`. A fix that already exists still goes to
the confirmer. A confirmed `nit` never goes to the fixer, with or without a
floor, so it gets no label. To send held findings to the fixer again, retry with
`--verify-floor all`, or with a lower floor.

### P3 triage

In the sweep stage, before the sweep, a `standard` run that fixes makes
read-only triage calls with the unchecked P3 findings and `nit` findings
below the floor. A P3 product bug that triage selects is then a pattern
for the sweep. After disprovers check the sweep's findings, a second
triage call reads the sweep's findings below the floor. A read-only `standard` run
does the same under the `checklist` [finder template](#finder-templates),
whose reviewers report P3 findings, and so does every `thorough` run of the
`lean` shape: a selected finding becomes `confirmed`
and appears in the confirmed list, and the rest stay pending and labeled,
under it. The call goes to the disprover
role's vendor at the medium tier and medium effort. A call reads at most 8
findings, P3 findings and nits together, because a call must read each
finding's code before it answers; more findings split into calls of even
size, and a call also splits by token size. Each finding's line gives its
severity. It asks which findings are real and worth fixing given their stated
cost, and it must answer for every finding: `confirmed` to select it, and
`disproved` with a reason otherwise. The prompt mentions nits only when the
call has one, and tells the call that a selected nit stays a nit and isn't
fixed. Triage works as follows:

- A selected P3 finding becomes `confirmed` with the call's evidence, goes to
  the fixer, and records `floorBypassReason`.
- A selected nit becomes `confirmed` at `nit` severity by code reading, with
  the call's evidence and no severity change. It records `floorBypassReason`,
  but as a nit it never goes to the fixer, the notice doesn't count it as
  selected, and its cluster members don't take its verdict.
- The other findings stay `pending` and labeled. The engine doesn't ask about
  them again.
- A `disproved` answer with the `cannot_happen` or `by_design` basis that
  holds labels the finding `triage_declined`, with its basis and evidence.
- A `disproved` answer with the `not_worth_fixing` basis concedes, on a
  reading of the code, that the failure occurs, so it doesn't decline the
  finding. Whether a real flaw is worth fixing is your call, so the engine
  confirms the finding as a `nit`, by code reading. Its history records the
  change from P3 to `nit`, and its evidence says why, followed by the call's
  evidence. It records `floorBypassReason`, like a selected finding, but as a
  nit it never goes to the fixer, and the notice doesn't count it as
  selected. A finding reported as a nit stays a nit, with no severity change
  in its history. An answer
  with no evidence, or one that admits it didn't check, leaves the finding
  `pending` and labeled.
- A finding that an answer covers as a member of another entry, `confirmed`
  or `disproved`, has its answer there.
- When an answer leaves findings out, the engine asks the same session once
  more for them, and then asks a fresh call with only the findings still left
  out. Findings that both leave out stay `pending` and labeled, and a notice
  names them.
- A `nit` finding has the same declines and outcomes as a P3 finding: a
  decline that holds labels it `triage_declined`, and a nit that no answer
  covers, or that a failed call read, stays `pending` and labeled.
- Pull request comments aren't included. A `thorough` run
  of the `full` shape skips triage, and so does a read-only `standard` run
  under the `current` finder template.
- A refused call uses the fallback in [Retry a failed run](#retry-a-failed-run).
  Any other failure leaves the labels as they were, and the run goes on.
- Each of the two triage passes saves its own plan and calls, and the first
  pass leaves the round's sweep findings to the second. A resumed stage
  reuses the saved calls, so it repeats and skips no triage call.
- Each pass adds a notice with the number of P3 findings and nits it read and
  the number sent to the fixer, or in a read-only run, selected as real, and
  the number it confirmed as nits. The second pass's notice says that the
  findings came from the sweep.

To send P3 findings to a disprover each instead, pass `--verify-floor P3`.

A finding at or above the floor that a disprover couldn't check stays pending
and holds the run open, as it does without a floor. Pull request comments and failing checks that the
post-push loop imports always go to a disprover, because the loop must answer
them. The floor doesn't change the rest of the post-push loop, so `pr_clean` can
carry the notice too.

## Stop conditions

A run ends, or stops for you, when one of the following holds:

| Condition | Result |
|---|---|
| Clean | Two rounds in a row, or one at the `standard` depth, confirm no finding above `nit`. The branch is ready to push. Screens say "no confirmed findings left in what the run checked" and show the coverage statement. |
| Clean above the floor | The same test as clean, with findings below the verification floor left unchecked. The result is `clean_above_floor`, not `clean`. |
| Clean with follow-ups | The same test as clean, with findings that no vendor would check. The result is `clean_with_followups`. Check those findings yourself before you push. |
| Findings reported | A read-only run ends its first round with confirmed findings above `nit`, which it can't fix. The result is `findings_reported`, whatever other findings wait for a person, and the coverage statement's outcome is `findings`. |
| Round cap | The run reaches its round limit: 2 by default at the `standard` depth, and 25 at `thorough`. The run stops and asks you. |
| Oscillation | A finding that a fix closed comes back. The run stops and asks you. |
| Ceiling or limit | A vendor is over its ceiling or reported a limit, and no other vendor can take the role. The run pauses until the reset, or asks you when no reset time is known. A run with no live owner asks you at its second wait for a reset. |
| Budget | The run reached a limit of its budget, or verifying its candidates would pass the budget. The run stops at a `budget` decision. |
| Stopped after a stage | The run finished the stage that the request's `stopAfter` field names, in round 1. The result is `stopped_after_stage`. |
| Gate failed | Tests or lint stay broken after the fix stage. The run asks you. |
| Push blocked | The post-push loop can't push. The run asks you. |
| Cancelled | You cancelled the run. |

High overlap isn't a stop condition. When more than half of the findings
come from more than one reviewer for two rounds, the scheduler alternates
the vendors across rounds instead of running them side by side.

## Coverage statement

A run that confirms no finding proves only that its reviewers found nothing in
what they read. In one measured case, a standard review of a 25,000-line
change ended `clean` with no findings while real P2 bugs existed. So every run
reports a coverage statement: what it checked, computed from its own run files
with no model call. The stop reason stays in the run's state, and every
screen pairs it with the statement.

The statement holds the following:

- **Summary**: one or two sentences, such as "Reviewed 83 of 83 file groups
  (192 files, 25,068 changed lines) and 7 flows at the thorough depth in 2
  rounds, and raised 536 candidates."
- **Outcome**: `clean`, `clean_withheld`, `findings`, or `incomplete`. For
  more information, see the following section.
- **Settings**: the depth, profile, tier choice, verification floor, yield
  rules turned off, the finder template, and whether the run had a statement
  of intent.
- **Roles**: the calls of each role, with the tiers and models they ran at,
  from the `rounds/N/calls/` files.
- **Rounds**: for each round, the file groups that a full reviewer, a
  focused-question reviewer of a tests, config, or docs group, or a
  whole-diff reviewer finished; the groups that no reviewer finished, and
  why; the coverage ledger's hunks that came back sound, with findings, or
  with no verdict; under the `checklist` [finder template](#finder-templates),
  the hunks examined, findings raised, and findings confirmed for each review
  area, and the sound hunks of code that state no area; and the continuation
  calls.
- **Flows**: each flow reviewer of round 1, where it came from, the shared
  state that a derived flow follows, the changed files it covered, and
  whether it ran or read its diff with Git because the diff didn't fit.
- **Skipped**: work that a yield rule, a cap, the budget, the request's
  `stopAfter` stage, a failed call, a context window, or a cancel left
  undone, with the reason.
- **Candidates**: reports raised, folded by the merge, clustered, verified,
  confirmed, fixed, disproved, waived, below the floor, without a verdict,
  intent questions, and follow-ups.
- **Evidence**: the verdicts (confirmed, fixed, and disproved) by what they
  rest on, with each kind's share: executed check, static script, or code
  reading. For more information, see
  [Executed verification](#executed-verification).
- **Script reruns**: the disprovers' scripts, counted by what the engine's
  rerun of each at the tip did: reproduced the flaw (exit status 1), ran
  clean (exit status 0), failed (another exit status, a timeout, or a
  signal), or didn't run (a missing script, a setup that failed, or a
  dependency the script couldn't load).
- **Isolation**: the user that the run's review roles ran as, and the
  `reviewIsolation` setting. A run whose review roles ran as the container
  user carries a warning, with the reason, that they could read the
  container's credentials. The roles that moved to Claude to run as the
  review user follow, with the vendor they left and the round. For more
  information, see [Review isolation](#review-isolation).
- **Not checked**: what no part of the run checked, such as behavior,
  runtime, files outside the diff, and intent when the run had none. The
  behavior line counts the verdicts that rest on an executed check; with
  none, it says that no executed check ran the change.

### When a run isn't called clean

A run whose stop reason is `clean`, `clean_above_floor`,
`clean_with_followups`, or `pr_clean` and that leaves a confirmed finding above
`nit` unfixed has the outcome `findings`, such as a read-only run saved before
the `findings_reported` stop reason, or a run whose fixer declined a finding.
Otherwise, it has the outcome `clean` only when none of the following holds,
and `clean_withheld` when one does, and the statement lists each case that
holds:

- A file group of round 1 has no reviewer that finished.
- Two or more changed files write the same state, and no flow reviewer ran.
  A run with more than one group that derived no flows and named none also
  counts.
- A change of 2,000 changed lines or more produced no candidates.
- A finding at P1 or P2 has no verdict.

A run that waits for a decision other than `budget`, or that finished with
another stop reason, such as `round_cap` or `findings_reported`, has the
outcome `findings`. A run that hasn't ended, that stopped at
a `budget` decision or after its `stopAfter` stage, or that failed or was
cancelled has the outcome `incomplete`.

### Read the statement

The statement appears in the following places:

- The Review app's run view shows a **Coverage** section.
- `aio review status RUN_ID` prints it after the run's details, and its
  `--json` output adds a `coverage` field. `aio review findings RUN_ID`
  leads with the summary.
- `aio-box-review` and `aio-drive review` print it after the run's outcome,
  and their `--json` output adds a `coverage` field.
- The JSON, Markdown, and HTML exports of the findings include it.
- A build's pull request description has a **Review coverage** section.
- The `GET /api/v1/runs/RUN_ID/coverage` route returns it as JSON. Replace
  `RUN_ID` with the run's ID.

A server or engine from before the statement doesn't have the route, and the
CLI and the Review app then show the run without it.

### Findings in rank order

The screens, the CLI, and the exports list findings in the order a person
reads them: by severity, then by reach, from the default path to operator or
hostile input only, then by the number of independent reports, then by ID. A
cluster shows as one item under its representative, with its members named
after it. The Markdown export leads with the top 10 items that a disprover
didn't disprove and no person waived.

### Credentials in findings

A finding about a leaked key, token, or password, or about personal data,
must not copy the value into the run's records. Two guards keep it out:

- **A prompt rule.** Reviewers, the sweep, and disprovers read the
  following rule: "When a finding concerns a secret or personal data, give
  its location and what kind of value it is. Never copy the value into a
  finding."
- **A code-side guard.** The engine replaces each credential that has a
  recognizable form with a marker that names its kind, such as
  `[redacted GitHub token]`, wherever a finding leaves the engine: the
  `findings.json` file, the `finding.changed` events, the findings that the
  engine API returns, and its replies on pull request threads. The Review
  app's JSON, Markdown, and HTML exports apply the same guard, so a run saved
  before the guard exports without the value too. The guard recognizes
  GitHub, AWS, Slack, Stripe, and Google keys, `sk-` API keys, JSON web
  tokens, private key blocks, the password in a URL, and a quoted value of
  8 or more characters assigned to a name such as `password`, `secret`,
  `token`, or `api_key`.

The guard can't recognize personal data, so the prompt rule is the only
guard for it. The guard also doesn't change the call records and the saved
prompts in the run's `rounds/N/calls/` folder, which hold each call's
answer as the model gave it and stay in the run folder.

## Decisions

A run that stops for you shows the reason and the findings involved, and
offers some of the following choices:

- **Resume**: continue the run unchanged.
- **Resume with this finding waived**: continue and record the finding as
  waived, with your reason, so later rounds don't raise it again.
- **Cancel**: end the run.

For a `budget` decision, you can also raise the budget when you resume. For
more information, see [Answer a budget decision](#answer-a-budget-decision).

For an oscillation, the run view shows both versions of the finding. From a
terminal, `aio review resume RUN_ID` resumes a paused or waiting run,
and `aio review cancel RUN_ID` cancels it.

## Retry a failed run

A run with the `failed` status can resume from its saved state at the stage that
failed, including a run that failed before this control existed. To retry a run,
click **Retry** in the run view, or run the following command:

```bash
aio review retry RUN_ID --role disprover=codex --verify-floor P2

```

Replace `RUN_ID` with the run's ID. Both options are optional:

- `--role ROLE=VENDOR[,VENDOR]`: gives a role to vendors, as `aio review assign`
  does. You can repeat it. You can also use `aio review assign` or the role table
  in the run view while the run is failed, then retry.
- `--verify-floor SEVERITY`: sets the verification floor. Use `all` to remove the
  floor. Without the option, the run keeps its floor.

To stop relying on other vendors, click **Finish with Claude** in the run view, or
add `--finish-with-claude`. Claude takes the reviewer, disprover, and fixer roles,
and the cross-vendor rule stays off for the rest of the run, so Claude checks its
own findings. The run shows a notice that says so.

When a vendor's safety filter refuses a disprover call, the engine doesn't fail the
run or repeat the call. It tries Codex's small model, then Claude, and adds a notice
when Claude answers, because that check isn't independent. If they fail too, the
finding stays `pending` with `followUpReason`, the run goes on, and a run that would
stop clean stops with `clean_with_followups`. A retry checks those findings again.
A refused confirmer call moves the same way, and fails the run if nothing answers.

A retry works as follows:

- Saved calls answer from their files, so no finished call runs again and
  findings that already have verdicts keep them. A reproduction script for a
  saved answer runs again, because the engine owns that check.
- The roles return to the profile and your assignments, which drops any move a
  limit made. The engine forgets the vendor limits it remembers.
- A moved tip or a dirty tree doesn't stop a retry, as with any resume: the open
  round keeps checking the saved tip commit, the fix stage commits on the branch
  as it stands, and the next round reviews the new tip. The run shows a notice
  when the tip moved, and another with the error it retried after.

The engine refuses a retry, and changes nothing, in the following cases:

- The run's status isn't `failed`. A `cancelled` run stays final.
- The stage can't resume: `done`, or a stage of the other pipeline.
- The stored state is inconsistent: a missing base or tip commit, a closed round
  or missing round files at a stage that needs them, a missing merge file, a
  repeated finding, or a finding counter behind the findings.
- With the cross-vendor rule, no available vendor other than the reporter can
  check a pending finding at or above the floor.

## Post-push loop

After you push from a run's summary, the post-push loop runs on the pull
request:

1. Pushes the branch, opens or updates the pull request, and, with the
   Copilot review option on, requests a Copilot review.
1. Polls the pull request until the checks finish, and with the option on,
   until the Copilot review finishes too.
1. Imports the review comments and the logs of failing checks as findings.
1. Has Codex verify each comment. For a comment it disproves, the loop
   replies on the thread with the evidence instead of changing code.
1. Has Claude fix the confirmed findings, runs the gate, and pushes.
1. Replies to and resolves each addressed thread, and with the option on,
   requests another Copilot review.

The loop ends when the checks pass and no imported finding is open, or when
the only failing checks have causes outside the code, such as infrastructure
or missing secrets. With the Copilot review option on, the loop also waits
until the Copilot review of the pushed head raises no new actionable comment.
The round cap and the oscillation check apply here too.

### Copilot review option

The Copilot review option is off by default. With the option off, the loop
never requests a Copilot review and never waits for one. It still imports the
comments that people, or a Copilot review that the repository requests on its
own, leave on the pull request.

To turn on the option, do one of the following:

- In the Review app launcher, select **Request a Copilot review of each
  push**. The launcher hides the option for a read-only run.
- Pass the `--copilot-review` flag to the `aio review start` command.
- Set the `copilotReview` field to `true` in the run request.

The option applies to a pre-push run that continues into the post-push loop
after you push, as well as to a post-push run. A run that started before the
option existed keeps the Copilot review.

### Guardrails

The post-push loop works under the following rules:

- It never force-pushes.
- It never pushes to the repository's default branch.
- It never merges. When the pull request is mergeable, the review app shows
  its link and you merge it.
- It answers a disproved comment with evidence instead of a code change.
- It never runs for a read-only run. The CLI, the server, and the engine
  refuse a read-only request for the post-push pipeline, because the loop
  pushes and commits fixes.

## Repository policy

Each repository can carry a policy file with risk paths, extra review rules,
test and lint commands, and environment limits. For more information, see
[Policy file](policy.md).
