# Review benchmark

The review benchmark measures whether a change to the review pipeline helps.
It has three parts:

- **Cases**: frozen repositories with a known base and tip, each with an
  answer key of real bugs.
- **Scorer**: reads a finished run folder and reports recall, ranks, severity
  accuracy, findings outside the key, and cost. It makes no model calls.
- **Runner**: starts a bounded review run of a case through `aio review start`.
  It refuses to start without a budget.

## Cases

The benchmark has the following cases, in the `cases` folder:

| Case | Repository | Base | Tip | Key entries |
| :--- | :--- | :--- | :--- | ---: |
| `t4-pipeline` | T4 household chores app, built by the build pipeline | `6d16c7d7` | `8569c71c` | 14 |
| `t4-baseline` | T4 household chores app, built by one agent | `f9008f79` | `b2a65738` | 12 |

Each case folder holds the following files:

- `case.json`: the case's ID, base commit, tip commit, and file names.
- `key.json`: the answer key.
- `repo.bundle`: the repository as a Git bundle. Git ignores this file; see
  [Rebuild the bundles](#rebuild-the-bundles).

The base is the last commit before the reviewed code, so the range holds only
the build's work. The base must be an ancestor of the tip. Otherwise, the
range shows changes made only on the base as if the tip reverted them, so
`bundle` and `run` refuse such a case and name the merge base, which is the
base to use instead. To go on anyway, give `--allow-non-ancestor-base`; the
command then prints the same text as a warning.

## Answer keys

Each entry in a `key.json` file describes one bug:

- `id`: `K-NN` for `t4-pipeline`, `Q-NN` for `t4-baseline`.
- `title`: the failure, in one line.
- `files` and `symbol`: where the bug is.
- `severity`: the lowest label that a review must give the bug: `P1`, `P2`,
  `P3`, or `nit`.
- `sources`: where the bug comes from: the blind bug hunt and its reproducer,
  the held-out acceptance suite, the T4 criteria, or a confirmed finding of a
  saved run.
- `confirm`: present when a person must confirm the entry before it counts.
  The scorer reports these entries apart, as the `settled` recall leaves them
  out.
- `areas`: optional; the review areas of the `checklist` finder template
  that the bug falls under, such as `["state"]`, for the miss sort.
- `match`: the hints that the scorer uses to match findings.

### How matching works

A finding matches a key entry when all the following are true:

1. The finding's file equals, or ends with, one of the paths in `match.files`.
1. Every keyword group in `match.all` hits the finding's title, symbol, or
   failure case. A group hits when at least one of its terms occurs as whole
   words, with case ignored, so `own` doesn't hit "shown". A plural `s` or
   `es` may follow a term, and a camelCase hump or an underscore counts as a
   word break, so `timeZone` hits `isValidTimeZone`. A term that ends with
   `*` is a prefix, such as `deactivat*` for "deactivated". A term written as
   `/PATTERN/` is a regular expression.
1. No term in `match.none` hits the same text.

The `match.symbols` and `match.lines` hints help a person check a match; they
don't decide one. A finding can match more than one entry.

To override the automatic matches for a run, write a labels file that maps a
finding ID to the key entry IDs that it reports, and pass it with `--labels`.
An empty list means that the finding reports no entry:

```json
{ "F-0497": ["K-08"], "F-0021": [] }
```

## Before you begin

Build the workspace in the repository root:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm build

```

## Score a run

To score a finished run folder against a case, run the following command in
the repository root:

```bash
node tools/review-bench/dist/main.js score --case CASE_ID RUN_DIR

```

Replace the following:

- `CASE_ID`: the case, `t4-pipeline` or `t4-baseline`.
- `RUN_DIR`: the run folder, `PROJECT_ROOT/.aio/runs/RUN_ID`, which holds the
  `findings.json` file, the `events.jsonl` file, and the `rounds` folder.

To get the report as JSON, add `--json`. To score against a key file outside
the cases, use `--key FILE` in place of `--case`.

The report gives the following values:

- **Recall**: key entries found, by the key's severity, over all entries, and
  over the `settled` entries that need no confirmation. An entry is *found*
  when a matched finding is confirmed or fixed, *raised* when a matched
  finding is only pending, *disproved* when every matched finding is
  disproved, and *missed* when no finding matches.
- **Ranks**: for each entry, the place of its first matched finding in the
  verify order, and of its first confirmed match in the final list. A cluster
  member counts at its representative's place. The verify order is the order
  of the verify batches since v3.12.0, or the order of the verify results in
  an older run. The final list holds the confirmed representatives by
  severity, then by ID, as the Review app shows them. The summary gives the
  found entries in the top 10 and the rank of the last one.
- **Severity accuracy**: for each found entry, whether its strongest
  confirmed severity reaches the key's minimum.
- **Confirmed outside the key**: confirmed findings that match no entry, for a
  precision review.
- **Cost**: weighted tokens, which count a cache read at 0.1 of a fresh input
  token, as the run budget does; calls by role, round, and kind; failed
  calls; wall minutes; and the agent calls' own minutes. Wall minutes add up
  the time between consecutive events, but leave out each gap of more than
  15 minutes while no agent call runs, such as a pause, a wait for a person,
  or a stopped run that someone cancels later. A gap that a running call
  spans counts, however long.
- **Miss sort**: for a run whose coverage ledger records review areas, which
  runs under the `checklist` finder template do, each missed entry sorted by
  the ledger entries of the hunks that its `match.lines` point to, or of
  every hunk of its `match.files` when it has no lines:
  - *Listed and marked sound*: a reviewer listed one of the entry's `areas`
    for the hunk and marked it sound. This points at the model or its effort.
  - *Area not listed*: a reviewer examined the hunk but listed none of the
    entry's areas. This points at the prompt.
  - *Unexamined areas*: reviewers examined the hunks but stated no area for
    any of them, so the ledger can't say which areas they checked.
  - *No ledger entry*: no reviewer gave the hunk a verdict, or no hunk covers
    the lines. This points at grouping.
  - *Listed with other findings*: a reviewer listed one of the entry's areas
    for the hunk and raised findings there, none of which matches the entry.

  An entry without `areas` counts any area that a reviewer listed. The report
  lists each miss with the hunk IDs, verdicts, areas, and reasons.

### Reference score

The W5 deep review of `t4-pipeline` (thorough depth, all large tier, verify
floor `nit`, round 1 plus a cancelled round 2) scores as follows:

- Recall: 10 of 14 entries, all of them settled, 3 of 6 at `P2`.
- Found: Undo returns 500 after an edit (K-01), Undo restores a stale
  assignee (K-02), and the HEAD request auth bypass (K-04), among others.
- Disproved: changing N on an after-completion chore (K-06, finding
  F-0201).
- Missed: K-05, K-11, and K-12.
- Ranks: one key bug in the final list's top 10. K-01 ranks 70th and K-02
  ranks 103rd of 354, both at `P3`, under the key's `P2`.
- Cost: 122,457,160 weighted tokens in 869 calls, 96,605,468 of them in
  round 1, over 89.1 wall minutes.

## Record and compare results

Each time `score` scores a run, it also writes a result record to the
results file. The record holds the following values:

- The case, the run ID, the run folder, the run's start date, the score
  date, and the run's status.
- The engine version and content hash that started the run, from the
  run folder's `engine-version.json` file. An engine that predates the file
  doesn't write it, so the engine version of its runs is empty.
- The run's settings: depth, thorough shape, finder template, vendor,
  profile, model tier, verify floor, round cap, continuation cap, stop
  stage, and budget. A run without a depth is `thorough`, a thorough run
  without a shape is `full` before state version 10 and `lean` from it, and
  a run without a finder template used `current`, as the engine reads them.
- The models that the run called, by role and tier, with call counts, from
  the run's `agent.started` events.
- The prompt identity. See [Prompt identity](#prompt-identity).
- The metrics of the score report: found, raised, and settled recall, `P2`
  and `P3` recall, key bugs in the top 10, the last found rank, severity
  met, confirmed and disproved findings, intent questions, confirmed
  findings outside the key, weighted tokens, calls, wall minutes, findings
  by evidence kind, and each key entry's status.

The results file is `.aio/review-bench/results.jsonl` in the main checkout of
the Git repository that you run the command in, so every linked worktree
shares one file. Git ignores the `.aio` folder. Outside a Git repository, the
file goes under the current folder. To use another file, set the
`REVIEW_BENCH_RESULTS` environment variable, or give `--results FILE`, which
takes precedence. To score without a record, add `--no-record`.

The file holds one record per case and run. When you score a run again, such
as after a key change, its new record takes the place of the old one.

To list the recorded runs of a case as a table, run the following command in
the repository root:

```bash
node tools/review-bench/dist/main.js results --case t4-pipeline

```

Leave out `--case` to list every case. To get the records as JSON, add
`--json`. In the table, `Sev` is severity met over found entries, `Conf` and
`Disp` count confirmed and disproved findings, `IQ` counts intent questions,
`Out` counts confirmed findings outside the key, `Mtok` is millions of
weighted tokens, and `Exec` counts findings whose verdict rests on an
executed check.

To compare two recorded runs, run the following command:

```bash
node tools/review-bench/dist/main.js compare RUN_A RUN_B

```

Replace `RUN_A` and `RUN_B` with run IDs, or with enough of the start of
each to name one recorded run. The comparison lists the key entries whose
status changed, each metric with its change from `RUN_A` to `RUN_B`, the
settings, models, and engine versions that differ, and the call kinds whose
prompts differ.

### Prompt identity

The engine builds its prompts in code, so a run records no template text
apart from the prompts it saves in `rounds/N/calls/*.prompt.txt`. The scorer
derives the prompt identity from those saved prompts:

1. It sorts the prompts by call kind: find (group), find (flow),
   continuation, ledger follow-up, cluster, verify, verify script follow-up,
   verify follow-up, triage, triage follow-up, sweep, and other. Each
   follow-up in the same session has a kind of its own, because its prompt
   shares no template text with the first call's.
1. In each prompt, it replaces the checkout path, the run ID, and commit
   hashes with placeholders, and drops every line that names a finding ID.
1. For each kind, it keeps the lines that every prompt of the kind shares,
   which are the template text and the case's fixed data, such as the intent
   brief, and hashes them. When the prompts of a kind share no line with
   text, the kind's hash is `no-shared-lines` instead.
1. The run's identity is a hash over the kinds and their hashes.

Two runs of one case under the same templates get the same hash for each
kind. A template change changes the hash of each kind it touches, and
`compare` names those kinds. Text that the engine writes from the run's
environment counts as prompt text, such as the note that the setup commands
failed, so it can change a kind's hash too. A run that saved no prompts,
such as one from before saved prompts, has no prompt identity.

## Start a benchmark run

The runner checks the case out of its bundle and starts a review through
`aio review start`. The run is read-only, has a round cap of 1, and reviews
the case's exact range. The runner refuses to start without at least one
budget limit, and refuses extra options that would lift these bounds.

**Caution**: A benchmark run makes paid model calls up to its budget.

To measure the find stage of `t4-pipeline` only, run the following command in
the repository root:

```bash
node tools/review-bench/dist/main.js run --case t4-pipeline \
    --project PROJECT_ID \
    --budget-tokens 6000000 --budget-calls 60 --budget-minutes 90 \
    --stop-after find \
    -- --depth standard

```

Replace `PROJECT_ID` with the aio project that runs the review, such as the
project of this repository.

The runner prints the checkout folder and the run ID. By default, the
checkout goes to `.aio/bench/CASE_ID-TIMESTAMP` in the current folder, which
the project's container can read. To choose another folder, add
`--work-dir DIR`. To see the `aio` command without a checkout or a run, add
`--dry-run`.

The following options are useful:

- `--stop-after find` or `--stop-after verify`: ends the run after that stage.
  With `find`, the candidates stay pending, and the scorer reports them as
  raised.
- `--intent-file FILE`: gives reviewers the owner's brief.
- `--finder-template current` or `--finder-template checklist`: sets the
  prompt that file group and flow reviewers get at the `standard` depth. See
  "Finder templates" in `docs/review-pipeline.md`. You can also pass it after
  `--`.
- Options after `--` go to `aio review start` unchanged, such as `--depth`,
  `--tier`, `--verify-floor`, `--no-derive-flows`,
  `--requirements-inventory`, and `--account VENDOR=NAME`, which runs a
  vendor's calls on that account instead of its default.

If the runner can't start `aio`, it says so and exits with status 2. Give the
path of the command with `--aio PATH`.

### Start a run inside a box

Inside a box, there is no `aio` command and the host server isn't reachable.
To start the run on the box's own engine instead, add `--engine`. The runner
reads the engine's port from the `AIO_ENGINE_PORT` variable and its token
from the file that the `AIO_ENGINE_TOKEN_FILE` variable names, which the box
sets. It mints the run ID and sends the run request to
`POST http://127.0.0.1:AIO_ENGINE_PORT/api/v1/runs`, with the same bounds:
read-only, a round cap of 1, the case's exact range, and the budget.

```bash
node tools/review-bench/dist/main.js run --case t4-pipeline \
    --project PROJECT_ID --engine \
    --budget-tokens 6000000 --budget-calls 60 --budget-minutes 90 \
    -- --depth standard --vendor claude

```

To start the run on another engine in the container, such as a development
engine that runs a build of this checkout, add `--engine-url URL` and
`--engine-token-file FILE` with `--engine`. Each one takes the place of the
variable it matches, so you can give one and take the other from the box:

```bash
node tools/review-bench/dist/main.js run --case t4-pipeline \
    --project PROJECT_ID --engine \
    --engine-url http://127.0.0.1:ENGINE_PORT --engine-token-file TOKEN_FILE \
    --budget-tokens 6000000 --budget-calls 60 --budget-minutes 90 \
    -- --depth standard --vendor claude

```

Replace the following:

- `ENGINE_PORT`: the port that the other engine listens on.
- `TOKEN_FILE`: the file that holds the other engine's bearer token.

The other engine writes the run folder under its own project root, so score
`ITS_PROJECT_ROOT/.aio/runs/RUN_ID`.

With `--engine`, the options after `--` take only `--depth`, `--tier`,
`--verify-floor`, `--vendor`, `--finder-template`, `--thorough-shape`,
`--finder-passes`, `--requirements-inventory`, which takes no value, and
`--account VENDOR=NAME`, once for each vendor. `--thorough-shape lean` or
`--thorough-shape full` picks the shape of a `--depth thorough` run, so you
can compare the lean shape's 1,500-line groups with the full shape's 400-line
groups on one case. `--finder-passes 1` or `--finder-passes 2` sets the
finder passes per file group, which default to 2 at the thorough depth, and
result records note the passes a run made. The `--vendor` option gives every role to one vendor, as
`aio review start --vendor` does. An `--account` run on the box's engine skips
the server's checks, so the engine fails the run's first call on an account
that the container's `account-dirs.json` file doesn't list, or that isn't
signed in. Result records note the accounts a run asked for. With
`--dry-run`, the runner prints the request body without a checkout or a run.

When the run finishes, score it:

```bash
node tools/review-bench/dist/main.js score --case t4-pipeline \
    PROJECT_ROOT/.aio/runs/RUN_ID

```

Replace the following:

- `PROJECT_ROOT`: the root folder of the project that ran the review.
- `RUN_ID`: the run ID that the runner printed.

To compare the finder templates, start the same case with each template and
otherwise the same options. For example, to measure the find stage under the
`checklist` template:

```bash
node tools/review-bench/dist/main.js run --case t4-pipeline \
    --project PROJECT_ID \
    --budget-tokens 7000000 --budget-calls 60 --budget-minutes 120 \
    --stop-after find --finder-template checklist \
    -- --depth standard --vendor claude

```

To measure the requirements inventory, start the same case with and without
`--requirements-inventory` after `--`, with the owner's brief as the
statement of intent. For example, the arm with the inventory:

```bash
node tools/review-bench/dist/main.js run --case t4-pipeline \
    --project PROJECT_ID \
    --budget-tokens 8000000 --budget-calls 60 --budget-minutes 120 \
    --stop-after find --intent-file BRIEF_FILE --finder-template checklist \
    -- --depth standard --vendor claude --requirements-inventory

```

Replace `BRIEF_FILE` with the path of the case's brief. The record of each
run notes whether it took the inventory, the `results` table shows
`inventory` in its settings, and `compare` lists the setting when two runs
differ. The inventory call's prompt has the kind `requirements`.

A read-only run under the `checklist` template triages its P3 findings in one
call. To send each P3 cluster to a disprover instead, so that P3 findings can
reach `confirmed` on their own evidence, add `--verify-floor P3` after `--`.

To compare variants, decide the rule before the runs. For example, adopt a
change when, on both cases, the key bugs in the top 10 don't drop and weighted
tokens fall by 30% or more. Run each variant at least three times before you
trust a difference of one bug.

## Rebuild the bundles

The bundles hold the source repositories' full history up to the tip,
author identities included, so Git ignores them. To rebuild a bundle from its
source repository, run the following command in the repository root:

```bash
node tools/review-bench/dist/main.js bundle --case CASE_ID --source SOURCE_REPO

```

Replace the following:

- `CASE_ID`: the case, `t4-pipeline` or `t4-baseline`.
- `SOURCE_REPO`: the path of a clone that holds the case's base and tip
  commits.

The command only reads the source repository. It copies the two commits to a
temporary repository, names them `bench-base` and `bench-tip`, and writes and
verifies the bundle. A checkout from the bundle checks that both branches
match the commits in the `case.json` file.
