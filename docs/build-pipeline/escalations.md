# Escalations

An escalation is a decision that a build can't make inside its build plan.
This page describes what escalates, what an escalation pauses, and how the
Project manager resolves one with the `aio-build` command. For the design
behind it, see the "Escalations" section of
[Build pipeline design](design.md).

## What an escalation holds

The engine writes each escalation to a file in the
`.aio/builds/SLUG/escalations/` directory, such as `E1.json`, and lists it
in the build's `STATUS.md` file. Replace `SLUG` with the build's short name.
The file holds the following fields:

- `kind`: the condition, from the list in the next section.
- `level`: who decides, `project_manager` or `owner`.
- `taskId`: the task that escalated, or `null` for a build step.
- `tasks`: the tasks the escalation pauses.
- `runId`: the build's review run, for an escalation about that run.
- `summary` and `details`: what happened, and what the resolver needs, such
  as the last gate report and the attempt and diagnosis files.
- `status`: `open` or `resolved`, and the `resolution` once it's resolved.
- `defectNote`: the engine defect note, when the resolution named an
  engine defect as the cause. For details, see
  [Engine defects](#engine-defects).
- `criteria`: for an escalation of the criteria trace, the UI check, or a
  tests first round, the criteria that the step can't prove, which a `park`
  resolution can name. For details, see [Park](#park).
- `parkedCriteria`: for the release ready escalation that holds the push,
  the parked criteria that wait for the owner's acceptance.

## What escalates

| Kind | Condition | Level |
| :--- | :--- | :--- |
| `attempt_cap` | A task fails its task gate on every attempt. The details list the attempt files and the Debugger's diagnosis files. | Project manager |
| `oscillation` | A task breaks an earlier task's test again. | Project manager |
| `unowned_files` | A task's attempt passes the plan's test, type check, and lint commands, but changes files outside the task's owned files, which the engine puts back. The details name each file and the task that owns it, if any. The engine raises it on the first such attempt instead of spending the task's other attempts. | Project manager |
| `agent_call` | An agent call fails twice, a vendor refuses it, or it needs a decision; or a team chat message can't be delivered. A call that stops at its time limit or at the model's output limit says so in its reason. | Project manager |
| `placement` | A seat can't be placed, such as a placement that breaks the single-vendor setting. | Project manager |
| `specialty` | A task's specialty pack can't be loaded. | Project manager |
| `preflight` | A setup command of the plan fails, or a test, type check, or lint command of the plan can't run, at preflight or when the engine runs the setup again after a container restart. The details hold each command's output tail. Resolve a hand repair with `retry --setup "COMMAND"`, so that the next restart replays it. | Project manager |
| `contracts` | The Contracts step's Developer fails the task gate on every attempt. The details list the attempt files. | Project manager |
| `tests_first` | The Test engineer's tests fail the engine's checks in every round, a round after the third makes no progress, the revision after the coverage check fails the checks, or the plan lists no test paths. The round cap grows with the number of criteria; see [Tests first](design.md#tests-first). | Project manager |
| `brief_tests` | The Brief tester's suite fails the engine's checks in three rounds, the Test engineer doesn't fill the adapter in two rounds, or the build still fails a brief test after two Developer fix calls; a retry gives as many again. Or the Developer disputes a brief test: the owner decides, with `retry` to keep the test, or `clarify` with a reading that the Brief tester applies. See [Brief tests](design.md#brief-tests). | Project manager; owner for a disputed test |
| `harden` | Before the review, the build branch still fails from a fresh clone after two Developer fix calls, the environment keeps that check from running, the UI check finds no passing test for a UI check criterion in two rounds, or a bug found in use is still open after two Developer fix calls. Or the Developer disputes the test of a bug found in use: the owner decides, with `retry` to keep the test, or `clarify` with a reading that the Test engineer applies. See [Harden](design.md#harden). | Project manager; owner for a disputed test |
| `review` | The build's review run doesn't report the diff clean. | Project manager |
| `release_ready` | After the review, the fresh-clone check or the UI check fails as at harden, a criterion has no passing locked test, the brief tests or the final gate still fail after the Developer's fix calls, the push or CI loop stops, the plan has no push answer, or a parked criterion holds the push until the owner accepts it. | Project manager; owner for the push answer and parked criteria |
| `missing_secret` | The project doesn't give the build a secret that the plan lists, which preflight checks with the secrets broker, or a Developer reports a secret it can't reach. | Owner |
| `missing_service` | A Developer reports an external service that it can't reach. | Owner |
| `question_cap` | An agent asks more questions about a task than the plan's question cap allows. The question goes to the Project manager, and the details hold it. See [Questions](team-chat.md#questions). | Project manager |
| `test_dispute` | A second test dispute about one test, or a third in one task, which the Project manager rules on; or a Test engineer's fix that changes what a criterion means, which the owner decides. For details, see [Test disputes](test-disputes.md). | Project manager; owner for a criterion change |
| `contract_dispute` | A second contract dispute about one contract file, or a third in one task, which the Project manager rules on. For details, see [Contract disputes](test-disputes.md#contract-disputes). | Project manager |
| `set_aside` | A paused task's saved work no longer applies on top of the tasks that ran since. The patch stays in the task's directory. | Project manager |

A single-session build runs no Contracts step, no tests first, no UI check,
and no criteria trace, so it raises no `contracts` or `tests_first`
escalation, and no `harden` or `release_ready` escalation for a criterion
without a passing locked test.

When the fresh-clone check escalates, the details hold its report: each
command that ran in the clone, and the output of each one that failed. A
retry gives the Developer two more fix calls, and `--own FILES` gives them
files outside their paths, such as a missing configuration file. When the
summary says that the check couldn't run, the environment blocked it, such
as a port in use, and no fix call ran. Free the port or fix the clone, and
then retry.

When the UI check escalates, the details list each criterion without a
passing test and the output of each test that failed. A retry gives the
Test engineer two more rounds. When a criterion's test belongs outside the
plan's test paths, such as an `e2e` folder, give the files with `--own`; for
example, run the following command:

```bash
aio-build resolve SLUG ESCALATION retry --own tests/e2e/checkout.spec.ts

```

Replace `SLUG` with the build's slug, `ESCALATION` with the escalation's ID,
and `tests/e2e/checkout.spec.ts` with the files, separated by commas. A
release ready escalation raised before the pull request description exists,
such as the UI check's, retries without the owner's push answer.

When the final gate before release fails, the engine first sends the gate's
report to a Developer call, which can change any file the plan's tasks own
or the build changed, and runs the gate again. After two fix calls that
leave the gate failing, the step escalates, and the details say how many
fix calls ran. A retry of that escalation gives the Developer two more fix
calls before the gate escalates again. The engine puts back a fix call's
changes outside those files and its changes to a locked test beyond the
test's formatting.

The final gate runs the plan's full commands as CI does, with no base to
compare against: a known failing test or a type check or lint failure that
the base already had at preflight fails it, though the task gates let it
pass. The fix calls also get the existing files that such an inherited
failure names, such as a file that the formatter check reports, and their
report lists the inherited failures. When an inherited failure remains
after the fix calls, the escalation's summary says that the base branch
already had it, and its details list it. Resolve the escalation in one of
these ways:

- To give the Developer more fix calls, retry, with `--own FILES` for files
  that the failure needs and that no fix call may change.
- When the build can't fix the failure, such as a test that fails only in
  the box, hand the escalation to the owner. The owner accepts the
  inherited failures with a decision that changes the scope:

  ```bash
  aio-build resolve SLUG ESCALATION retry --owner --changes scope --note "THE OWNER'S ANSWER"

  ```

  The final gate then excuses the baseline's failures, as the task gates
  do, and the pull request lists them as known failing tests.

An agent call that runs past its time limit, or that the vendor stops at
the model's output limit, such as Codex's `max_output_tokens`, fails with a
reason that names the limit. Its retry, and any later call under the same
call key, such as the one after a retry of the `agent_call` escalation,
gets a note that asks for a short answer. To set the time limits, see the
`calls` field in [Policy file](../policy.md#fields).

A build's review run moves a role off a vendor whose quota has no reset
time, without an escalation. When no other vendor can take the role, the
run stops at a `ceiling` decision, which becomes a `review` escalation. For
details, see the "Limits and usage" section of
[Build pipeline design](design.md#limits-and-usage).

A Developer never works around a missing secret or service, for example
with a mock that ships. It stops and reports the gap in the `blocked` field
of its answer, and the engine skips the task gate for that attempt.

## What an escalation pauses

An escalation with a task pauses that task and every task that depends on
it. The engine sets the task aside, so the next task starts from a worktree
without its unfinished work, and then runs the tasks that don't depend on
it. The paused task gets its work back when it runs again. A test that one
of the task's disputes amended stays on the branch, because the test lock
holds it as amended.

When the saved work no longer applies, such as after a change by hand to
the same lines, the engine leaves the worktree as it is and raises a
`set_aside` escalation that names the patch file. Apply the patch by hand
and commit it before you retry to keep the work. A retry without it starts
the task from the worktree as it is.

The build waits, with the `waiting_escalation` status, once no task can run.
An escalation without a task, such as a preflight or review escalation,
makes the build wait right away.

A box stop pauses the work that goes on beside an escalation, and it also
pauses a build that waits for one. A resolution of a paused build records
the decision but doesn't resume the build: the box start, or a resume
request, does. A build that an open escalation without a task holds goes
back to waiting when it resumes.

## Resolve an escalation

To resolve an escalation and resume what it paused, run the following
command:

```bash
aio-build resolve SLUG ESCALATION ACTION [OPTIONS]

```

Replace the following:

- `SLUG`: the build's short name, such as `cart-total`.
- `ESCALATION`: the escalation's ID, such as `E1`.
- `ACTION`: one of the following:
  - `retry`: runs the paused work again. A task goes on with its next
    attempt and gets four more, and so does the Contracts step. Tests
    first gets a new set of rounds, by the same round cap as its first
    set. A
    failed review run continues. A review run that ended without
    reporting the diff clean, or a push and CI loop that ended without a
    clean pull request or was cancelled, gets a new review run, which
    reviews the diff again before it pushes. The same happens when the run
    manager no longer knows the build's review run.
  - `reorder`: sets the order of the tasks that aren't done, with
    `--order T2,T1`, and then retries. Each task must still come after the
    tasks it depends on.
  - `clarify`: adds the clarification in `--note` to the task's next
    attempt, and then retries. An escalation without a task, such as from
    tests first, the brief tests, harden, or release ready, gives the note
    to every later agent call of the step that raised it, the Brief tester
    included.
    Use it only for what the plan already implies.
  - `decide`: answers the decision that the build's review run waits for,
    with `--decision resume`, `--decision resume_waive --waive F-1,F-2`, or
    `--decision cancel`, and then retries.
  - `escalate`: hands the escalation to the owner, with the reason in
    `--note`.
  - `park`: parks the criteria in `--criteria` of a `tests_first`, `harden`,
    or `release_ready` escalation whose work is done but whose proof an
    engine defect keeps the engine from tracing or locking. Needs
    `--engine-defect` and `--note`. The build goes on without a pause. For
    details, see [Park](#park).

To name an engine defect as the escalation's cause, add `--engine-defect`.
For details, see [Engine defects](#engine-defects).

With `retry` or `clarify`, `--own FILES` gives the escalation's task more
files to change from its next attempt on, separated by commas, such as
`--own packages/contracts/src/api.ts`. Use it when the task needs a file that
the build plan left out of its owned files, such as after an
`unowned_files` escalation. The engine adds the files to the
task's owned files in the build's `plan.json` file and records them in the
resolution. It refuses a test path, which only the Test engineer changes,
and a file that another unfinished task owns.

`--own` also gives files to a build step without a task, through its own
escalation:

- `contracts`: the Contracts step may change the files from its next
  attempt on, test paths included, such as an existing route catalog test
  that needs a case for each new route. The engine refuses a test path
  that doesn't exist yet, because tests first writes new tests.
- `tests_first`: the Test engineer may change the files from the next
  round on, such as a test helper outside the test paths. The test lock
  covers the files the Test engineer changes.
- `brief_tests`: the Developer fix calls for failing brief tests may change
  the files.
- `harden`: the Developer fix calls of the fresh-clone check and of the bugs
  found in use, and the Test engineer's calls, may change the files. Release
  ready's runs of the fresh-clone check and the UI check may change them
  too.
- `release_ready`: the UI check's Test engineer, and the Developer fix calls
  of the fresh-clone check, the final gate, and the brief tests' second run,
  may change the files.
- `review`: the fixer of the next review run that the step starts may
  change the files, such as a helper that a confirmed finding's fix needs
  and that no task owns. The fixer's task context lists them. A retry of a
  run that failed continues that run, whose fixer keeps its first context,
  so the files reach the fixer only when the step starts a new run, after
  a run that ended or was cancelled.

The engine refuses a locked test for any step. It records the files in the
resolution, in the build's `state.json` file, and the step adds the files
of every resolved escalation of its kind to the paths its seat may change.
The engine refuses `--own` for any other escalation without a task.

The Contracts step escalates as `contracts` after the first attempt that
fails only on existing files it can't change, or that passes but changed
such files, instead of after its last attempt. The escalation's summary
and details name the files and the `--own` option that gives them. For
example, for a route catalog test that needs a case for a new route, run
the following command:

```bash
aio-build resolve SLUG ESCALATION retry --own packages/server/test/api/routes.test.ts

```

Only the box that started the build can resolve its escalations. The
engine records the resolution in the escalation file and the build state,
and resumes the paused tasks. It refuses a resolution that doesn't
fit the escalation, such as `reorder` for an escalation without a task, and
a second resolution of one escalation. It also refuses to run a `placement`
escalation's work again while the build plan places a seat on a vendor that
the single-vendor setting excludes, because the seat would fail the same
way. The refusal names the plan field to change, such as
`placements.developer.vendor`, for a new build. A build start or a plan
freeze refuses such a plan up front, so only a build that an older engine
started can reach this.

### Engine defects

Some escalations come from a defect in the engine, not from the task: for
example, a gate that reads the wrong output, or a build that stalls with
nothing running. The Project manager doesn't fix the engine in the build's
session, because engine work fills its context and costs the build's
tokens. A separate session fixes the engine instead.

To resolve such an escalation, name the cause with `--engine-defect` and
describe the defect in `--note`, along with the action the build needs once
the engine is fixed:

```bash
aio-build resolve SLUG ESCALATION retry --engine-defect --note "DEFECT"

```

Replace `DEFECT` with what is wrong, where, and the evidence.

The engine then does the following:

1. Resolves the escalation and records `cause: engine_defect` in its
   resolution.
2. Writes the engine defect note to the
   `.aio/builds/SLUG/engine-defects/ESCALATION.md` file, with the
   description, the escalation's summary and details, and what the
   separate session does. The escalation's `defectNote` field names the
   file.
3. Pauses the build, with `pausedBy` set to `engine_defect`, and names the
   note in the build's `STATUS.md` file.

The note also records the version of the engine that ran the build, on
its `- Engine:` line. `aio-build status SLUG` prints the version of the
engine that runs on its `Engine:` line, and `--json` gives it as the
`engine` field. The engine reads its version when it starts, so after a
package install the line changes once the engine restarted. When the two
versions differ, a new engine runs.

No agent runs while the build waits. A box start doesn't resume the
build: only the owner's resume does, once the engine fix is installed. The
resolution's action then runs, and the build continues as after any other
resolution. The engine refuses `--engine-defect` without `--note`, and with
the `escalate` action.

The API takes the cause as `"cause": "engine_defect"` in the resolve
request.

### Park

An engine defect in a proof step can keep the engine from proving work that is
done: for example, a UI check that refuses a round over an entry that names
no test, though the criterion's test passes. The proof steps are tests
first, the UI check at harden, and the UI check and the criteria trace at
release ready. A pause and an engine
reinstall for such a defect cost more than the defect. Park the criteria
instead, and the build goes on.

To park criteria, run the following command:

```bash
aio-build resolve SLUG ESCALATION park --criteria IDS --engine-defect --note "DEFECT"

```

Replace the following:

- `SLUG`: the build's short name.
- `ESCALATION`: the escalation's ID. Its `criteria` field must name each
  criterion that you park.
- `IDS`: the criterion IDs to park, separated by commas, such as `AC3,AC4`.
- `DEFECT`: what is wrong in the engine, where, and the evidence.

The engine then does the following:

1. Resolves the escalation with the `park` action and writes the engine
   defect note, as for any engine defect. The build doesn't pause.
2. For a `tests_first` escalation, locks the last checked round as it is:
   each test that passed the red check, and each test of a parked
   criterion. No new round runs, and the step skips the coverage check.
3. For a `harden` escalation, goes on to the review, or first runs new UI
   check rounds for the criteria that you didn't park.
4. At release ready, skips the UI check for the parked criteria, and runs
   the criteria trace. For each criterion that no locked test proves, the
   trace also runs the tests that the engine's records list for it, from
   the test lock, both steps' UI check rounds, and the tests first rounds, whose
   file mentions the criterion's ID. A parked criterion counts as parked
   when one of those tests passes, or when the owner parked it. The
   `release/trace.json` file marks it `parked`, with those tests, and the
   `release/trace-run.json` file holds the trace's last run, pass or fail.
5. Lists the parked criteria first in the pull request description and in
   the release ready digest, under "Unproven criteria".
6. Holds the push while a parked criterion has no acceptance from the
   owner. The step raises a `release_ready` escalation for the owner,
   whose `parkedCriteria` field names those criteria. A build whose push
   answer is `no` finishes with the parked criteria listed.

The engine refuses a park in the following cases:

- The escalation comes from a step that writes the work, such as a task's
  `attempt_cap` or `agent_call` escalation. Its engine defect still pauses
  the build: resolve it with `retry --engine-defect`, as
  [Engine defects](#engine-defects) describes.
- The escalation names no criteria, such as a fresh-clone check or final
  gate escalation, where the work itself fails, or an
  escalation that an engine from before parking raised. Retry it, and park
  the escalation that the step raises.
- At harden and at release ready, no test that mentions the criterion passed
  in its last run, in the last UI check round or the last trace run. Park is for proof
  that the engine can't trace, not for work that fails.
- In tests first, no code exists yet, so no test can pass. The last round
  needs a test that names the criterion, in a file that mentions its ID,
  and the trace at release ready needs a test that mentions it to pass. The
  park locks the last round, so each criterion that it doesn't name needs
  a test there that passed the red check.

- The escalation names bugs found in use in its `bugs` field. An open bug is
  work that fails. See [Known bugs](#known-bugs).

The owner can park a criterion without a passing test, with `--owner`.

A park at harden comes before the review, whose fixes can break the test
that the park stands on. The criteria trace then names the criterion again
in a `release_ready` escalation, and says that the park doesn't stand. A
retry of that escalation ends the park, and the UI check tries the
criterion again at release ready.

Only the owner accepts a parked criterion, as only the owner accepts a
failure that the base already had. Ask the owner, then relay the owner's
answer on the escalation that holds the push:

- To accept parked criteria, run the following command:

  ```bash
  aio-build resolve SLUG ESCALATION retry --owner --changes scope --criteria IDS --note "THE OWNER'S ANSWER"

  ```

  Without `--criteria`, the owner accepts every criterion that the
  escalation names. A criterion left out holds the push again. The pull
  request description says which parked criteria the owner accepted. An
  acceptance of parked criteria doesn't accept a failure that the base
  already had.
- After a separate session fixes the engine and the fix is installed, run
  the trace again:

  ```bash
  aio-build resolve SLUG ESCALATION retry --owner

  ```

  The engine runs the UI check and the criteria trace again, and the parks
  and acceptances before it no longer count. A criterion that the trace
  still can't prove escalates again.

An owner's park with `--changes scope` also accepts the criteria it parks.

### Known bugs

A `harden` escalation names the bugs found in use that are still open in its
`bugs` field, and so does a `release_ready` escalation when a review fix
brought one back. The Project manager can retry the fix. Only the owner can
accept a bug as known. Ask the owner, then run the following command:

```bash
aio-build resolve SLUG ESCALATION retry --owner --changes scope --bugs IDS --note "THE OWNER'S ANSWER"

```

Replace `IDS` with the bugs' IDs, separated by commas, such as
`BUG:1,BUG:3`. Without `--bugs`, the owner accepts every bug that a `harden`
escalation names. A `release_ready` escalation needs `--bugs`, because the
same command without it accepts the failures that the base already had. A bug
that you leave out gets new fix calls.

The engine takes an accepted bug's test out of the branch and the test lock,
and the digest and the pull request list the bug under "Known bugs".

### Decisions for the owner

A decision that changes the acceptance criteria, the scope, or the
milestones belongs to the owner. Name the parts that a decision changes
with `--changes`, such as `--changes criteria,scope`. When the list names
one of these parts, the engine doesn't resolve the escalation. It marks the
escalation for the owner and records why. A change to `contracts` or
`architecture` stays with the Project manager, after a planning meeting.

An escalation for the owner takes only the owner's decision. Ask the owner,
then relay the answer with `--owner`, for example:

```bash
aio-build resolve cart-total E1 retry --owner --note "The secret is ticked."

```

For a release ready escalation about the push answer, ask the owner whether
the build can push its branch and open its pull request, and then pass
`--push yes` or `--push no` with `--owner`. The engine records the answer in
the build plan.

The engine's API takes the same request at
`POST /api/v1/builds/SLUG/resolve`.

The owner can also resolve an escalation in the Boxes app: on the Builds
page, select the build, and then click **Resolve** next to the escalation
in the **Open escalations** list. The app sends the decision as the
owner's, through the server's `POST /api/v1/builds/BUILD_ID/resolve` route.
