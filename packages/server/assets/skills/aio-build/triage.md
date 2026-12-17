# Triage escalations and digests

Read this when an `[aio-build SLUG ID]` pointer arrives or `aio-build inbox
SLUG` lists a waiting item. Each item names a file; read it first.

## Escalations

An escalation file (`escalations/EN.json`) holds `kind`, `level`, `taskId`,
`tasks` (what it paused), `summary`, `details`, and `status`. The `level`
decides who answers.

### Level `project_manager`: you decide inside the plan

Resolve anything the frozen plan already covers, with
`aio-build resolve SLUG EN ACTION`:

| Situation | Action |
|---|---|
| A transient failure: `agent_call`, a flaky `preflight` command, an `attempt_cap` whose diagnosis files show the next attempt can pass | `retry` |
| A `preflight` escalation that you fixed by repairing the environment by hand, such as a link that a setup command needs | `retry --setup "COMMAND"`, where `COMMAND` is the shell command that made the repair. The engine adds it to the plan's setup commands, before the plan's own, so the setup after a container restart replays it. A repair that isn't passed this way is lost at the next restart |
| A `preflight` escalation whose summary says "after a container restart" | The engine ran the setup commands again because the box restarted, and one failed or a command can't run. Repair the environment, then `retry --setup "COMMAND"` |
| A task needs work from a task that hasn't run yet | `reorder --order T2,T1` |
| The agents misread something the plan implies, a `question_cap` whose answer the plan holds, or a test dispute you rule on | `clarify --note "THE ANSWER"` |
| A test dispute where the locked test stays as it is | `retry` |
| A `contract_dispute` you rule on | `clarify --note "THE RULING"`: the Contracts step's Developer applies it to the contract. `retry` keeps the contract. A change that the architecture doesn't already imply needs a planning meeting first |
| A task needs a file that the plan left out of its owned files, such as an `unowned_files` escalation, or a gate that put back its changes to a file no unfinished task owns | `retry --own FILE,FILE` or `clarify --note "WHY" --own FILE` |
| A `contracts` escalation that names existing files the Contracts step can't change, such as a route catalog test that needs a case for a new route | `retry --own FILE,FILE`; the step may change them, test paths included, from its next attempt on |
| A `tests_first`, `harden`, or `release_ready` escalation whose `criteria` field names criteria, where the work is done but an engine defect keeps the engine from proving it, such as a UI check that refuses a passing test | `park --criteria IDS --engine-defect --note "WHAT IS WRONG"`: see "Park proof that the engine can't trace" |
| A `release_ready` final gate escalation whose summary says that the base branch already had a failure | CI fails on it too, so the build isn't release ready: `retry`, with `--own FILE` for a file the fix calls can't change. When the build can't fix it, such as a test that fails only in the box, hand it to the owner, who accepts it with `retry --owner --changes scope` |
| A `brief_tests` escalation whose suite, adapter, or fix calls ran out of rounds | Read the round or run file that `details` names. `retry` gives the seat as many rounds again; `clarify --note "THE ANSWER"` adds your note for the Brief tester. A brief test that fails because the code misses the owner's words needs a code fix, not a changed test |
| A `harden` escalation that says the build branch doesn't work from a fresh clone | The branch fails in an empty clone after two Developer fix calls, before the review. Read the report in `details`, then `retry`, with `--own FILE` for a file the fix calls can't change, such as a missing configuration file. It names no criteria, so it takes no `park` |
| A `harden` or `release_ready` escalation that says the fresh-clone check couldn't run | The environment blocked the check, such as a port in use, and no fix call ran. Free the port or fix the clone, then `retry` |
| A `harden` or `release_ready` escalation whose `bugs` field names bugs found in use | The Developer's fix calls ran out, so the bugs are still open. Read `details`, then `retry` for two more fix calls, with `--own FILE` for a file they can't change. It takes no `park`. To ship with a bug, ask the owner: see "Level `owner`: the owner decides" |
| A `harden` escalation that says a process holds a port | Something outside the engine's clone uses the product's port. Stop it, then `retry`: the round goes on from its last finished part |
| A `harden` escalation that names UI check criteria without a passing test | `retry`, with `--own FILE` when the test belongs outside the plan's test paths, such as an `e2e` folder. When the test passes and the engine refuses it, see the `park` row |
| A `tests_first`, `brief_tests`, `harden`, `review`, or `release_ready` escalation whose seat needs a file outside its paths, such as a test helper, or a helper that a review fix needs | `retry --own FILE` or `clarify --note "WHY" --own FILE` |
| An `unowned_files` escalation for files that the task doesn't need | `clarify --note "WHY"` |
| The build's review run waits for a decision (`review`) | `decide --decision resume`, `resume_waive --waive F-1,F-2`, or `cancel` |
| The answer changes the acceptance criteria, the scope, or the milestones | ask the owner first; then `retry --owner --changes criteria,scope` with their answer |
| Anything you can't answer from the plan | `escalate --note "WHY"`, then ask the owner |

When the engine itself raised the escalation, the cause is an engine
defect: see the next section.

For `attempt_cap` and `oscillation`, read the attempt and diagnosis files
that `details` lists before you choose; a third identical failure needs a
clarification or the owner, not another retry. A change to contracts or
architecture is yours only after a planning meeting on it.

### Engine defects: pause, write the note, don't fix

An engine defect is a fault in AI Orchestrator, not in the task: for
example, the gate reads the wrong output, a step loses a file, a resolution
the docs allow is refused, or the build stalls with nothing running. Don't
fix, patch, or debug the engine in this session; that work belongs to a
separate session. Resolve with the action the build needs once the engine
is fixed, name the cause, and describe the defect:

```bash
aio-build resolve SLUG EN retry --engine-defect --note "WHAT IS WRONG, WHERE, AND THE EVIDENCE"

```

The engine writes the engine defect note to `engine-defects/EN.md` in the
build directory, names it in `STATUS.md`, and pauses the build. Tell the
owner the note's full path and that a separate session must fix the
engine. Resume with `aio-build resume SLUG` only when the owner says the
fix is installed, or when the `Engine:` line of `aio-build status SLUG`
differs from the note's `- Engine:` line (see "Tell which engine runs" in
the `SKILL.md` file); the resolution then runs, and the build continues.

### Park proof that the engine can't trace

When a proof step's escalation names criteria in its `criteria` field, and
the work is done but an engine defect keeps the engine from tracing or
locking the proof, park the criteria instead of pausing the build:

```bash
aio-build resolve SLUG EN park --criteria AC3,AC4 --engine-defect --note "WHAT IS WRONG, WHERE, AND THE EVIDENCE"

```

The engine writes the engine defect note and the build goes on. Tell the
owner the note's full path, as for any engine defect. The release ready
digest and the pull request list the parked criteria first, under
"Unproven criteria".

The engine refuses a park unless a test that mentions each criterion
passed in its last run, at harden or at release ready; in tests first, the
last round needs a test that names it. After a park at harden, a review fix
can break that test: the trace at release ready then names the criterion
again, and a `retry` ends the park and runs the UI check for it. Don't park work that fails: when the code
doesn't do what a criterion says, retry. A defect in a step that writes
the work, such as a task's attempts, still pauses the build: use `retry
--engine-defect`. When the refusal names a criterion that only the owner
can judge, hand the escalation to the owner, who can park it with
`--owner`.

Before the push, the build raises a `release_ready` escalation for the
owner whose `parkedCriteria` field names the parked criteria. Ask the owner
whether to accept each one, then relay the answer:

- Accept: `aio-build resolve SLUG EN retry --owner --changes scope --criteria IDS --note "THE OWNER'S ANSWER"`.
- After the engine fix is installed: `aio-build resolve SLUG EN retry
  --owner`. The engine runs the UI check and the trace again, and earlier
  parks no longer count.

### Level `owner`: the owner decides

`missing_secret`, `missing_service`, a test fix that changes what a
criterion means, a brief test or the test of a bug found in use that the
Developer disputes (`brief_tests` or `harden` at the owner level), the push answer of `release_ready`, the push that
waits for parked criteria (`release_ready` with `parkedCriteria`), and every
escalation you handed up. Tell the owner the summary and the choice in plain words,
then relay the owner's answer word for word:

- `aio-build resolve SLUG EN retry --owner --note "THE OWNER'S ANSWER"`
- Accept a criterion change: add `--changes criteria`.
- Known bug: ask whether the build can ship with the bugs in the `bugs`
  field. To accept them, run `aio-build resolve SLUG EN retry --owner
  --changes scope --bugs BUG:1,BUG:3 --note "THE OWNER'S ANSWER"`. Their tests
  leave the build, and the pull request lists them under "Known bugs".
- Disputed test of a bug found in use: ask whether it's a bug. To keep the
  test, run `aio-build resolve SLUG EN retry --owner`. When the bug or its
  test is wrong, run `aio-build resolve SLUG EN clarify --owner --note "THE
  OWNER'S READING"`: the Test engineer changes the test or withdraws the bug.
- Push answer: `aio-build resolve SLUG EN retry --owner --push yes|no`.
- Disputed brief test: ask whether the test reads the brief right. To keep
  it, run `aio-build resolve SLUG EN retry --owner`. To change it, run
  `aio-build resolve SLUG EN clarify --owner --note "THE OWNER'S READING"`,
  and the Brief tester amends the suite to match.

A missing secret or service gets fixed by the owner, never worked around:
name the secret, and point the owner to the box's **Secrets (project)**
section.

The triage is done when `aio-build inbox SLUG` lists no escalation that
waits for your answer, and the owner knows about each one that waits for
theirs.

## Digests

- **Milestone digest** (`digests/milestone-ID.md`): tell the owner in a few
  lines which milestone finished, the tasks and their attempts, the usage
  by seat, and any escalation or plan change flag. Ask whether to continue
  only when the owner asked to pause after milestones.
- **Hand-off** (`handoffs/milestone-ID.md`): the state that a fresh
  session starts from. Follow "The hand-off at each milestone" in the
  `SKILL.md` file.
- **Release ready** (`digests/release-ready.md`): tell the owner the branch,
  the pull request if the build opened one, and the owner checks it lists.
  The build never merges.

## Other messages

- **Plan change flag:** `aio-build decisions SLUG` shows owner posts that
  contradict the criteria. Ask the owner whether to change the criteria or
  withdraw the post.
