# Changelog

This file lists the notable changes in each AI Orchestrator release. The release
workflow copies a version's section into its GitHub release, so each
section's heading must have the form `## [X.Y.Z]`.

## [Unreleased]

## [3.38.0] - 2026-12-20

### Added

- In a medium or large pipeline build whose plan has a start command, the
  `harden` step has an agent use the finished product in a throwaway clone
  and write a failing test for each bug. The engine runs each test twice,
  locks the ones that hold, and gives the bugs to the Developer, with at most
  two fix calls in each round. A large build gets a second round after a high
  or medium bug. The review's intent, the digest, and the pull request list
  what the agent found, and release ready's final gate runs each bug's test
  again.
- The owner can accept a bug that is still open as known, with `aio-build
  resolve SLUG ESCALATION retry --owner --changes scope --bugs IDS`. Its test
  leaves the build, and the pull request lists it under "Known bugs".
- An agent call can have a cap on its input tokens, which the engine enforces
  while the call runs. Each call that uses the product stops at 3 million.
- `tools/explore/explore.mjs` runs the call that uses the product alone,
  against a repository and a build plan.

## [3.37.0] - 2026-12-20

### Added

- A build runs a `harden` step between the brief tests and the review, in
  every flow and size. The fresh-clone check runs there, so the review reads
  the Developer's fixes for a branch that doesn't install, start, or build
  from an empty clone. In a pipeline build, the UI check runs there too, so
  a test for each UI check criterion joins the test lock before the review.
  Records are under `harden/` in the build directory. A check that runs out
  of fix calls or rounds, or that the environment blocks, raises a `harden`
  escalation, which takes `retry`, `--own FILES`, and `--engine-defect`. A
  UI check escalation also takes `park`.

### Changed

- Release ready runs the fresh-clone check again, because the review's fixes
  can break it, with records and fix calls of its own. It runs the UI check
  only for a criterion that still has no locked test, such as in a build
  that an older engine took past the `harden` step.
- A retry of an escalation that names a parked criterion ends the park, so
  the UI check tries the criterion again. Before, a park whose test a later
  fix broke kept the criterion out of the UI check, and each retry failed
  the same way.

## [3.36.0] - 2026-12-20

### Added

- `aio review start` warns when a run has no statement of intent, and such a
  run adds a notice that says so, whichever client started it. Without
  intent, reviewers judge the change only against its own code, comments,
  and tests.

## [3.35.0] - 2026-12-20

### Changed

- A Claude reviewer searches every file in scope for each flaw it finds,
  and reports each place the flaw appears as its own finding. The call that
  turns its review into findings splits a finding that names several places
  into one finding for each place, so verification and the fixer see every
  file. Every finder template also asks for one finding for each place that
  must change.
- A Claude reviewer reports a minor flaw that has a failure case as a `nit`
  instead of leaving it out, as the finder templates ask.

## [3.34.0] - 2026-12-18

### Changed

- A Claude reviewer of a file group or flow gets one brief, as an engineer
  asks for a review in a session: the assignment, the change, the project's
  rules, the method, and a checklist, in its prompt, under Claude Code's own
  system prompt. It reads the diff with Git and writes its review as
  Markdown, and a second call at the medium tier turns the review into
  findings. It makes no ledger follow-ups or continuations. The run record
  keeps each review in `rounds/N/reviews/`. The brief carries the checklist
  template's areas with all their questions.
- A Claude call with an answer schema is asked to call Claude Code's
  `StructuredOutput` tool once, not to answer with a JSON object as text.
  Told both, reviewers wrote most answers twice.

### Fixed

- Claude calls run at the account's effort. Claude Code ignores the
  account's top-level `effortLevel` for Sonnet when it comes from the user
  settings file, so Sonnet reviewers ran at medium and answered without
  reading a file. Every Claude call now passes `--effort`: the request's,
  else the account's for the call's model.
- A read-only or confined Claude call as the container user no longer
  loads the account's user settings, whose permission rules could widen
  its tool limits and whose hooks ran in it. It gets the account's model
  settings only, as a call as the review user does.
- A build's `events.jsonl` file keeps its events in the order the build sent
  them. Concurrent appends could write an earlier event after a later one.

## [3.33.0] - 2026-12-17

### Added

- `aio review start --codex-astra` runs a review's Codex calls on Astra
  (`gpt-6.3-astra`) at the large tier and Sol (`gpt-6.1-sol`) at the medium
  tier, in place of Sol and Terra. The Review app's launcher, the
  `aio-box-review start` and `aio-drive review start` commands, and the
  `aio-build plan` command take the option too. It lifts the block on Astra
  for that run or build only.

### Fixed

- Codex calls on `gpt-6.3` models get the reasoning effort levels that those
  models support.

## [3.32.0] - 2026-12-15

### Added

- A build's Project manager can park criteria that an engine defect keeps
  tests first or the release ready step from proving, with `aio-build
  resolve SLUG ESCALATION park --criteria IDS --engine-defect --note
  "DEFECT"`. The engine writes the engine defect note and the build goes
  on without a pause. The criteria trace marks the criteria parked with the
  tests that mention them, and the release ready digest and the pull
  request list them first, under "Unproven criteria". The push waits until
  the owner accepts each parked criterion with `retry --owner --changes
  scope --criteria IDS`, or reruns the trace after an engine fix with
  `retry --owner`. The engine refuses a park of a step that writes the
  work, and the Project manager's park of a criterion without a passing
  test that mentions it.
- The build replay harness: `tools/replay` exports a recorded build as a
  replay fixture, with the base tree, the frozen plan, and each agent call's
  answer and changes rebuilt from the branch history. The export strips host
  paths, account folders, and session IDs, and refuses a fixture that holds
  a secret. The engine's replay suite runs each fixture in the folder that
  `AIO_REPLAY_FIXTURES` names through the real engine with no model call,
  and checks the final status, each task's attempts, the escalation kinds,
  and the locked tests. A call that the fixture doesn't hold fails the
  replay and names its key. `replay cut` cuts a fixture at an escalation to
  check a past engine defect. CI runs the suite when a fixtures repository
  is set up.
- The engine passes each agent call's key to the vendor CLI as
  `AIO_CALL_KEY`, and the mock CLIs answer a response by its `key` and
  apply recorded `patches`.

## [3.31.14] - 2026-12-14

### Fixed

- The review account's `.claude.json` file and its `backups` folder no
  longer grow with every review run. At engine startup, the launcher's
  `reap` mode removes the file's entries for working folders that are gone,
  the temporary files of an interrupted write, and shell snapshots.

## [3.31.13] - 2026-12-14

### Fixed

- A failing test whose name counts, such as `merges 2 files`, and a lint
  problem whose message counts, such as Pylint's `Similar lines in 2
  files`, no longer pass for count lines, which the test baseline and the
  diagnostics comparison leave out.
- After an engine restart, a build step no longer reuses the head where an
  earlier failed turn stopped, which let the interrupted turn's commits go
  unchecked as other seats' work.
- A change to the shebang line of a locked JavaScript or TypeScript test no
  longer passes as formatting only.
- The engine never asks the broker for a setup token for a Claude child,
  including the `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` name that an
  account named `file-descriptor` maps to. A failed setup token read warns
  with the token's name, also after a child's warning for the same broker
  failure.
- A failing test's name keeps its numbers in gate failure lines, so a new
  failure such as `uploads 3 files` no longer passes as the known
  `uploads 2 files`. A baseline that an earlier engine saved still matches.
- A contract dispute that an earlier engine amended exempts the contract
  only for tasks that started before the amendment, not for every later
  task.
- Each disprover script's checkout gets its own copy of the setup's build
  output, such as `dist`, so a script that writes there no longer changes
  what another script reads. Dependency folders stay shared links.
- `aio review status` reports a conflict from the server unless it says the
  run's container is stopped, instead of hiding any conflict.
- In the review bench, a prompt's identity keeps template lines that follow
  a finding with no blank line, two `score` runs can no longer both take a
  stale results lock, and the time before a resumed run's first event no
  longer counts as active.

## [3.31.12] - 2026-12-14

### Changed

- The release workflow builds the container image before it builds the
  `.deb` file, so a broken image blocks a release.

### Fixed

- A build's failure fingerprint counts TypeScript's lowercase
  `error TS2305` lines. Before, a failing type check's fingerprint was only
  its exit code, so two different type errors in a row looked like the
  Developer was stuck on one problem.
- The UI test server behaves as the engine does for builds: a deleted build
  refuses later requests, a build waiting for an escalation can pause, a
  finished build refuses posts, and a hand-off to the owner leaves the
  escalation open.
- About 55 tests that passed with the code they guard broken now fail on
  that breakage, across the engine, the server, the contracts, and the
  apps.

## [3.31.11] - 2026-12-14

### Changed

- Prompt identities and key matching differ from earlier versions, so a
  review bench comparison against an earlier record can report changed
  prompts and different matches.

### Fixed

- A review rerun removes every ignored folder that the setup commands made,
  not only the first one.
- Review bench key terms match whole words. A term still matches its plural
  and a camelCase or underscore part, `term*` matches a prefix, and
  `/PATTERN/` is a regular expression. Before, a term also matched inside a
  longer word. The two sample keys use stems.
- Review bench results:
  - `saveResult` takes a lock file, so two runs that finish together both
    keep their records, and keeps a line it can't read.
  - The default results file inside a Git submodule is the superproject's.
  - Scoring reads every verify stage, including triage and sweep verdicts,
    and refuses a label that names an unknown finding or key entry.
  - The cost report skips a torn event line, and active time stops when a
    run goes idle or its event stream restarts.
  - The miss sort joins hunks and ledger entries in the same round, and
    decides each one from its own reviewer's entry.
  - A record's vendor comes from the calls that started when the request
    names no single vendor, and the record reader streams large event
    files.
  - Prompt identity replaces the run's ID and folder name, and leaves out
    finding text, so two runs of the same prompts compare as equal.
  - A comparison says whether an entry was added to or removed from the key.
  - The CLI refuses a budget that rounds to zero calls before the checkout,
    quotes `--dry-run` arguments for a shell, and names the engine URL when
    it can't reach the engine.
- The mock `claude` CLI honors `Edit` denials from `--disallowedTools` and
  counts the tokens of failed turns. The mock `codex` CLI finds a rollout in
  any date folder and keeps one rollout per thread.
- The e2e stack stops the processes it started when a start fails, and the
  build e2e test checks that another project can't see or pause a build.

### Removed

- The `tools/replay/cluster-replay.mjs` and `tools/replay/yield-replay.mjs`
  scripts, which had drifted from the engine's saved run format.

## [3.31.10] - 2026-12-14

### Fixed

- Flow detection keeps an `export const` line that calls `.from(`, names a
  schema-qualified table such as `"public"."users"` by its own name, reads
  Python's parenthesized imports over several lines, and follows path
  aliases such as `@/stores/filter` to a changed state module.
- The run preview shows a lean thorough run's reviewers at the large tier,
  as the run calls them.
- A later round's higher report of a confirmed finding no longer undoes the
  severity that a disprover changed.
- Answering an intent question no longer restarts the fix stage of a run
  that stopped after a stage at your request.
- Under review isolation, the engine can read the disprover's scripts back
  into the run record (mode 755, not 700).
- A disproof by design with a checked citation stands when its executed
  check shows the behavior, which it concedes.
- Resuming a run that an engine before 3.20 started removes the checkouts
  that engine left in the shared temporary folder.
- Moving a project's last box drops other boxes' drive grants for the
  deleted project, and an Edit Box save that sends back such a grant
  succeeds and drops it.
- The broker passes a review run's `dirty_tree` refusal on as `dirty_tree`
  (409), not as an internal error.
- The Builds table keeps its header in view as it scrolls.
- The Boxes app keeps **Resolve** off for "Resume and waive findings" until
  you name the findings, so an empty field no longer waives every unfixed
  finding.
- The Review app refuses to edit a repository's policy on a server that
  returns the project's file, which a server before 3.31.10 does, so a save
  can't overwrite the project's policy. The server names the repository in
  the result.
- The Review app lists the same folder again when you ask again, such as
  after a clone into it.
- `aio review findings` and `aio review status` work for a run whose
  container is stopped, without the coverage and rounds.

## [3.31.9] - 2026-12-13

### Fixed

- A question past the cap from a step's agent, such as the Test engineer in
  tests first, goes to the Project manager as a `question_cap` escalation
  that holds the build. It used to fail the agent's message and raise an
  engine defect instead.
- The usage watcher treats reset times up to 5 minutes apart as one
  window, so a vendor's rounding no longer repeats an alert. A window with
  no reset time alerts again once a window's length has passed. A late
  sample from a window that already reset alerts for nothing, and the zero
  that a manual usage clear records no longer looks like the start of a
  jump.
- A Project manager usage report that counts less than an earlier one from
  the same start, such as after its transcript went missing, no longer
  lowers the stored usage.
- A glob in a resolution's `--own` that covers a locked test or a test
  path is refused, as a test path is. Before, `--own 'test/**'` let a task
  or the Contracts step change tests.
- A task whose tests the plan lists by a glob gets its locked tests run in
  later tasks' gates, and a review run's change to one of them is filed
  under that task instead of under `review`.

## [3.31.8] - 2026-12-13

### Fixed

- The gate compares a failing type check or lint command with its baseline
  by each problem's file, rule, and message, and counts repeats. One more of
  a problem the baseline already had, in the same file or another, counts
  as a regression. A problem that only moved to another line, and a summary
  line such as Prettier's `Code style issues found in 2 files`, no longer
  count, so fixing some of the baseline's problems isn't a regression. A
  baseline that an older engine saved still compares by the lines it names.

## [3.31.7] - 2026-12-13

### Fixed

- The test lock accepts a change to a locked test as formatting only when it
  can prove it. A JavaScript or TypeScript test must parse to the same syntax
  tree with the same comments, so a reformat can no longer move an assertion
  into a comment, end a statement in a different place, or change the text
  of a regular expression, a multi-line string, or JSX text. Another
  language's test can change only in trailing whitespace, and a file that can
  hold a multi-line string, or whose indentation or trailing spaces carry
  meaning, takes no change. The engine image carries the TypeScript parser
  for the check.

## [3.31.6] - 2026-12-13

### Fixed

- A build's pause, resume, cancel, delete, and resolve requests run one at
  a time. A delete that comes in while a cancelled build resumes no longer
  removes the worktree under it, and a resolve during a cancel no longer
  starts a new drive on the cancelled build.
- A planning request that comes in while a status request looks the build
  up no longer reports that the build runs already.
- A build that the engine stopped part way through a step goes on safely
  after the restart:
  - A test or contract dispute whose amendment was committed finds that
    commit instead of failing on an empty commit, and locks the amendment
    once.
  - A test dispute that stopped after the Test engineer's lint fix locks
    the tests that the lint fix lists.
  - An owner-accepted amendment goes on from the commit it applies on,
    instead of committing it as task work.
  - A Contracts or tests first call that runs again keeps the head where
    its first turn began, so the interrupted agent's commits stay checked.
  - A Contracts failure whose escalation the stop left unraised raises it.
  - A brief tests fix call runs again under the same key without using up
    another attempt, and an interrupted adapter run doesn't reuse an earlier
    suite's passed round.
- A review run that stopped while a disprover checked a decline that triage
  routed to it checks the decline when it resumes.

## [3.31.5] - 2026-12-13

### Fixed

- Planning requests and the start of one build run one at a time, in the
  order they came in. Two first seat calls no longer open two planners, a
  start no longer slips in while a seat call or a meeting sets up, and a
  seat call that comes after a start is refused. A seat call or meeting
  claims the planner before its first wait, so a second one gets a
  `conflict` instead of sharing a meeting ID or clearing the first one's
  busy state.
- A second resolve of an escalation whose resolve is under way gets a
  `conflict`, instead of reopening its step a second time.
- Two requests that note the Project manager's sessions at once no longer
  lose one: the sessions file's writes queue per file.

## [3.31.4] - 2026-12-13

### Fixed

- A `clarify` note on an escalation that a step raised, such as from the
  Contracts step, tests first, the brief tests, a UI check, the review, or
  release ready, reaches every later agent call of that step. Only the
  tasks step and the Contracts step's own escalations passed the note on
  before. Each escalation records the step that raised it.
- The release ready step runs the brief tests again when the branch moved
  since their last pass, such as after review fixes, instead of keeping
  the old pass.
- Tests first that opens again after an escalation gets a new coverage
  check for the round that passes, instead of the saved answer of the
  first check.

## [3.31.3] - 2026-12-13

### Fixed

- The redactor's scan of a cut-off private key ends a header at the next
  armor line, so text with many BEGIN lines takes one quick pass. A timing
  test failed the v3.31.2 release build on a slow runner, so v3.31.2 has no
  release; v3.31.3 carries its changes.

## [3.31.2] - 2026-12-13

### Fixed

- A write seat's message turn commits the changes it keeps. A step whose
  call waited for its seat during the turn, such as a fix call, a contract
  or test dispute, the Scribe, a UI check, a brief tests adapter round, or
  tests first, no longer puts the turn's changes back as its own agent's.
- A task gate no longer reverts a contract that a contract dispute amended
  and raises `unowned_files`, when the disputing task doesn't own the
  contract file. Setting a waiting task aside keeps amended contracts and
  other seats' message turns too.

## [3.31.1] - 2026-12-12

### Fixed

- The redactor no longer takes a URL port followed by a path that holds an
  `@`, such as `https://registry.example.com:443/@scope/name`, for a
  password.

### Security

- A Claude call that runs as the container user no longer gets every
  account's `claude setup-token` token (`CLAUDE_CODE_OAUTH_TOKEN_NAME`) in
  its environment. No child process takes these names. A call as the
  review user reads only its own account's token, and only when the
  account's sign-in can't serve the call.
- The post-push loop redacts secrets in the pull request title and body it
  opens, which a model can write.
- The redactor recognizes more forms: URL passwords with no user or with a
  raw `@` or `/`, PGP private key blocks, cut-off keys with escaped line
  breaks or encryption headers, on separate lines or flattened onto one,
  and assigned values that hold spaces, the other quote, escaped quotes, or
  a trailing backslash, or that follow `:=`, `=>`, or a type annotation.
- The redactor's private key search takes time in proportion to the text,
  so a crafted finding can't stall it.
- A failed write of a review call's `auth.json` file, such as on a full
  disk, no longer leaves a partial copy of the sign-in in a temporary file.

## [3.31.0] - 2026-12-11

### Changed

- When a change's diff is too large for one sweep prompt, the pattern
  sweep works area by area. Each pattern takes the largest folder around
  its file whose part of the diff fits in the prompt, and its calls read
  that diff inline instead of paging through the whole diff from a file.
  Instances in other folders still count: a call greps for them and reads
  the whole diff only where grep points. In a replay of a 128-commit
  review, a sweep call used 33% to 46% fewer input tokens and found as many
  instances.
- The sweep searches for a cluster member's flaw once, under its
  representative, and lists the member's location as a known instance.
- The sweep leaves out the nits that sweepers report, so no disprover or
  triage call spends tokens on them.
- Sweep batch call keys are `sweep-` and a hash of the batch's area and
  patterns, so a resumed stage replays a saved answer only for the same
  batch.
- An engine sends usage readings while a call runs instead of when it ends,
  and drops a reading that repeats the last one for its window.

### Fixed

- Usage samples showed the engine's built-in default ceiling, such as 60%
  for Claude, instead of the ceiling the server enforces. The server now
  records each sample with its own configured ceiling, which the usage
  chart shows.

## [3.30.0] - 2026-12-10

### Changed

- The `checklist` finder template asks three more questions: in `exposure`,
  whether a secret reaches a command line or child process argument that
  other local users can read; in `build`, whether each file that the build
  copies, packages, or installs gets explicit modes rather than the builder's
  umask; and in `input`, whether the code tells an absent optional field from
  zero or empty. On the review benchmark, finders raised two known bugs of
  these kinds that no earlier version found.

## [3.29.0] - 2026-12-10

### Added

- The run request's `finderPasses` option, `1` or `2`, sets the finder
  passes per file group reviewer. The coverage statement, the token
  estimate, and the review-bench result record show which ran.
  `tools/review-bench` takes `--finder-passes 2` after `--` in an
  `--engine` run.

### Changed

- The `thorough` depth gives each file group reviewer two finder passes by
  default: a second, independent pass under the other finder template, with
  the hunks listed in reverse order. On the review benchmark, finders raised
  77% of the known bugs with two passes and 59% with one. The finder stage
  costs about twice the tokens, about half again for a whole run. Set the
  run request's `finderPasses` option, or pass `--finder-passes 1`, to keep
  one pass. The `standard` depth keeps one pass.

## [3.28.3] - 2026-12-10

### Changed

- The `standard` depth uses the `checklist` finder template by default, as
  `thorough` does. Under the `current` template's P1 and P2 cutoff,
  reviewers marked every hunk sound and missed real P2 bugs, so standard
  reviews often ended in about a minute with no findings. A standard run
  takes longer and costs more, about two to three times the tokens. Pass
  `--finder-template current` to keep the older prompt.

## [3.28.2] - 2026-12-09

### Fixed

- Security: a GUI app on another PC can no longer get around its limits through
  the machine proxy. Before, a call such as
  `PATCH /api/v1/machines/NODE/proxy/settings` reached the node as a call from
  the hub, so the app could change a node's `role`, `nodeGrants`, link or GUI
  listener settings, or reach the node's enrollment and revocation routes. The
  hub now checks a GUI app's forwarded call, HTTP or WebSocket, against the route
  it reaches on the node, after it resolves dot segments, escapes, and nested
  machine prefixes, and refuses a settings body it can't read. The forwarded call
  also keeps the app's caller header, and a node keeps it in place of the hub's,
  so the node applies the same limits. A node that predates this fix still gets
  the hub's check, and a fixed node applies its limits to a call from a hub that
  predates it.

## [3.28.1] - 2026-12-09

### Fixed

- `scripts/upgrade.sh` asks for the sudo password before the build and keeps
  it fresh until the install, so an unattended build no longer ends at a timed
  out password prompt.

## [3.28.0] - 2026-12-09

### Changed

- The pattern sweep splits its patterns into batches of at most four, one
  sweeper call each, so each pattern gets a real search. Given 8 or more
  patterns in one call, a sweeper searched for one or two and skipped the
  rest. The batches run side by side, take the patterns most severe first
  and then by finding ID, and differ in size by one at most. Every batch's
  findings merge once, so an instance that two batches report becomes one
  finding. One batch keeps the call key `sweep`, and more take `sweep-1`,
  `sweep-2`, and so on; a stage that an earlier engine started under
  `sweep` replays that call. A batch whose call fails leaves the other
  batches' findings in place, and a notice names its patterns. A notice
  also names any pattern that the sweep leaves out because it doesn't fit
  a sweeper's context window. The review benchmark's cost report counts
  only `sweep` and `sweep-N` keys as sweep calls.

## [3.27.3] - 2026-12-09

### Fixed

- A P3 product bug that triage confirms seeds the pattern sweep, as the
  `sweep` yield rule says. The sweep stage ran triage after the sweep, and
  the sweep dropped confirmed findings below the verification floor, so at
  the default P2 floor a real flaw rated P3 never became a pattern, and the
  sweep missed its other instances. Triage now runs before the sweep, the
  sweep takes every product bug at P3 or above that the round confirmed,
  and a second triage call reads the sweep's own findings below the floor.
  Each triage pass saves its own plan, calls, and notice, so a resumed
  stage repeats and skips no call. A nit never becomes a pattern.

## [3.27.2] - 2026-12-09

### Fixed

- A review call that runs as the review user runs at the account's effort
  and on its model, as the same call does as the container user. The review
  user's `settings.json` held only `skipDangerousModePermissionPrompt`, so
  a call without its own `--effort` ran at Claude Code's default effort
  instead of the account's `effortLevel`, read about half the input, and
  missed findings. The engine carries an allowlist of model settings from
  the account's `settings.json`: `effortLevel`, `maxEffortLevel`,
  `alwaysThinkingEnabled`, `model`, `autoCompactWindow`, and the same keys
  in `modelSettings`. Codex calls as the review user had the same gap, and
  carry `model`, `model_reasoning_effort`, and `model_verbosity` from the
  account's `config.toml`. Each value is checked, nothing that runs code or
  holds a secret crosses, and a missing or malformed file carries nothing.
  A call's own model and effort still win.

## [3.27.1] - 2026-12-09

### Fixed

- A finding that a reviewer or sweep reports at `nit` severity below the
  verification floor is no longer left unchecked. Disprovers take only
  findings at or above the floor, and the P3 triage read only P3 findings,
  so the same flaw was checked when reported as P2 and never read when
  reported as a nit. The triage call reads unchecked nits below the floor
  with the P3 findings, in the same calls and under the same rules for when
  triage runs. A selected nit becomes a confirmed nit by code reading, with
  no severity change; it never goes to the fixer, the notice doesn't count it
  as sent there, and its cluster members don't follow it. A
  `not_worth_fixing` answer confirms a nit the same way, and a
  `cannot_happen` or `by_design` decline holds as it does for a P3 finding.
  A nit that no answer covers, or that a failed call read, stays pending and
  labeled. Each line of the triage prompt gives the finding's severity, and a
  prompt with a nit says that a selected nit stays a nit and isn't fixed.
  The notice counts P3 findings and nits read, and the findings confirmed as
  nits.
- `aio review findings` no longer labels a confirmed nit that passed the
  verification floor `triage: sent to the fixer`, since a nit never goes to
  the fixer.

## [3.27.0] - 2026-12-08

### Changed

- Reviewer prompts ask what happens to each value that a closure, memoized
  callback or value, imperative handle, effect, or cache captures when the
  value changes or the thing it points at is replaced or mounted again:
  whether the dependency list or cache key covers it, and which inputs,
  including props or options passed through a spread that no caller in the
  change uses yet, can cause the replacement. The `checklist` template asks
  this in its `state` area, which flow reviewers get too, and in its `ui`
  area; the `current` template carries it as a report rule.
- Reviewer prompts treat a comment, docstring, or commit message in the
  change that explains why the code is safe as a claim to check on every
  path, never as a reason to mark a hunk sound. Disprover and triage prompts
  never accept such a claim as evidence that a failure can't happen.

## [3.26.1] - 2026-12-08

### Fixed

- A P3 triage call that judges a real failure not worth fixing (the
  `not_worth_fixing` basis) no longer leaves the finding pending as
  `triage_declined`, where no disprover checked it and the report left it
  out. Such an answer concedes, on a reading of the code, that the failure
  occurs, so the engine confirms the finding as a `nit` by code reading. The
  history records the change from P3 to `nit`, and the evidence says why,
  followed by the call's evidence. As a nit, it never goes to the fixer.
  The triage prompt and the output schema say so.
  `cannot_happen` and `by_design` declines are unchanged, and older run
  records that hold a `not_worth_fixing` decline still parse.

## [3.26.0] - 2026-12-08

### Added

- The image has Playwright, pinned as `PLAYWRIGHT_VERSION` in
  `image/versions.env`, with headless Chromium and Firefox and the system
  libraries and fonts they need, in root-owned folders that every user can
  read: the package in `/opt/playwright` and the browsers in
  `/opt/ms-playwright`. `PLAYWRIGHT_BROWSERS_PATH` and `NODE_PATH` point
  every process at them, including review-user calls, so a script can
  `require("playwright")` without an install. `/usr/local/bin/playwright`
  runs the CLI, and `/usr/local/bin/chromium` is Playwright's full Chromium,
  for tools such as Puppeteer. The layer adds about 1.2 GB to the image.
  `scripts/bump-versions.sh` refreshes the pin.
- The image build launches Chromium and Firefox through Playwright as the
  container user, and Chromium as the review user through the review
  launcher, and fails when a browser doesn't start.
- The image build checks that the review user can install tools into its
  own home with `npm install`, `npx`, `pnpm`, and `pip install --user` over
  the network, and that it can't write the image's shared tools.
- Disprover prompts say that a script can use the headless browser, that
  the disprover may install other tools into its home or scratch directory
  with `npm`, `npx`, or `pip install --user`, and that when its shell
  refuses a package manager, it can install from inside its script.
- CI builds the image on pull requests and pushes to `main`, with the GitHub
  Actions build cache, so the image's build-time checks run before a
  release. `scripts/build-image.sh` takes `--cache-from` and `--cache-to`,
  which it passes to `docker build`.

### Fixed

- `pip install --user` works in the image. Ubuntu marks its Python as
  externally managed, so pip refused every install outside a virtual
  environment; `/etc/pip.conf` now allows installs into each user's
  `~/.local`. The image also has `python3-venv`, so `python3 -m venv` works.
- The run record keeps a review-user disprover's reproduction script and its
  output when the scratch folder also holds installed packages. The copy
  into the record has file and size limits, and a `node_modules` folder could
  fill them first. It now leaves out dependency and cache folders, such as
  `node_modules`, `.venv`, `__pycache__`, `site-packages`, `.cache`, and
  `.npm`, at any depth and names each in its report, and it copies a folder's
  own files before its subfolders.

## [3.25.4] - 2026-12-08

## [3.25.3] - 2026-12-08

### Fixed

- The review user's session logs no longer grow without bound. Claude
  calls as the review user left their logs in
  `/var/lib/aio-review/claude/ACCOUNT_NAME/projects`, about 1 MB a run, and
  Codex calls leave rollouts in `/var/lib/aio-review/codex/ACCOUNT_NAME/sessions`.
  When a run finishes or is cancelled, the engine removes the logs of the
  calls that ran in the run's checkouts. At startup, it removes those of
  runs that ended, and of failed runs older than 7 days. A log that
  belongs to no run of the project, such as a clustering call's or another
  engine's, goes once it hasn't changed for 7 days. A run that can go on
  keeps its logs, since a resumed session reads them. The review launcher
  has a `session-logs` mode that lists the logs, and its `cleanup` mode
  takes several paths, Claude project folders and session logs and Codex
  rollouts among them, and refuses every path when one goes through a link.

## [3.25.2] - 2026-12-07

### Fixed

- Claude calls that run as the review user get the read-only tool set,
  like other read-only calls: `Read`, `Grep`, `Glob`, and `Bash`, plus `Write` with a scratch
  folder. Without a `--tools` list, Claude Code also offered them web,
  agent, skill, and edit tools, whose definitions filled each turn's context.
  A benchmark run on 3.25.1 had reviewers do about half the reading of the
  same run as the container user, and find fewer bugs.

## [3.25.1] - 2026-12-07

### Fixed

- The image build no longer fails its review user check with "prime can't
  run /usr/bin/su". The check used `/usr/bin/test`, which in Ubuntu 26.04 is
  the uutils version that ignores supplementary groups, and the container
  user reaches the setuid programs only through the `aio-trusted` group. The
  check now uses the shell's own test, which asks the kernel.
- The image build no longer fails with "the review launcher's call check
  left files in /var/lib/aio-review" when the folders are empty. The check
  read `ls -A` on two folders, which prints a header for each. It now uses
  `find`, and on a real failure it lists the files left behind.

## [3.25.0] - 2026-12-07

### Added

- `review-bench run --engine` takes `--engine-url URL` and
  `--engine-token-file FILE`, so a benchmark run can target another engine in
  the container, such as a development engine, in place of the box's own.

- The `reviewIsolation` setting decides whether a review run's review
  roles run as the review user, `aio-review`. `auto`, the default, runs
  them as the review user when the image has the review launcher, and as
  the container user, with a warning, on an image without it. `required`
  refuses to start a run that can't isolate, with the reason and the fix,
  and `off` never isolates. In `auto` and `required`, a launcher that
  refuses or belongs to another engine build refuses the run, so a review
  role never falls back to the container user on an image that has the
  review user. Each run decides once, at its start, records the choice as
  its `isolation` field, and keeps it when it resumes; every adapter and
  the verify stage follow it. A call that would run as the container user
  while its scratch folder is on the review volume fails instead. For more
  information, see "Review isolation" in `docs/review-pipeline.md`.

- `aio review isolation [MODE]` shows or changes the setting. `aio review
  status` shows the user a run's review roles ran as, and `aio doctor`
  reports the setting and each engine's launcher probe, and fails when the
  next run would refuse to start.

- The coverage statement has an `isolation` field: the user the run's
  review roles ran as, a warning when they ran as the container user, and
  the roles that moved to Claude to run as the review user. The Review app
  shows them in the coverage panel, and badges each run with its user.

- With the setting `off`, or `AIO_REVIEW_ISOLATION=off` in the engine's
  environment, the engine skips the launcher probe, `reap`, and the review
  volume sweep at startup, so a second engine in the same container, such
  as a benchmark engine, doesn't kill the first engine's review calls. The
  variable overrides the setting for every run of that engine.

- ADR 0010 records why review roles run as a second user through one
  `sudo` launcher. `docs/review-isolation-checklist.md` lists the checks
  to run after an install.

### Fixed

- Reviewer calls that start at once no longer lose their linked dependencies.
  Each call linked `node_modules` into the shared read-only checkout, and a
  call that lost the race to make the link failed with `EEXIST`, so it ran
  without the dependency folders or the right to read them. The review
  user's link script accepts a link that another call made the same way,
  and no longer follows such a link to make a stray link inside the reviewed
  checkout's dependency folder.

## [3.24.0] - 2026-12-07

### Added

- The Claude adapter can run read-only review calls as the review user
  through the review runner. The `reviewIsolation` adapter option turns it
  on and is off by default, so nothing changes until the
  `reviewIsolation` setting arrives. Such a call gets
  `--permission-mode bypassPermissions` and no tool lists, since the
  review user's uid replaces them, and no MCP server, under a process cap
  of 4096 tasks for the review uid. Fixers, confined calls, and calls with
  the team chat bus stay as the container user. The engine reads the
  account's access token, refreshes the account first when the token
  would expire during the call, and hands only the access token to the
  launcher; a `claude setup-token` token per account from the broker,
  `CLAUDE_CODE_OAUTH_TOKEN_NAME`, is the fallback. A call whose folder
  isn't an account's fails instead of guessing the account, and an image
  whose launcher fails refuses the call instead of running it as the
  container user. A session resumes as the user and on the account it
  started with, and a resumed review user's session counts its tokens
  through the launcher's `session-usage` mode. For details, see "Claude
  calls as the review user" in `docs/architecture.md`.

- With the engine's `reviewIsolation` option on, the verify stage runs
  untrusted code as the review user, `aio-review`. Disprover scratch
  folders move to `/var/lib/aio-review/runs/RUN_ID/scratch`, and the
  prompts name that path. Script and prepared checkouts are review-user
  clones that the launcher's `clone` mode makes, and the policy's `setup`
  commands and reproduction scripts run in them through the launcher.
  After a finding's scripts run, the engine copies its scratch folder into
  the run record, reading only the review user's regular files without
  following a link. The launcher's `cleanup` mode removes the run's clones
  when it stops and its whole folder when it ends. At startup, the engine
  removes the volume folders of runs that can't resume, and of failed runs
  after 7 days. The option is off until
  the `reviewIsolation` setting turns it on. For more information, see
  [The verify stage as the review user](docs/architecture.md#the-verify-stage-as-the-review-user).

### Fixed

- The account id that an adapter gives a launcher for a resumed session
  is the account whose folder holds the session, not the account the
  request names.

## [3.23.2] - 2026-12-07

### Fixed

- `scripts/set-version.sh` lists every package before it rewrites any, and
  stops when Node can't read a package. Before, it read the list while it
  rewrote the root `package.json`, so Node could fail to read a package and
  the script skipped it without an error. It also checks every version
  when it finishes.

## [3.23.1] - 2026-12-07

### Fixed

- The `aio` CLI package carries the release version. In 3.23.0, the
  version step skipped `packages/cli/package.json`, so the CLI kept
  3.22.1.

## [3.23.0] - 2026-12-07

### Added

- The Codex adapter can run review roles as the review user through the
  review runner. The `reviewIsolation` option, off by default until the
  `reviewIsolation` setting arrives, turns it on. An isolated call runs in
  its account's own `CODEX_HOME` on the review volume, with a generated
  `config.toml` and a sign-in copy without the refresh token. The engine
  refreshes a sign-in that expires within a day on its own side, and reads
  the review user's rollouts as untrusted data. A call without a Codex
  account is refused. For details, see "Codex as the review user" in
  `docs/architecture.md`.

- When a review role's vendor can't run it as the review user, such as
  Codex with a sign-in that can't last the call, or Copilot, the engine
  moves the call to Claude and records the move with the reason
  `isolation` in the run's role changes.

### Fixed

- A finding that the P3 triage call declined has its own label instead of
  reading as one that nobody checked. It stays pending with
  `unverifiedReason` `triage_declined` and a `triageDecline` field that
  holds the decline's basis and evidence, in place of
  `below_verify_floor`. The `aio review findings` command, the Review app
  and its exports, the coverage statement (a `triageDeclined` count and a
  skipped line by basis), and `review-bench` scoring (a `triage_declined`
  key status that doesn't count as raised, and a `triageDeclined` metric)
  show it.

- A disproof that says the failure can't happen while its own evidence
  says the failure can happen, such as one that calls it rare, unlikely,
  unrealistic, an edge case, a caller error, or harmless, is no longer
  accepted. After a disprover, the finding stays pending, as after any
  disproof the engine rejects. After the P3 triage call, the finding goes
  to a disprover in the same stage. The triage call can decline a real
  failure that costs too little to fix with the `not_worth_fixing` basis
  instead, which a disprover's answer can't use, and the disprover and
  triage prompts say that a rare or harmless failure isn't `cannot_happen`.

- Reviewers, disprovers, the triage call, the sweep, and the confirmer
  waste fewer turns on shell commands that the read-only policy denies.
  Every read-only prompt shares one tool rule: read, search, and list
  files with the Read, Grep, and Glob tools and absolute paths, and run
  only read-only Git and the commands the prompt names, one at a time.
  The rule names the forms the policy denies, such as `cd`, `$(...)`,
  loops, `xargs`, redirects, `file`, package managers, build tools, and
  `node -e`. A disprover changes its script with its edit tool, not the
  shell. A read-only Claude call can also run `git check-ignore`, in its
  working folder and with `git -C` in each checkout it reads.

- `review-bench bundle` and `review-bench run` refuse a case whose base
  isn't an ancestor of its tip, which would show changes made only on the
  base as reverts, and name the merge base to use instead. The
  `--allow-non-ancestor-base` option goes on with the same text as a
  warning. `run` checks the case's checkout before it starts the review.

## [3.22.1] - 2026-12-07

### Added

- `review-bench run --engine` takes `--thorough-shape lean` or
  `--thorough-shape full` after `--`, so one case can compare the lean
  shape's 1,500-line groups with the full shape's 400-line groups.

### Fixed

- A read-only or confined Claude call, such as a reviewer, a disprover, a
  sweep, or a triage call, gets no MCP server of its account. Claude Code
  loaded the account's plugin and claude.ai connector servers, whose tool
  definitions made up about 55,000 of the 66,000 tokens of context in each
  turn, and a disprover tried a mail connector's tool. The call passes
  `--strict-mcp-config`, as a call on the team chat bus already did.

- File group and flow reviewers can read the project's installed
  dependencies. The engine linked them only for disprovers, so a reviewer
  couldn't check how a library that the change relies on behaves, such as
  which key events a component of the library stops. When the project has
  no `setup` commands, the find stage links the dependency folders of the
  checkout under review into the checkout that each reviewer reads, before
  each call, lets the call read them, and names them in the finder prompt.

- The `checklist` finder template has a `ui` area for interface code. The
  11 areas asked nothing about it, so a reviewer of new form components
  examined them under `logic` and `intent` only. The area asks whether each
  state stays visible in every display mode, such as forced colors, whether
  key and pointer events reach or pass the right handler, and what
  assistive technology reads on each platform.

## [3.22.0] - 2026-12-07

### Added

- The engine has a review runner that runs a call as the review user
  through the launcher, for the Claude and Codex adapters to use; they
  don't use it yet. At startup, the engine probes the launcher, accepts it
  only when it reports this engine's version and build, and then runs
  `reap`. A call writes its request line, then the program's input, on the
  launcher's standard input and streams the output back as other calls
  do. A launcher or `sudo` failure is reported apart from the program's
  exit code. Cancel and the time limit signal `sudo`, then run the
  launcher's `kill CALL_ID`. The call's credential travels only on
  standard input, and the result's output and errors have secret values
  replaced. For details, see "The engine's review runner" in
  `docs/architecture.md`.

## [3.21.0] - 2026-12-07

### Added

- A review run can name its own account per vendor, such as a work
  account, instead of each vendor's default. `aio review start` takes
  `--account VENDOR=NAME` (or `VENDOR/NAME`), once for each vendor, and the
  Review app's launcher has an account picker for each vendor with the
  default selected. The run request's `accounts` field holds the choice,
  and the run view and the coverage statement name it. Every call of the
  run on that vendor uses the account, follow-ups, fallbacks, and resumes
  included. Before the run starts, the server checks that the host uses
  account folders and that each account exists and is signed in, asking
  the CLI again for an account recorded as signed out, and refuses a
  Claude account that the project container has no mount for, with the
  restart command. The server lists the `runs.accounts.v1` capability, and
  the CLI and the app refuse a chosen account for a server that doesn't.

- `review-bench run --engine` takes `--account VENDOR=NAME` after `--`,
  and result records note the accounts a run asked for.

- The engine provides the review launcher's code,
  `dist/review-run-main.js`, so `/usr/local/libexec/aio-review-run` no
  longer exits with status 69. Its modes are `probe`, `call`,
  `kill CALL_ID`, `reap`, `cleanup PATH`,
  `session-usage claude ACCOUNT_NAME SESSION_ID`, and
  `clone SRC_GIT_DIR COMMIT HEAD DEST`. It runs only as `aio-review` with
  `sudo` as its parent, for a member of `aio-trusted`; takes its paths from
  the code, not from the caller; checks each request against a strict
  schema and a variable allowlist; builds the call's environment from
  nothing; and starts the program in its own process group under
  `RLIMIT_NPROC`, `RLIMIT_CORE=0`, `umask` 022, and a parent-death signal.
  A Claude access token reaches the program only on descriptor 3, and a
  Codex sign-in copy has no refresh token. The image build fails when
  `/usr/bin/prlimit`, `/usr/bin/setpriv`, or `/usr/bin/node` is missing or
  not executable. It runs `probe` through the sudo rule and fails unless it
  reports the installed engine, then runs one real `command` call through
  the launcher and fails unless the call relays its input and output and
  leaves nothing behind.
  The engine doesn't use the launcher yet. For details, see "The review
  launcher" in `docs/architecture.md`.

### Changed

- Each container's `account-dirs.json` file lists the folder of every
  account the container can use, beside each vendor's default. The engine
  takes a named account's folder only from this list and fails a call
  whose account isn't in it instead of falling back to the default.

- Claude usage samples from an account folder carry the account id, such
  as `claude/work`, instead of the signed-in email, so a run on another
  account no longer counts against the default account.

- The usage scheduler checks a lease against the ceiling of the run's
  account of each vendor; another account of the vendor over its ceiling
  no longer holds the run back.

### Fixed

- A preflight escalation's summary says that the plan's commands can't
  run, or failed, before it names them. The Project manager's pointer
  shortens a summary to 200 characters, so a long command could cut off
  what went wrong.

- The engine no longer leaves temporary paths behind after a crash or a
  shutdown mid-call. At startup, before it loads a run, it removes from its
  temporary folder the run checkouts whose repository no longer has them,
  the checkouts of the project's finished, failed, and cancelled runs, and
  the per-call folders and files of a process that has exited. Per-call
  names carry the process id for this, such as `aio-codex-PID-XXXXXX`. A
  run that can go on keeps its checkouts, and an entry from before this
  release whose process the name doesn't give stays.

- The engine removes the brief test folder and the red check's base clone
  when filling them fails, instead of leaving them in its temporary folder.

- When the engine stops, it waits for the closing record of a build that
  was just cancelled. Before, the record could still be under way, and
  written after the engine stopped or not at all.

### Security

- The engine API and the team chat bus refuse a connection, before the
  token check, when `/proc/net/tcp` or `/proc/net/tcp6` shows that the
  peer's socket belongs to a uid other than the engine's. The check covers
  HTTP requests, the event WebSocket, and the dev-server proxy on the API
  port. A connection from outside the container goes on to the token
  check. The engine logs each refusal with the peer's uid.

- The build socket folder, `/tmp/aio-build`, must be a real folder that the
  container user owns, and the engine narrows it to `0700` before it binds
  the socket. Before, a folder that another user made first kept its owner
  and mode. The build socket and the secrets broker's socket are born with
  mode `0600` instead of being narrowed after the bind.

- Before it starts a box's tmux session, `start-session.sh` revokes any tmux
  `server-access` grant to the review user, and exits with status 5 when
  the grant stays.

## [3.20.0] - 2026-12-07

### Added

- The image has a review user, `aio-review` (uid and gid 64900), for the
  review isolation work. It has a locked password, the `nologin` shell, no
  `sudo` rule, and a writable area at `/var/lib/aio-review`. The container
  user can run one root-owned launcher, `/usr/local/libexec/aio-review-run`,
  as the review user without a password; no other `sudo` use changes. Until
  the engine provides the launcher's code, the launcher exits with status
  69. `scripts/build-image.sh` takes `--review-uid` and `--review-gid` and
  refuses ids that a host user or group has, that are 0, or that the image
  user has. The image also installs `/etc/aio-review/gitconfig` for the
  review user's git commands.
- Each project container mounts a named Docker volume,
  `aio-review-CONTAINER`, at `/var/lib/aio-review`, so the review user's
  files never land in a host folder. The volume outlives container
  restarts, and removing the project removes it. A container started
  before this change shows as stale with `review isolation off -> on`.
- On an image with the review user, the root setup step makes the
  container's home `0711` (was `0750`), takes the group and other read and
  write bits off each folder in the home that holds a mount, such as
  `~/Bin`, and makes `~/.ai-orchestrator`, `~/.cache`, `~/.config`,
  `~/.local`, and `~/.npm` `0700`. The container user owns each folder, so
  its own access doesn't change. The step changes only folders in the
  container's own layer, never a link, a mount point, or a folder inside a
  mount, and the server logs each folder it left alone. On an image
  without the review user, the step changes no mode, and the server logs
  that review agents run as the container user.

- Reviewers, the sweep, and disprovers read a rule that a finding about a
  secret or personal data gives its location and the kind of value, and
  never copies the value. The focused question for a group of only tests
  names four patterns of a test that passes with the behavior broken: a mock
  that supplies the result under test, a check of the status code alone, a
  snapshot updated to match the change, and an assertion or a test that the
  change removed or skipped.

- A run option, `requirementsInventory`, adds one call at the start of the
  first find stage that lists the requirements of the run's statement of
  intent, each with its exact values, the words it comes from, and the
  changed paths that most likely implement it. The engine drops a
  requirement whose quote isn't in the statement, saves the rest in the run
  folder's `requirements.json` file, and gives each reviewer a
  **Requirements** section with the requirements of its files. The
  coverage statement counts them. The option is off by default until a
  benchmark measures it. `aio review start` takes
  `--requirements-inventory`, which needs a server that lists the
  `runs.requirements-inventory.v1` capability.

- `review-bench run --engine` takes `--requirements-inventory` after `--`,
  the result records note whether a run took the inventory, and the
  inventory call's prompt has a kind of its own, `requirements`.

### Changed

- The engine makes every temporary path in a folder of its own, `aio-UID`
  under the system temporary folder (`/tmp/aio-1000` in a project
  container), instead of in the shared temporary folder. This covers
  read-only, base, and script checkouts, index snapshots, call patches,
  fresh clones, brief test folders, and the per-call folders of the vendor
  adapters. At startup the engine creates the folder with mode `0755`, or
  checks that the existing one is a real folder that it owns and that
  other users can't write, and refuses to start otherwise. Another user in
  the container can no longer plant a link or a folder at a name the
  engine is about to use. This prepares review isolation.

- The image pins `sudo` to `sudo.ws`. Every setuid program that any user
  could run, such as `su`, `sudo.ws`, `passwd`, `mount`, and `umount`, is
  `root:aio-trusted` with mode `4750`, and the container user joins the
  `aio-trusted` group, so the container user runs them as before and the
  review user can run none of them. The image build checks the review
  user, the file modes, the sudo rule, and what `sudo` allows each user,
  and fails when a check fails.

### Fixed

- `scripts/build-image.sh` reads `tar --version` without piping it into
  `grep -q`, which under `pipefail` could report GNU tar as another tar
  and fail ShellCheck 0.12 (SC2337).

- A P3 triage call gets the run's statement of intent, fenced as untrusted
  data when it comes from a pull request, and the disprover's intent rules:
  tests and comments in the change never show intent, a conflict with a
  higher source is an intent question, and a decline that rules the
  behavior intended needs a citation. The engine checks triage answers as
  it checks a disprover's: an `intent_question` waits for a person, and a
  decline that rules the behavior intended without a citation that the
  engine finds in the statement of intent, an ADR, or code at the base
  becomes an intent question instead of a decline. Before, a triage call
  declined a finding that departed from the statement of intent because
  the change's own test asserted the behavior.
- A disproof or triage decline without `disproofBasis` counts as ruling the
  behavior intended when its evidence calls the behavior deliberate,
  intended, expected, designed, done on purpose, or tested and asserted,
  such as "Tested, deliberate behavior". Such a decline needs a checked
  citation like any other. Before, the engine read only a few phrases, so
  such evidence passed as an ordinary disproof. A disproof that says only
  that the failure can't happen is unaffected.

### Security

- The engine redacts each credential with a recognizable form, such as a
  GitHub token, an AWS key, a private key block, or a quoted value assigned
  to a `password` or `token` name, from a finding's text before the finding
  reaches the `findings.json` file, the `finding.changed` events, the engine
  API, and replies on pull request threads. The Review app's exports apply
  the same guard. Before, a finding about a leaked secret could carry the
  secret into exports and pull request comments.

## [3.19.1] - 2026-12-07

### Fixed

- A P3 triage answer must give a verdict for every finding it reads:
  `confirmed` to select one, and `disproved` with a reason otherwise. When an
  answer leaves findings out, the engine asks the same session once more for
  them, then a fresh call with only those still left out, and a notice names
  any finding that both leave out. Before, a triage call that answered for 6
  of 22 findings left the other 16 unchecked with no record.
- A P3 triage call reads at most 8 findings, in calls of even size, instead
  of every finding that fits the token limit.
- When a disprover's batch answer has no verdict for a finding, the engine
  asks the same session once more for the findings it left out, and then
  checks each one still without a verdict in a call of its own. Before, the
  finding waited for the next round.
- In a triage or batch verify answer, a finding that the answer covers as a
  cluster member under another entry, with its own verdict, counts as
  answered and takes that verdict, as a cluster member's verdict does in
  verification. Only a member entry that says the finding `differs`, or
  can't settle it, leaves the finding to be asked again.
- The disprover prompt and the script follow-up's prompt tell a disprover to
  create its script with its file-writing tool, which creates missing
  folders, and never with a shell redirect, heredoc, or `mkdir`, and to run
  the script alone in the allowed form, with no `cd` before it and no
  `; echo $?` after it. Claude Code denies those forms, which cost
  disprovers denied commands and left one finding unverified.
- `review-bench` gives script follow-ups, and the triage and batch verify
  follow-ups, prompt kinds of their own, apart from the first calls. A kind
  whose prompts share no line has the hash `no-shared-lines` instead of the
  hash of empty text, so `compare` no longer shows a verify hash of
  `e3b0c44298fc`.

## [3.19.0] - 2026-12-06

### Added

- `review-bench score` writes a result record of each run to a results file,
  `.aio/review-bench/results.jsonl` in the main checkout by default, with
  `--results FILE` or the `REVIEW_BENCH_RESULTS` variable to choose another
  and `--no-record` to skip it. The record holds the run's settings, the
  models it called, the engine version, a prompt identity derived from the
  run's saved prompts, and the score's metrics. Scoring a run again replaces
  its record.
- `review-bench results` lists the recorded runs as a table, by case, and
  `review-bench compare RUN_A RUN_B` shows two runs side by side: key entries
  whose status changed, metric changes, and the settings, models, engine
  versions, and prompt kinds that differ.
- The engine writes an `engine-version.json` file to each run folder with the
  engine version and content hash that started the run.
- Each Claude call in a review run has a turn cap per role, which the
  policy's `calls.maxTurns` can change: 100 turns for a reviewer, 50 for a
  disprover or a confirmer, 200 for a fixer, and 150 for a sweeper, well
  above the 99th percentile of real calls. A call that reaches its cap fails
  as a call that hit a limit: the engine records the cap on the failed
  call, retries it once with a note that asks for a short answer, and fails
  the stage if the retry fails too. Codex and Copilot have no turn cap.

### Fixed

- `review-bench` wall minutes leave out each gap of more than 15 minutes
  between events while no agent call runs, so a run that waited paused, or
  stopped until someone cancelled it, no longer reports days of wall time.
- The `review-bench` README gives the `t4-pipeline` key's 14 entries and the
  reference score against them.

## [3.18.4] - 2026-12-06

### Fixed

- Claude disprovers no longer give up on reproduction scripts after one
  denied shell command. A read-only Claude call may read the folders that a
  checkout's linked `node_modules` folder points to, so commands such as
  `ls node_modules/.bin` pass Claude Code's own read-only checks, and may run
  read-only Git subcommands in each checkout it reads with `git -C DIR`, and
  `grep` with a pattern that ends in a `$` anchor. The
  disprover prompt says that a denied command doesn't stop the script, that
  the script's run form stays allowed, and that a behavior finding needs the
  script even when the disprover can't run it, because the engine reruns it.
  When a disprover that checks one finding still returns no script for a
  behavior finding in checkouts that can run the code, the engine asks once
  more in the same session.

## [3.18.3] - 2026-12-06

### Fixed

- The engine test suite builds the engine before it runs, so tests that load the built engine no longer fail in a fresh checkout or test stale code.

## [3.18.2] - 2026-12-06

### Fixed

- A policy `setup` command that fails only in the base checkout, such as
  `pnpm install` at a base that has no `package.json` file, no longer takes
  the dependencies away from the tip. The tip checkout keeps its linked
  dependencies and its test commands, the disprover prompt says that only
  the base checkout has no installed dependencies, and the round's
  `script-environment.json` file records the failure as `baseSetupFailed`.
  The coverage statement's **Not checked** list says that checks at the
  base couldn't run the project's packages while checks at the tip could.

## [3.18.1] - 2026-12-06

### Fixed

- A `lean` thorough run under the `auto` tier gives every file group and
  flow reviewer pass the large tier, as 3.18.0 meant to. The
  `lowYieldGroups` yield rule held a group of only tests, config, or docs
  to the medium tier, so half the file group reviewers of a measured run
  used the medium model. Such a group keeps its focused question, and the
  coverage statement no longer says it took the medium tier.
- Disprovers can run their own reproduction scripts. A Claude disprover may
  run `node`, `python3`, `bash`, or `sh` on a script in its scratch
  directory, and the policy's `tests` commands from the tip checkout when
  the checkouts have the project's dependencies. Before the disprovers
  start, the engine links those dependencies into the checkouts they read,
  as it does for its own reruns. A run whose checkout under review has no
  installed dependencies and whose policy has no `setup` commands says so
  in the disprover prompt, asks for an executed check only where the code
  runs on the language's runtime alone, and says so in the coverage
  statement's **Not checked** list. A failed setup says the same with the
  failure.
- Each checklist reviewer call passes the checklist's answer schema to the
  vendor's CLI, so the CLI requires `areas` in every ledger entry. Calls
  passed the generic review schema, so most entries came back with no area.
  The first ledger follow-up asks once for the areas of a hunk of code that
  states none, the coverage statement lists sound hunks of code that still
  state none as unexamined areas, and the review benchmark's miss sort has
  an *unexamined areas* sort.

## [3.18.0] - 2026-12-06

### Changed

- The `thorough` depth has a lean shape: it groups files as `standard` does,
  gives file group and flow reviewers the large tier and disprovers and sweeps
  the medium tier under the `auto` tier, continues a reviewer only while its
  last pass added a finding above `nit` (at most 3 continuations), verifies P1
  and P2 findings with a disprover call each, sends P3 findings to one triage
  call, and leaves nits unverified. The `checklist` finder template is its
  default, and a `thorough` run can name either template. A named tier,
  floor, template, or cap still wins. A `thorough` run saved earlier resumes
  with the `full` shape it started with; saved runs move to state version 10.
- The token estimate's fallback for a `thorough` run fits the lean shape, and
  thorough token samples count only toward estimates of their own shape.
- The `checklist` finder template asks for one finding per distinct failure,
  each with its input or steps, the wrong result, and the expected result,
  and says that a ledger reason never stands in for a finding. Its ledger
  follow-ups ask for the checklist's fields.
- The coverage statement names the shape of a `thorough` run.

### Fixed

- A read-only run that ends with confirmed findings stops with the
  `findings_reported` stop reason, not a clean one, and its coverage
  statement's outcome is `findings`. A run with a clean stop reason that
  leaves a confirmed finding above `nit` unfixed, such as an older read-only
  run, also gets the `findings` outcome.
- The `t4-pipeline` answer key of the review benchmark credits an Undo that
  hands an Occurrence back before a deactivation to K-03, not K-14, and
  credits K-14 only to findings where Undo revives a live chore after a
  deactivation.

## [3.17.0] - 2026-12-06

### Added

- A run request's `finderTemplate` field selects the prompt that file group
  and flow reviewers get at the `standard` depth: `current`, the default, or
  `checklist`, an opt-in variant to A/B test. The checklist template opens
  with a scope block that leaves tests, builds, scripts, and severity labels
  to other stages, asks the questions of 11 review areas (six for a flow
  reviewer), and has no severity cutoff: reviewers report every flaw with a
  failure case and its severity fields, and the engine computes the label.
  `aio review start`, `aio-box-review start`, and `aio-drive review start`
  take `--finder-template`, and `aio review start` needs a server with the
  `runs.finder-template.v1` capability. Saved runs move to state version 9;
  older runs load with the current template.
- Under the checklist template, each ledger entry lists the review areas
  that the reviewer examined in the hunk, a finding's `category` is an area
  code, and the continuation prompt asks for every remaining flaw, not P1 or
  P2 only. The coverage statement names the template and counts, for each
  area, the hunks examined, findings raised, and findings confirmed, and the
  sound hunks of code that state no area.
- A read-only `standard` run under the checklist template triages its
  unchecked P3 findings in one call, as a run that fixes does.
- The engine saves each agent call's rendered prompt in the run folder's
  `rounds/N/calls/KEY.prompt.txt` file, beside the call's record.
- `tools/review-bench run` takes `--finder-template`, on the `aio` path and
  with `--engine`, and the scorer sorts each missed key entry by the ledger
  entries of the hunks it points to: area not listed, listed and marked
  sound, listed with other findings, or no ledger entry. Key entries can name
  their review `areas`.

### Fixed

- Token history reads only the `.json` call records of a run folder.

## [3.16.0] - 2026-12-05

### Added

- Project containers run with resource limits that keep the desktop
  responsive: a CPU set that leaves the host's lowest cores free (the host's
  threads minus an eighth, and at least 2), a cap of 75% of those threads, a
  CPU weight of 256, and an I/O weight of 100. The `aio resources` command
  and the `containerResources` setting change them, and running containers
  follow a change through `docker update`. See `docs/resources.md`.
- The package installs the `aio.slice` systemd unit, with `CPUWeight=20`,
  `IOWeight=20`, and `MemoryHigh=75%`. Under Docker's systemd cgroup driver,
  project containers and the image build's `RUN` steps run in it, so they
  yield to the desktop as a group instead of competing as `system.slice`.
- `scripts/upgrade.sh`, `scripts/build-deb.sh`, and `scripts/build-image.sh`
  run at low priority: in a systemd user scope with low weights, under
  `nice -n 19` and `ionice -c 3`. Set `AIO_LOW_PRIORITY=0` to build at
  normal priority.

## [3.15.0] - 2026-12-05

### Added

- Each verdict records what it rests on in the finding's `evidenceKind`
  field: `executed` (a rerun check that ran the changed code), `static-script`
  (a rerun script that only reads source text), or `reading`. The coverage
  statement, `aio review findings`, `aio-box-review`, the exports, and the
  Review app's findings and coverage panel show the kind and each kind's
  share of the verdicts. Saved runs move to state version 8; older findings
  read their kind from `verification`.
- For a finding whose impact is a runtime behavior, the disprover prompt asks
  for an executed check, written before the verdict so that it fails when
  the claimed failure happens. The engine reruns it behind a confirmation or
  a disproof, and a check that contradicts the disprover leaves the finding
  pending.
- A disproof that rules the behavior intended must cite the statement of
  intent, an ADR, or code or docs at the base, and the engine checks that the
  quote is there. Without such a citation, the finding becomes an intent
  question for a person.
- `review-bench run --engine` starts a benchmark run on a box's own engine,
  without `aio` or the host server, with the same bounds.

### Changed

- The engine reruns a disprover's script in a checkout that can run the
  project's code: it runs the policy's `setup` commands once for each side
  and commit, or links the dependency folders installed in the checkout
  under review. A rerun that the checkout's setup, a missing script, or a
  missing dependency kept from running counts as not run, never as evidence.
- The coverage statement counts script reruns as reproduced (exit status 1),
  ran clean, failed, or not run. It counted a reproduction as a failure.
- A `misleading_message` product bug that only unusual input, timing, or an
  operator reaches is a nit, not P3, as the precision audit measured.

### Fixed

- `review-bench run` says why when it can't start `aio`, instead of exiting
  with status 1 and no message.

## [3.14.0] - 2026-12-05

### Added

- A build runs a brief tests step after its tasks and before its review.
  The Brief tester, a new role, writes black-box behavior tests from the
  owner's criteria without seeing the code, and traces each test to the
  brief lines it checks. The engine refuses a suite that leaves an owner's
  criterion without a test, cites lines that don't hold its criterion, or
  has a test that passes against the build base while its adapter is
  unfilled. The Test engineer fills the adapter from the app, and the build
  must pass the suite before its review. A failing test goes to Developer
  fix calls; a test that the Developer disputes goes to the owner as a
  `brief_tests` escalation, and the test stays until the owner decides.
- The release ready step runs the brief tests again on the final branch,
  and the review run's intent and the release ready digest list what they
  cover.
- A role can take `access: confined`: its agent works in a folder outside
  the repository, with no shell, and can't read the repository, the build
  worktree, or the build directory. Only the Claude adapter takes a
  confined call; the Codex and Copilot adapters refuse one.
- The `aio-build plan` command takes `--owner-brief FILE`: the owner's
  request, word for word. The build plan keeps it in its `ownerBrief`
  field, every planning seat reads it, and the Brief tester gets it with
  numbered lines after the owner's criteria. Every criterion still needs a
  test; a line of the owner's brief that no criterion states is optional to
  cover, and a test can cite it without naming a criterion. A test's brief
  lines can be a list, such as `L5, L11-12`.
- The build plan's `briefTests` field set to `false` skips the brief tests.
  The plan-approval check refuses a plan that places the Brief tester on a
  vendor that can't confine it.
- A review run reports a coverage statement instead of a bare "clean". The
  engine computes it from the run's own files with no model call: the depth,
  profile, and tiers and models per role; the file groups that full,
  focused-question, and whole-diff reviewers finished, and the groups that no
  reviewer finished, with the reason; the coverage ledger's hunks; the flows
  and the shared state they followed; the work that yield rules, caps, the
  budget, a stop-after stage, failed calls, or a cancel skipped; the
  candidates raised, merged, clustered, verified, and left without a verdict;
  the disprovers' script checks by whether the engine's rerun passed, failed,
  or didn't run; and what no part of the run checked, such as behavior and
  runtime. The statement says a script ran the change only when its rerun
  passed.
- The statement withholds "clean" from a run that ended clean when a file
  group had no reviewer that finished, files share state and no flow
  reviewer ran, a change of 2,000 changed lines or more raised no candidate,
  or a P1 or P2 finding has no verdict.
- The `GET /api/v1/runs/RUN_ID/coverage` route returns the statement, and
  the hub relays it for other machines. `aio review status RUN_ID` prints it,
  `aio review findings RUN_ID` leads with its summary, `aio-box-review` and
  `aio-drive review` print it with the run's result, the Review app's run
  view has a **Coverage** section, the findings exports include it, and a
  build's pull request description has a **Review coverage** section.

### Changed

- Screens, the CLI, `aio-box-review`, and notifications describe a stop
  reason in words, so a clean stop reads "no confirmed findings left in what
  the run checked". The stop reason values in the API don't change.
- The CLI, `aio-box-review`, the Review app's findings list, and the exports
  rank findings by severity, then reach, then the number of reports, and
  show a cluster as one item under its representative. The Markdown export
  leads with the top 10 items.

## [3.13.0] - 2026-12-05

### Added

- Yield rules move a review run's spend to where findings come from. At the
  `thorough` depth, a group whose files are all tests, config, or docs gets
  one reviewer at the medium tier at most, with one focused question for each
  kind of file in place of the full brief. A group that the policy lists in
  `riskPaths` or `tierPaths` keeps the full review.
- A reviewer makes continuation calls only when its first pass found a
  product bug at P3 or above. The round's `find.json` file records each
  reviewer's continuation count and, when the rule stopped it, the reason.
- At the `thorough` depth, a group's P3 and nit clusters share batched
  disprover calls, so the shared code is read and cached once. P1 and P2
  clusters keep a call each with the full disprover prompt.
- The run request's `yieldRules` field and the build plan's
  `review.yieldRules` field turn rules off by name: `lowYieldGroups`,
  `continuations`, `sweep`, and `batchVerify`. `aio review start` takes
  `--yield-rules-off` with a comma-separated list of names, or `all`, and the
  Review app's run launcher has a **Yield rules** section with a checkbox for
  each rule and one for all of them.
- The `tools/replay/yield-replay.mjs` script replays the yield rules over a
  saved run with no model calls and reports the calls and weighted tokens
  they save and the confirmed findings they would lose. Over the saved
  thorough T4 run, the continuation and sweep rules save 170 of 702 calls and
  20.8M of 94.8M weighted tokens, and lose no confirmed P1, P2, or P3
  product bug.

- A review benchmark in `tools/review-bench`. It freezes two cases, the T4
  pipeline and baseline apps, as Git bundles with answer keys of 15 and 12
  bugs from a blind bug hunt, a held-out acceptance suite, and a saved deep
  run. The `review-bench score` command reads a run folder, with no model
  calls, and reports recall by severity, the missed and disproved key bugs,
  each key bug's rank in the verify order and in the final list, severity
  accuracy, confirmed findings outside the key, and cost in weighted tokens,
  calls by role, and wall time. The `review-bench run` command starts a
  read-only, one-round benchmark review through `aio review start` and
  refuses to start without a budget.

### Changed

- The pattern sweep takes only confirmed product bugs at P3 or above as
  patterns, not test gaps, maintainability and docs findings, or nits.
  A sweep with none makes no call, and the round's `sweep.json` file records
  why.
- Saved run state goes to version 7, which adds the request's `yieldRules`
  field. A run saved at version 6 or earlier resumes with every yield rule
  off, so it keeps the calls it started with.

## [3.12.0] - 2026-12-05

### Added

- Every review run derives flow reviewers from shared state, with no build
  plan and no model call. When the group stage finds a table, model,
  collection, or state module that two or more changed source files write, it
  gives the first round one flow reviewer for it, with the writers, the
  defining file, and the readers. The brief names the entity and its writers
  and asks for behavior that breaks when two features meet. A run derives at
  most 6 flows of at most 16 files each.
- The run state's `derivedFlows` field, the run directory's `flows.json` file,
  and a `handoff` event with the artifact `flows` show which flows a run
  derived, or why it derived none. `aio review status RUN_ID` lists them, and
  the Review app's run view shows a **Derived flows** card with each flow's
  ID, shared state, writers, and file count, and the notes.
- The run request's `deriveFlows` field turns derived flows off (`false`) or
  adds them beside the request's own `flowReviews` (`true`). `aio review
  start` takes `--no-derive-flows` and `--derive-flows`; the second needs a
  server that lists the `runs.derived-flows.v1` capability. A build run with
  milestone flows adds derived flows; a plan that turns flow reviewers off
  turns both off.
- Reviewers describe each finding with structured severity fields,
  `impact`, `reach`, `kind`, and for an access finding `gain`, each a closed
  list with no value for rare. A table in the contracts computes `P1` to
  `nit` from them, so a 500 or a wrong result that ordinary product actions
  reach ranks `P2`, and a silent revert of a saved edit ranks `P1`. The
  `standard` depth's P1 and P2 bar uses the same table.
- A disprover changes a severity field only through `severityChanges` with
  the evidence for the new value. The engine recomputes the label and keeps
  each change, with its reason, in the finding's history as
  `severityChange`. `aio review findings`, `aio-box-review`, the Findings
  screen, and the findings exports label a lowered `P1` or `P2` as severity
  disputed.
- A review run request takes an optional `intent`: the owner's text, the
  pull request's title and description, which the engine reads when the run
  starts, or a build plan's owner criteria, spec, and derived criteria,
  which a build's review run sets. Reviewers, the sweep, and disprovers
  rank it above documents at the base and derived criteria, and never count
  tests or comments from the same change as evidence of intent.
- A disprover answers `intent_question` when the code and its own tests
  agree against a higher source of intent. The finding stays pending with an
  `intentQuestion` for a person, doesn't hold the run open, and appears in a
  build's pull request under **Review intent questions**.
- A person answers an intent question with `aio review answer RUN_ID
  FINDING_ID intended|not-intended [--note TEXT]`, the Findings screen's
  **Intended** and **Not intended** buttons, or the `findings.answerIntent`
  route. `intended` disproves the finding and `not-intended` confirms it; a
  finished run that fixes goes back to its fix stage. The history entry
  keeps the answer as `intentAnswer`. A run that ends with unanswered intent
  questions names them in a notice.
- `aio review start`, `aio-box-review start`, and `aio-drive review start`
  take `--intent TEXT`, `--intent-file FILE`, and `--intent-pr`. Servers list
  the `runs.intent.v1` capability, and `aio review start` refuses the options
  for a server without it.
- The verify stage clusters findings before any disprover call, so one call
  checks each flaw. Deterministic keys link reports in one file and one
  category at lines within 5 lines whose claims are alike, by word weights
  across the run's findings. With 8 or more findings, a cheap call on a small
  model reads titles, failure cases, and locations, at most 80 findings each,
  and links reports of one flaw across files. The cluster's most severe
  finding is its representative, and each member records it in
  `duplicateOf`. The representative's disprover call returns a verdict for
  each member in the same call (the `members` field of a verdict), and the
  member's evidence names the call. A member the disprover says describes
  another flaw, or can't judge, leaves the cluster and gets its own call in
  rank order; only a member the answer leaves out takes the representative's
  verdict. A member of another category stays apart. At the `standard` depth,
  the P3 triage call reads only representatives, and members follow a
  representative it selects. The stage saves its clusters in the round's
  `verify-batches.json` file, and a replay script,
  `tools/replay/cluster-replay.mjs`, measures the keys on a saved run with no
  model call.
- A cluster member's verdict follows the same intent and severity rules as
  its representative's. The members section of a disprover prompt carries the
  intent ranking and the rule against disproving a report because the
  change's own tests or comments specify the behavior. A member can get
  `intent_question` with a `question`, which leaves it pending for a person,
  and `severityChanges`, which apply only with a reason.

### Changed

- Saved review runs move to state version 5 for derived flows. Older runs
  load unchanged; an older engine refuses a version 5 run.
- Saved run state goes to version 6 for the intent and severity fields.
  Older runs and findings load unchanged, and a finding without fields keeps
  its label.
- The related-findings consistency rule covers verdicts, not severity.
- Disprovers check cluster representatives in rank order: by the severity
  that the severity fields compute, then
  by the number of reports, then by ID. A budget that ends the stage leaves
  the least important clusters pending.
- The verify projection counts one disprover call per cluster instead of per
  candidate, and its message names both counts.
- A build's review run has the `P3` verification floor instead of `nit`: a
  `nit` that shares no cluster with a finding above the floor is listed
  without a disprover call. A finding below the floor whose cluster's
  representative is at or above it takes that verdict.

## [3.11.0] - 2026-12-05

### Added

- A stand-alone review run can carry flow reviewers without a build. The run
  request has a top-level `flowReviews` field, and `aio review start --flows
  FILE` reads the flows from a JSON file. The server lists the
  `runs.flow-reviews.v1` capability, and the command refuses `--flows` for a
  server without it.
- A review run request takes a `budget` of weighted tokens, calls, and
  minutes, each optional. At a limit, the run stops at a decision of the new
  kind `budget` with the findings it has. A person raises the budget in the
  answer (`budget` in `runs.decide`, or `aio review decide RUN_ID resume
  --budget-calls N`) and resumes, or cancels. A cache read counts at its
  discounted weight. `aio review start`, `aio-box-review start`, and
  `aio-drive review start` take `--budget-tokens`, `--budget-calls`, and
  `--budget-minutes`.
- The Review app shows a `budget` decision's spend against each limit, and
  what verifying the candidates adds after a projection, and lets you raise
  the budget and resume. The decision carries the figures as its `budget`
  field.
- After the find stage, a run with a budget projects the verify cost from
  the candidate count, priced at the run's own average weighted tokens per
  disprover call, or per reviewer call before any disprover call, and stops
  at a `budget` decision before verifying when the projection passes the
  budget.
- A run request takes `stopAfter: "find"` or `"verify"`, and the same CLIs
  take `--stop-after STAGE`, which ends the run after that stage of round 1
  with the stop reason `stopped_after_stage`.
- Servers list the `runs.budget.v1` link capability, and `aio review start`
  refuses the budget options for a server without it.

### Changed

- The run request's `flowReviews` field moves out of the `build` option to
  the top level, and a build's review run sets it there. The saved run state
  goes to version 3: a state adaptation moves a saved build run's flows to
  the top level, so the run resumes with them. The server moves them the
  same way when it reads its stored records of runs. An engine before this change
  refuses to resume a version 3 run.
- Saved review runs move to state version 4, which holds the budget, the
  stop-after stage, and the `budget` decision. Older runs load unchanged; an
  engine that knows only version 3 refuses a version 4 run rather than
  resume it without its budget.

### Fixed

- A lease that names a build ID skips the usage ceilings only when the
  server knows the build as live in the same project. A request's build ID
  alone made a run exempt from the ceilings.
- The server keeps a run's agent and lease events that name an unknown build,
  so the run's usage reaches the usage store. It dropped them before.
- A run with no live owner, a live box session or a live build, resumes on its
  own after a usage-window reset once at most; at the next wait it stops at a
  `ceiling` decision for a person. A run could resume at every reset and spend
  several usage windows unattended.
- A read-only review run stops after its first round. It used to start
  further rounds, up to its round cap, that reviewed nothing new, because a
  read-only run never changes the code. At the `thorough` depth, a clean run
  also had to wait for a second clean round.

## [3.10.0] - 2026-12-03

### Added

- `aio-build freeze` and `aio-build start` run a plan-approval check, which
  refuses a plan that can't finish, in seconds instead of at release ready,
  with every problem in one message. Each problem names its rule: a
  criterion whose verification method no step of the plan's flow proves
  (`unproven-method`), a test criterion that no task serves or whose tasks
  list no test path, a UI check criterion that no test command, test path,
  or owned test file can hold a browser test for, a `command` criterion
  without a proof, a proof that the fresh-clone check can't run, a
  `command` criterion in a plan without setup commands, a step that writes with no file to
  change, and a plan feature that a step doesn't support yet. Each step
  declares what it proves in its own code, so the check can't drift from
  the steps. The Architect and the Critic hear the problems in the draft
  plan. The check has no override: change the plan, or make the criterion
  an owner check.
- `aio-build resolve SLUG ESCALATION retry --setup "COMMAND"` records a hand
  repair of a `preflight` escalation, such as a link that a setup command
  needs. The engine adds the command to the plan's setup commands, before
  the plan's own, so the setup after a container restart replays it. A
  resolution that passes `--setup` with an action that doesn't run the
  setup again, such as `escalate`, or for another escalation kind, gets a
  usage error instead of dropping the command.
- A build's release ready step starts with a fresh-clone check. The engine
  clones the build branch into an empty temporary folder and runs the
  plan's setup commands, then its start commands, then its build, test,
  type check, and lint commands, and saves the run in
  `release/fresh-clone.json`. Each start command runs right after setup, as
  the owner runs it, with a ready probe: a URL or a port. The engine stops
  the command's process group after the probe and fails a start that leaves
  its port in use. A failure goes to a Developer fix call, at most two
  times, and then escalates as `release_ready`. The build plan's `commands`
  take optional `build` and `start` lists, which the Architect states, and
  the release ready digest reports the check.
- A `command` verification method for acceptance criteria. A criterion that
  names a command the owner runs, such as an install or a start, carries a
  `proof`: the command and the exit status, output pattern, or ready probe
  it must meet. The engine runs each proof in the fresh-clone check, and the
  criteria trace and the pull request show the result. Tests first and the
  coverage check skip these criteria, and the plan-approval check refuses a
  `command` criterion without a proof. The Analyst, the Architect, and the
  Critic get rules for the method.
- A build's review run reads deeper as the build grows. A medium build's run
  uses the `balanced` profile and the `thorough` depth with a round cap of
  5. A large build's run also uses large-tier models for every call and
  adds one flow reviewer per milestone, which reads every file of the
  milestone's tasks with the milestone's goal, criteria, and contracts, and
  looks for behavior that breaks when two features meet. A small build's
  run keeps the stand-alone defaults. A build on one vendor keeps every call
  on that vendor. To change the settings for one build, add a `review` field
  to the plan before the freeze. See "Build review" in the
  `docs/build-pipeline/design.md` file.
- Builds record what each seat call that can write changed, for replay.
  After each such call, the engine saves the change as a compressed patch,
  `calls/patches/KEY.patch.gz`, with a record, `calls/patches/KEY.json`,
  that names the worktree snapshots the patch goes from and to. A patch over
  8 MiB compressed isn't stored, and its record says so. Recording changes
  nothing in the worktree, so the engine handles every call as before. See
  "Call patches" in the `docs/build-pipeline/design.md` file.
- The `aio-agent` image has the `libfaketime` package, so a measurement
  suite can run a server with a moved clock through `LD_PRELOAD` and the
  `FAKETIME` variable.

### Fixed

- A build runs its plan's setup commands again after a container restart.
  Before, a restart lost what the setup made outside the build's files,
  such as a package manager shim or a Playwright browser cache, and the
  next step failed on it, such as a UI check round with `pnpm: not found`.
  Preflight records the container's start identity in `preflight.json`, and
  a drive in a container with another identity, such as after a box restart
  or an engine install, runs the setup commands and the check that the
  plan's commands run before any agent call. A failure raises a `preflight`
  escalation.
- A setup or per-test command that isn't one simple command, such as an
  `if` or an `&&` list, gets the plan's test environment in an `export`
  before it. The engine used to put the assignments in front of it, which
  is a shell syntax error before an `if` and reaches only the first command
  of an `&&` list.

## [3.9.0] - 2026-12-03

### Added

- The review run launcher has a **Browse...** button next to the
  **Repository** list. It opens the native folder dialog at the project root,
  and the list then shows every Git repository in the chosen folder and
  every worktree of each, wherever the worktree lives, and selects the
  folder's own repository when it is one. **Show the default list** goes
  back. Without the dialog, or for a project on another machine or reached
  through a hub, a **Folder** field takes the path instead. The
  `projects.repos.list` and `engine.repos.list` routes take an optional
  `folder` query for this listing, refuse a folder outside the project root,
  and get the longer timeout of slow engine routes.
- The Review app's **Policy** editor edits the policy of one repository in
  the project. In the run launcher, click **Edit this repository's policy**.
  The `projects.policy.get` and `projects.policy.put` routes take an optional
  `repo` query, and refuse a repository outside the project root.

### Fixed

- The review run launcher's default list also holds the Git repositories
  nested in a project's folders, such as `repos/app`. Before, a repository
  that wasn't the root or a worktree couldn't be picked, so its branches and
  its `origin/main` base weren't found. Each entry other than the root shows
  its path from the project root, its branch, and the uncommitted-changes
  marker. The folder walk reads four folder levels and skips hidden folders,
  symbolic links, and dependency and build folders.
- The engine's branch lookup accepts every repository and worktree that a
  listing returns, including a worktree outside the project root.
- In the review run launcher, a tip that followed the selected repository's
  branch follows a newly selected repository's branch.
- A review run, a preview, a build, and build planning load the policy from
  the reviewed repository's own `.aio/policy.yaml` file, then from the file of
  the repository a linked worktree belongs to, and then from the project
  root's file. Before, every repository took the project root's policy, whose
  globs might not fit a nested repository. The run state and the preview
  record the file in a `policyFile` field, and the Review app shows it as
  **Policy file** in the launcher's preview and on the run's page.
- The engine uses the project's policy path setting, which
  `aio project set --policy-path` and the `projects.update` route set and
  the Review app's **Policy** editor already wrote to. Before, the setting
  never reached the engine, so runs read `<root>/.aio/policy.yaml` whatever
  it named. The server writes the setting to the `project-settings.json` file
  in the engine's read-only config folder when the container starts or is
  reused and when the setting changes, and the engine reads it on each policy
  load. The setting names the project's policy file for the project root and
  its worktrees, and for a nested repository without its own
  `.aio/policy.yaml` file.

## [3.8.3] - 2026-12-02

### Fixed

- The `aio-agent` image installs corepack, pinned as `COREPACK_VERSION` in
  `image/versions.env`, into the nvm Node.js that `PATH` finds first, and
  links its `pnpm` and `yarn` shims there. The current Node.js LTS ships no
  corepack, so `corepack enable` fell through to the system one, failed to
  write `/usr/bin`, and left `pnpm` missing in builds, also after a
  container restart. The system Node.js 22 gets its `pnpm` shim at build
  too, and `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` stops `pnpm` from waiting for
  a download prompt.
- The `aio-agent` image installs the agent CLIs with the system Node.js into
  `/usr/lib/node_modules`. Before, `/usr/bin/npm` ran on the nvm node and
  put them into the box user's nvm directory, owned by root.
- The Developer's report schema requires its `dispute`, `contractDispute`, and `blocked`
  fields, and each takes `null` when the Developer has nothing to report.
  The schema still told the model to leave them out, which contradicts the
  strict schema that a Codex call requires since 3.8.0.
- Planning seat calls and planning meeting turns, such as the Critic
  meeting's, take their time limit from the policy file's
  `calls.timeoutMinutes` entry for the seat, as other build calls do.
  Before, they always ran with the role's `turnTimeoutMinutes`, and the
  policy entry had no effect on them.
- A planning seat's answer with a plan ID that holds another character,
  such as an Analyst criterion ID `#3-AC1` from an issue number, no longer
  fails the call. The engine normalizes each criterion, owner's criterion,
  task, and milestone ID, and every field that names one, to plan ID form,
  such as `3-AC1`, and lists the changes in the call file's `renamedIds`.
  The Analyst's schema also states the allowed form.
- The draft build plan carries the project's gate commands from the
  Architect. The Architect states the setup, test, type check, and lint
  commands, with a format check in `lint`, in its design's `commands`, and
  the draft takes each list that the policy file leaves empty from there.
  Before, the design had no such field, so a build in a repository whose
  policy listed no commands drafted a plan without them, and the Project
  manager copied them in from the Architect's prose by hand.
- A Developer's dispute of a contract now reaches the Contracts step. Before,
  a Developer could only ask the Architect, whose seat is read-only, so
  nothing changed the contract or recorded a refusal. A Developer puts a
  contract dispute in its report's `contractDispute` field, with the file
  and its reason. The Contracts step's Developer seat amends the contract,
  which the engine commits once the plan's type check and lint commands
  pass, or refuses it with a reason that the dispute file records. The
  dispute doesn't count as an attempt. A second dispute about one contract,
  or a third in one task, raises a `contract_dispute` escalation for the
  Project manager.
- The Project manager can tell whether a new engine runs after the owner
  installs an engine fix. `aio-build status SLUG` prints an `Engine:` line
  with the running engine's version and content hash, and `--json` gives it
  as `engine`. Each engine defect note records the version that ran when
  the defect was found. The `aio-build` skill tells the Project manager to
  compare the two, and never to judge an install from the engine's files
  on disk: after a reinstall, a Project manager read the compiled code,
  concluded that the fix was missing, and kept a fixed build paused.
- A build no longer reports release ready while CI would fail on a failure
  that the base branch already had, such as a formatter check on a file the
  build never touched. The final gate before release runs the plan's full
  commands with no base comparison: only a flaky test is excused. The final
  gate's fix calls get the files that such an inherited failure names, and
  a failure that remains raises a `release_ready` escalation that says the
  base had it. Only the owner can accept an inherited failure, with
  `--changes scope`; the pull request then lists it as known failing.
- A `review` escalation takes `--own FILES` with `retry` or `clarify`, as
  the `contracts`, `tests_first`, and `release_ready` escalations do. The
  fixer of the next review run that the step starts gets the files in its
  task context, so a fix that needs a file outside the tasks' owned files
  no longer stalls the build.

## [3.8.2] - 2026-12-02

### Fixed

- A build with UI check criteria no longer stops at release ready on every
  retry. Tests first locks tests for the test criteria only, and the
  criteria trace needed a locked test for every UI check criterion too, so
  no build with one could pass. Before the trace, the release ready step
  runs a UI check: the Test engineer lists a passing test for each UI check
  criterion that no locked test names, such as a browser test that names its
  ID, or writes one, and the engine runs and locks those tests. After two
  rounds without a passing test for a criterion, the step raises a
  `release_ready` escalation that names it. A retry gives the Test engineer
  two more rounds, and `--own FILES` gives it files outside the test paths.
- A `release_ready` escalation raised before the pull request description
  exists, such as a criteria trace or final gate escalation, retries without
  the owner's push answer when the build plan has none.

## [3.8.1] - 2026-12-01

### Fixed

- A build whose contract change breaks an existing test, such as a route
  catalog test with a case for every route, no longer gets stuck at the
  Contracts step. `aio-build resolve SLUG ESCALATION retry --own FILES` on a
  `contracts` escalation gives the step the files from its next attempt on,
  test paths included, and the engine records them in the resolution. The
  same option gives files to the Test engineer through a `tests_first`
  escalation and to the final gate's fix calls through a `release_ready`
  escalation. The engine refuses a locked test, and for the Contracts step
  a test path that doesn't exist yet.
- The Contracts step escalates after the first attempt that fails only on
  existing files it can't change, or that passes but changed such files,
  and names the files, instead of spending every attempt. A build that an
  older engine paused at such an escalation raises the new escalation as
  soon as it resumes, without another attempt.
- A plan freeze in a medium or large build refuses a plan with an existing
  test that enumerates a contract file's export, such as
  `Object.entries(serverRoutes)` in a route catalog test, unless a task lists
  the test in its `contracts`. The Contracts step can change such a test,
  and the Architect's rules say to list it.

## [3.8.0] - 2026-11-30

### Added

- A review run can make every agent call on one vendor: pass
  `--vendor VENDOR` to `aio review start`, `aio-box-review start`, or
  `aio-drive review start`, or set `singleVendor` in a run request. The run
  gives every role to the vendor, turns off the cross-vendor rule, makes the
  sweep, triage, and root-cause calls on it, skips the post-push Copilot
  review unless the vendor is Copilot, and never moves a call to another
  vendor after a limit, a safety refusal, or a server redirect. The run
  view and `aio review status` show the vendor. The server lists the
  `runs.single-vendor.v1` capability, and `aio review start` refuses
  `--vendor` for a server without it. See `docs/review-pipeline.md`.
- The `aio-build plan --single-vendor VENDOR` option turns on the
  single-vendor setting at planning. The planning record keeps it, every
  planning seat runs on the vendor, the Critic runs as a fresh agent on the
  Architect's vendor instead of refusing the meeting, and the freeze writes
  the vendor into the build plan. The `aio-build` skill tells the Project
  manager to set it when the owner asks for one vendor, such as "Claude
  only".
- A failing final gate at release ready goes to a Developer fix call with
  the gate's report, and the gate runs again after it. After two fix calls
  that leave it failing, the step raises the `release_ready` escalation,
  and a retry of that escalation gives the Developer two more fix calls,
  instead of running the same failing gate again. The engine puts back a
  fix call's changes outside the build's files and its changes to a locked
  test beyond the test's formatting.
- The policy file's `calls.timeoutMinutes` sets how long one agent call can
  run, by build seat, build call kind (`dispute`, `final-gate-fix`), or
  review run role. A test dispute call runs for at most 15 minutes by
  default, and a final gate fix call for 30. See `docs/policy.md`.

### Fixed

- A build whose plan sets `singleVendor` runs its review run on that
  vendor too, with the cross-vendor rule off. Before, the run's reviewers,
  disprovers, and confirmers followed the default profile and called
  Codex and Copilot.

- A review run's gate compares a type check or lint command that already
  failed at its baseline by every line of its output, not only by lines
  with a failure word. A fixer commit that left a file unformatted passed
  the gate, because Prettier names the file on a `[warn]` line; the
  failure now goes back to the fixer.
- An agent call that runs past its time limit, or that the vendor stops at
  the model's output limit, such as Codex's `max_output_tokens`, fails
  with a reason that names the limit. Its retry, and any later call under
  the same key, such as after an escalation's retry, asks the model for a
  short answer instead of repeating the same unbounded turn.
- A Codex test dispute call no longer writes whitespace until the model's
  output limit. The dispute schema told the model to leave the `tests`
  field out, which Codex's strict schema requires, so the model couldn't
  end its answer. The field takes `null` now, every optional field of a
  Codex schema says to give `null`, and the Codex prompt says so when its
  schema has optional fields.
- Tests first gives the Test engineer more rounds for more criteria: three
  rounds, and one more for every five criteria it tests, up to ten. A round
  after the third runs only while the round before it left fewer problems,
  so a Test engineer that makes no progress still escalates. The Test
  engineer's brief tells it to write a test for every criterion before it
  adds cases to a criterion that already has one. Before, 3 rounds were
  too few for a build with 27 criteria.
- The planning seats read the code at the build's base. They run in a
  checkout at the base commit, `.worktrees/plan-SLUG`, and their brief
  names the commit, so they no longer read the project checkout at another
  version. `aio-build plan` and `aio-build meet` take `--base REF`;
  without it, planning takes the project checkout's `HEAD` on its first
  request. `aio-build start` defaults to the planning base, refuses a
  `--base` at another commit, and removes the planning checkout.
- A freeze refuses a plan with a gap in its ownership or order, and lists
  each gap: a shared file that no task owns, a task that lists a contract
  file another task owns without depending on it, a task whose test file
  another task owns, and a task's existing test that imports another
  task's file without a dependency. The Architect and the Critic hear the
  draft plan's gaps, and the Architect's rules ask for an owner for every
  shared file and registry, and for a dependency on every task whose code
  a task's tests exercise.
- A task attempt that passes the tests, type check, and lint but changes
  files the task doesn't own raises an `unowned_files` escalation at once,
  with each file and its owner, so the Project manager can give the task
  the files with `--own`. Before, the engine put the files back on every
  attempt until the attempt cap.

## [3.7.0] - 2026-11-29

### Added

- After a box restart, the server types one restart pointer,
  `[aio-build SLUG restart-ID] This box restarted, ...`, into the restored
  session of the box that runs an open build, once the session can take
  input. The pointer tells the Project manager to check and resume the
  build, so the build no longer waits for the owner to type `continue`.
  Each restore gets one pointer, ahead of the inbox items that wait.
- The `aio-build` skill says what to do after a restart: on a restart
  pointer, or an `aio-build` command that exits with status 3, the Project
  manager runs `aio-build status`, resumes a paused build, and runs again a
  seat call or meeting that the restart failed.
- A box that `aio-drive new` creates is a driven box: the server records
  the driver's box ID in the box record as `drivenBy`, sets it in the
  session as `AIO_DRIVEN_BY`, and starts the session's Claude Code with
  `--disallowedTools=AskUserQuestion`, at every start. The `aio-build`
  skill then asks every question and the plan approval as one numbered
  chat message with recommended answers, which the driver answers with
  `aio-drive message`. See `docs/box-drive.md`.

- A built-in usage anchor for large builds: 9 tasks and about 31.5 million
  tokens in, the median of three measured runs. Before it, the Analyst
  scaled a large build from the medium row.

### Changed

- Usage alerts appear only in the apps and as desktop notifications. The
  server no longer types them into the Project manager's session.
- The usage watcher's defaults are quieter: the ceiling alert waits for 90%
  on both windows, the jump alert for 30% in 15 minutes on the 5-hour window
  and 10% in 60 minutes on the 7-day window, and the build estimate alert
  for three times the high estimate. A setting the owner saved keeps its
  values.

### Fixed

- A usage alert no longer repeats within one window. Each rule alerts once
  for each account and window until the window resets or usage passes the
  rule's next level, and a server restart no longer sends it again after
  the burn rate eased.

## [3.6.0] - 2026-11-29

### Added

- An owner grant that lets one box drive another project's boxes. Grant
  projects to a box under **Drive other projects** in its **Edit Box**
  dialog, or with `aio box drive BOX_ID PROJECT_ID`; the box record stores
  them as `driveProjects`, and only the server API sets them.
- The `aio-drive` command in the image. In a granted box it lists the
  project's boxes, creates a box there, sends a box one message, reads a
  box's screen, stops a box, and starts and reads review runs, through new
  `/v1/drive/` routes of the secrets broker. The server refuses every
  project that the box's grant doesn't name, and logs each request with the
  driver box and the target. See `docs/box-drive.md` and ADR 0009.
- The build plan keeps the owner's criteria word for word in a new
  `ownerCriteria` list, which the Analyst fills from the brief. The engine
  refuses a spec whose owner's criteria no Analyst brief of the build holds
  word for word, unless the build starts from an issue.
- Every build seat hears the owner's criteria with their precedence: they
  rank above the derived acceptance criteria, the defaulted answers, and the
  policy's wording. That covers the Analyst, the Architect, and the Critic
  in planning, and the Developer, the Test engineer, the Coverage checker,
  the Debugger, the Scribe, and the build review run's fixer in execution.
- After a clean build review run, the engine locks each locked test that the
  review fixer changed and records it as an amendment of the test lock.

### Changed

- Removing a project removes it from every box's drive grant.
- The Analyst never recommends an answer that departs from an owner's
  criterion. Such a question names the criterion in `conflictsWith`, has no
  recommended answer, and goes to the owner as "this departs from criterion
  N: keep the criterion or change it?". The draft plan never defaults it, and
  a freeze refuses a plan whose `defaultedAnswers` answer it.
- The Critic checks each acceptance criterion and each defaulted answer
  against the owner's criteria before the plan freezes, and raises each
  contradiction as a major objection.
- The build review run's fixer fixes a confirmed finding that a derived
  criterion or its locked test stands against when the owner's criteria
  support the fix, and updates the locked test in the same commit. It
  declines only when an owner's criterion requires the current behavior,
  and names that criterion.

## [3.5.0] - 2026-11-29

### Changed

- The server identifies the engine by its content hash, not by the release
  number. The hash covers the engine's built files, its workspace
  dependencies, and the workspace lockfile, and leaves out version fields.
  A release that doesn't change the engine keeps the image: the upgrade skips
  the build, recreates no containers, and only reopens work that stopped.
  The server still refuses an image or engine whose content differs.
- A package upgrade keeps the agent CLI versions the current image carries,
  so Docker's cache serves every layer up to the engine and only the engine
  layer rebuilds. The upgrade updates the CLIs to their latest versions only
  when they're 7 days old or older, or when you run
  `scripts/upgrade.sh --update-cli`.
- Each image build labels the image with the engine version, the agent CLI
  versions, and the CLIs' build time (`aio.engine-version`, `aio.cli.*`).
  The first upgrade after this release rebuilds an image without the labels.
- `aio upgrade` says when the upgrade kept the image or rebuilt it with the
  CLI versions it already had.

### Added

- `scripts/upgrade.sh --update-cli`, and
  `install-server-unit.sh --request-cli-update`, which asks the server's next
  upgrade to update the agent CLIs.
- `scripts/build-image.sh` options `--pin KEY=VERSION`, `--reuse-cli`, and
  `--cli-built-at SECONDS`.

## [3.4.2] - 2026-11-29

### Fixed

- A test dispute's amendment could lock a test that fails the plan's lint
  commands. No attempt could then pass the task gate: putting the test back
  failed the lint, and formatting it failed the test lock. The engine now runs
  the lint commands on an amended test and sends a failing fix back to the
  Test engineer once before it locks the test. The test lock also accepts a
  change to a locked test that changes only its formatting, and locks the
  reformatted test when the task's gate passes, so a build paused on this
  deadlock goes on after a retry.

## [3.4.1] - 2026-11-28

### Changed

- A build's review run has no verification floor, so it fixes every
  confirmed finding, P3 included. Standalone review runs keep their defaults.

### Fixed

- A read-only call that failed its worktree check after its CLI answered
  recorded 0 tokens. Its lease, event, and failed call record now hold what
  it spent, and a call that used a blocked model writes a failed call record.
- pnpm put its store in the project's main checkout, because the project is
  a mount of its own in the container. A package install in any box then
  left a `.pnpm-store` folder there and failed concurrent read-only engine
  calls. Containers now keep the store in `.aio/pnpm-store`, which git
  ignores. The setting takes effect when a project's container is created.
- The task gate failed a task when setting aside later tasks' tests left a
  package with no test files and the test runner exited non-zero for that.
  Such a run now passes, so a repository needs no `passWithNoTests` setting.
- Review runs, token samples, and call records left out the tokens of the
  subagents that large-tier Codex calls spawn. They now count toward the
  spawning call.
- Disprover prompts say that the engine reruns a reproduction script in a
  fresh checkout without installed dependencies, where Node.js strips
  TypeScript types only, so scripts don't fail on syntax that needs a build.

## [3.4.0] - 2026-11-27

### Added

- Build pipeline, phase 2. The Analyst recommends a flow for each build,
  and `aio-build freeze` takes `--flow pipeline` or `--flow single-session`.
  The single-session flow runs one Developer session against the approved
  criteria, then one review run whose fixer resumes that session, then
  release ready.
- The Project manager gets a hand-off file at each milestone end, and the
  server clears its Claude Code session before it delivers the hand-off.
- Each Developer call gets a context pack: its owned files, the contracts,
  its part of the build plan, and its criteria.
- The Analyst gives each question a recommended answer. The build plan lists
  the answers that change no criterion as defaulted answers, and the Project
  manager asks the owner only about the rest.
- `aio-build resolve --engine-defect` pauses a build for an engine defect
  and writes a note for a separate session.
- The `aio-box-review` command in a box starts a review run of the box's own
  branch through the secrets broker and waits for its result.
- The Analyst's usage estimate comes from the corrected usage of finished
  builds of the same size.

### Changed

- A medium build has at most five tasks and a small build one. A medium
  build's Critic meeting runs one round. The Architect meets the acceptance
  criteria without adding hardening that no criterion asks for.
- A build's review run moves a role to another vendor that the profile
  allows when the role's vendor reports a quota with no reset time.

### Fixed

- A failed or stopped call recorded no tokens. Codex calls, and stopped
  calls of every vendor, now record their usage.
- A team chat message could start a turn while a build was paused, and a
  paused build lost its pause on an engine restart.
- The build usage alert counted tokens out against an estimate of tokens in.

## [3.3.1] - 2026-11-26

### Fixed

- A box whose session start script timed out or exited without output
  reported "Could not start the session: unknown error." The error now says
  whether the script timed out or which status it exited with.
- A retry of a failed upgrade (`sudo dpkg --configure -a`) failed again
  because it reported each box whose session kept running as "already
  running" instead of restored.

## [3.3.0] - 2026-11-26

### Added

- Build pipeline, phase 1. A Project manager session in a box runs a build
  through the `aio-build` command and skill: the Analyst and the Architect
  plan it, the Critic reviews the plan, and the owner freezes it. The engine
  then runs preflight, the Contracts step, tests first, the plan's tasks in
  dependency order, one review pipeline run, and release ready with the
  Scribe. See `docs/build-pipeline/`.
- Tests first: the Test engineer writes the tests before any code, the red
  check makes each one fail on an assertion against the stubs, and the
  engine locks them. A coverage check on another vendor looks for criteria
  that the tests miss.
- Task gates with a preflight baseline of known failing and flaky tests, a
  failure fingerprint that seats the Debugger on a repeated failure, and test
  disputes that the Project manager settles.
- Escalations that pause only the affected task and its dependents, with
  resolutions from `aio-build`, including `--own` to give a task more files.
- Team chat between agents over an MCP bus, with questions, direct messages,
  owner posts, and resumed sessions.
- Roles as agent definitions, specialties from skills, seat placements across
  Claude, Codex, and Copilot, and a single-vendor setting.
- The Boxes app's Builds page and build view: messages, the task board,
  usage by seat, waiting escalations, and owner controls to pause, resume,
  cancel, and delete a build.
- Usage by seat and step, the Project manager's usage from its transcript,
  and usage watcher alerts in both apps and on the desktop.
- The review policy's optional `setup` and `typecheck` command lists.

### Changed

- The Copilot pull request review is a review run option, off by default.
- Agent calls run on a shared core in the engine, used by review runs and
  builds.

### Fixed

- The engine client reconnect test and the split-batch concurrency test no
  longer fail on a busy runner.
- The e2e tests no longer write mock Codex session files into the live
  account folder.

## [3.2.3] - 2026-11-22

### Fixed

- A package upgrade no longer fails when the image build takes more than five
  minutes. The build runs as long as it keeps printing and stops after 10
  silent minutes. Reopening boxes and review runs gets its own time, scaled to
  the open work, and `aio upgrade` waits for the server's report instead of
  giving up first. The terminal shows the build's latest output line.
- A retry after a successful image build, such as `sudo dpkg --configure -a`
  or `aio upgrade`, reopens the remaining work without building the image
  again or recreating containers that the upgrade already recreated. A retry
  under a newer package still builds, because the image no longer matches.

## [3.2.2] - 2026-11-22

### Changed

- The image pins Claude Code 2.1.328, Codex 0.170.0, and Copilot CLI 1.0.114.

## [3.2.1] - 2026-11-22

### Fixed

- Packages, the image, the server, and both apps report the release version.
  Builds from 2.0.0 through 3.2.0 all reported 2.0.0.
- The changelog lists 3.0.0 through 3.2.0 as separate releases.

## [3.2.0] - 2026-11-21

### Added

- Codex and Copilot boxes take a model and an effort level. Each vendor's model
  list comes from a built-in baseline, a scan of the CLI in the image, and the
  account's own defaults, and each vendor offers only the effort levels its CLI
  accepts, including `minimal` for Codex.
- The review preview and `aio review status` show each reviewer's effective
  effort by vendor.

### Fixed

- A box's context menu acts on the box you right-clicked, or on the selection
  that contains it, and its attach command names the box's vendor. Earlier, a
  right-click on a Codex box could attach to a Claude session.
- **Restart All** restarts every running box without needing a selection.
- A review run maps its effort to the nearest level each vendor accepts and
  notes the substitution on the call, instead of sending an effort that the
  vendor rejects. Copilot uses its default effort when it selects the model
  automatically.
- Changing a box's vendor clears the saved model and effort, so the new vendor
  starts from its own defaults.

## [3.1.5] - 2026-11-21

### Fixed

- `aio accounts relink` keeps the links inside a copied folder, such as a plugin's `node_modules/.bin` entries, as relative links in the account. Earlier versions turned them into links to the host's vendor folder, which then blocked the account with "Legacy host configuration links need conversion". The server repairs such links by itself when the account has its own copy of the target.

## [3.1.4] - 2026-11-19

### Fixed

- Review runs fix confirmed bugs that already exist at the base. The retired
  `pre-existing` verdict becomes `confirmed` with `introduced: false` when
  saved findings load, and the verdict trail keeps the retired verdict. The
  Findings screen and exports label these findings **Already in the base**.
  Reproduction scripts still run at the base; file, symbol, blame, and word
  matching no longer override the verifier's origin label.
- The verifier compares findings and runs reproduction scripts at the branch
  point, including in rounds that review only the fix.
- Review prompts name the commits used to build their diffs. The run preview
  uses the same file groups and model tiers as round 1.

## [3.1.3] - 2026-11-19

### Fixed

- A project picks up a git repository that appears in its folder after the
  project was added, so a box can use a worktree there without setting the
  primary repository by hand. A primary repository you removed with
  `aio project set --clear-primary-repo` stays removed.

## [3.1.2] - 2026-11-19

### Fixed

- A failed image build during a package upgrade names its cause and saves its
  full log in `~/.ai-orchestrator/upgrade-image-build.log`, instead of
  reporting only an exit code for the image and for every box.
- The package upgrade no longer fails after a successful image build on a
  Docker host that uses the containerd image store. The build script held
  the old image by its ID, which that store deletes when the image's last
  tag moves, so tagging it as the previous image failed.

## [3.1.1] - 2026-11-19

### Fixed

- `aio accounts relink` lists the entries it copied from the host and any it
  couldn't copy, instead of reporting host links and listing every file in the
  account as a local override.

## [3.1.0] - 2026-11-17

### Added

- The Review app launcher has a **Group confirmed findings by root cause**
  option. The Findings screen shows a run's root causes in fix order, with
  links to their findings, and the JSON, Markdown, and HTML exports include
  them.

## [3.0.0] - 2026-11-17

### Breaking changes

- Boxes no longer use host vendor folders. An installation still configured
  with `accountsMode: host` refuses box creation and starts. Set up vendor
  accounts, run `aio accounts relink` to copy old linked host configuration
  into the accounts, select `aio accounts mode accounts`, and restart project
  containers. Relink leaves host files unchanged. See [Accounts](docs/accounts.md).
- Multi-host sign-in grants use account keys only. Replace legacy `host/…`
  grants with `account/claude/NAME/.credentials.json` or
  `account/codex/NAME/auth.json`.

### Added

- Global and account instruction layers with include lines. Claude follows
  imports directly; Codex and Copilot receive generated instructions at each
  start from editable `instructions.md` files. Missing imports are reported,
  and expansion stops at depth 3.
- `aio claude`, `aio codex`, and `aio copilot` run host CLIs with the selected
  account folder and pass vendor arguments after `--` unchanged.
- `aio accounts seed --copy-host-setup` optionally copies Claude instructions,
  settings, skills, and plugins once. The option is off by default.
- Shared contributor guidance in `AGENTS.md`; personal `CLAUDE.md` files remain
  ignored.

## [2.0.0] - 2026-11-17

### Added

- One-step upgrade: installing the `.deb` package performs the whole
  upgrade. For each user with `aio-server` enabled, the install records the
  open boxes and review runs, restarts the server, builds the image with the
  latest agent CLIs, recreates every project container, and reopens the boxes
  and runs. It prints progress and a summary, and waits about 5 minutes at
  most. If the image can't be built, the configure step fails; run
  `sudo dpkg --configure -a` to retry. See `docs/install.md`.
- When the latest agent CLIs fail to build, the image build falls back to the
  pins in `image/versions.env` and reports it. The upgrade keeps one previous
  image for rollback.
- `scripts/upgrade.sh` builds a checkout, builds the `.deb` package, and
  installs it. It doesn't run `git pull`.
- A startup check for servers started without the package install, such as
  on macOS and Windows: on an engine mismatch the server rebuilds the image,
  the apps show an **Upgrading** bar, and box starts wait for the build.
- A **CLI update** button that rebuilds the image with the latest agent CLIs
  after a dialog that lists the boxes and runs it stops, then brings them back.
- The Boxes and Review apps reload update, image, and machine status when they
  reconnect to the server, and show a relaunch bar when the installed app is
  newer than the running one.
- Saved review runs carry a state version. A run saved by an older version
  resumes through State adaptations; a run saved by a newer version stays
  paused with a notice. See `docs/run-state-compatibility.md`.
- GUI enrollment: the Boxes and Review apps on another PC can control a hub and
  its nodes. `aio gui code` or **Add GUI App** on the hub issues a one-time code,
  the app generates its own key and gets a client certificate, and a new listener
  on TCP port `21403` accepts only that certificate. Use `aio gui list` and
  `aio gui revoke` on the hub. See `docs/multi-host.md`.
- Multi-host support. A machine runs as a `hub`, a `node`, or `both`, set
  with the `role` setting, `aio-server --role`, or `AIO_ROLE`. A hub has its
  own certificate authority, issues one-time enrollment codes, and links to
  each node over mutual TLS. The hub keeps a machine registry, relays
  1Password reads to its nodes, and copies agent sign-ins from the hub to the nodes you grant,
  limited to what the `nodeGrants` setting gives each machine. A node
  controls only its own boxes and can only read other machines' boxes, projects, and runs.
  Use `aio machines` on a hub and `aio node` on a node. See
  `docs/multi-host.md`.
- Machine routing: every server route also answers under
  `/api/v1/machines/MACHINE_ID/proxy/`, for HTTP and WebSocket calls, with
  the `machine_offline`, `machine_timeout`, and `hub_unreachable` error
  codes. `MACHINE_ID` is an enrolled machine's ID, `local` for the server
  that gets the call, or `hub` for a node's hub.
- Terminal attach to a box on another machine, through the hub: in a
  machine tab of the Boxes app, and with `aio box attach MACHINE/BOX` and
  `aio box shell MACHINE/BOX` in the CLI, where **Ctrl+]** twice detaches.
  A terminal that reads slowly holds the box's output back over the link
  instead of being closed.
- Machine tabs and a **Machines** page in the Boxes app. On another
  machine, **Browse** lists that machine's directories.
- Machine health on the **Machines** page: each machine's engine version,
  image state, and free disk space, from `GET /api/v1/node/health` and the
  `health.v1` link capability.
- The CLI's `--machine` option and `MACHINE/BOX` box arguments send a
  command, including every `aio review` command, to another machine.
  `aio box list --all-machines`, `aio events --all-machines`, and
  `aio review status --all-machines` show every machine's boxes, events,
  and runs.
- Review runs across machines. The Review app has a **Machine** list that
  shows another machine's runs, findings, launcher, and policy, and the
  dashboard lists every online machine's runs with the machine named. An
  offline machine shows as offline with no runs, unless you select **Show
  offline machines' last runs**. The Review app's tray count and desktop
  notifications cover every online machine, and each notification names
  its machine. **Start Review** on another machine's tab in the
  Boxes app opens the Review app on that machine.
- A machine role step in the setup wizard: keep a single machine, make the
  machine a hub only, or join a hub as a node with its URL and a one-time
  enrollment code. The `.deb`
  package's install message names the hub's link port, TCP `21402`.
- A `ufw` application profile, `aio-hub`, for the hub's link port in the
  `.deb` package. The package doesn't enable it; run
  `sudo ufw allow from LAN_CIDR to any app aio-hub`.
- A **Paste** button beside each **Browse** button for paths in the Boxes
  app.
- Windows host paths: the server maps a path such as
  `C:\Users\user\project` to `/mnt/host/c/Users/user/project` in the
  container. See `docs/host-paths.md`.
- A TCP transport for the secrets broker, for Docker Desktop, which can't
  share a Unix socket with its virtual machine. The `brokerTransport`
  setting chooses `auto`, `unix`, or `tcp`.
- macOS and Windows support: a launchd agent or a Task Scheduler logon task
  for the server, a bundled Node.js runtime, and macOS and Windows builds
  of the apps. See `docs/platforms.md`.

### Changed

- The server runs only from the installed package, at `/usr/bin/aio-server`.
  The package install and `scripts/install-server-unit.sh` replace a checkout
  service with the packaged command and keep custom arguments such as
  `--data-dir`, `--role`, and `--log-file`.
- Agent sign-ins flow only from the hub to the nodes that a grant's `signInCopies`
  lists. The `signInUpdates` grant is gone; stored settings that hold it still
  load. A copy doesn't replace a file that the node signed in or refreshed itself.
- The database schema is at version 7. Migration 6 adds the broker port to
  `engine_endpoints`, and migration 7 adds the `machines` and
  `enrollment_codes` tables. The server applies both at its next start, after
  migration 5, the usage index, on a database that doesn't have it.

## [1.0.0] - Unreleased

AI Orchestrator 1.0.0 replaces Claude Box 3.x, the Qt app, with a TypeScript host
server, an engine in the container image, two Electron apps, and a CLI. For
the upgrade steps, see `docs/migration-3x.md`.

### Added

- A whole-project review scope, as **Whole project** in the launcher and
  `--whole-project` on `aio review start`. The run reviews the tip from Git's empty
  tree, counts every finding as introduced, and adds no branch, tag, or other ref.
- `excludePaths` globs in the policy file, and per-run exclusions in the launcher and
  as `--exclude`. A whole-project run also leaves out lockfiles and minified,
  vendored, and generated files. The preview counts and lists excluded files.
- A faster group preview on large diffs: grouping reads files in parallel and no
  longer compares every file with every other file.
- A `depth` setting for review runs, on the launcher and as `--depth`. The default
  `standard` asks for P1 and P2 findings, with coarser groups, one reviewer pass per
  group, batched verification, and at most 2 rounds, with round 2 on the fixer's diff.
  `thorough` keeps the full pipeline, and stored runs with no depth stay `thorough`.
- At `standard`: higher reasoning effort for batched disprover calls, compact
  findings between agents, and one triage call that can send below-floor P3 findings
  to the fixer.
- A separate cap of 25 rounds for a pre-push run that continues after a push.
- A rough token estimate in the launcher's group preview, computed with no model
  call.
- The Codex medium tier maps to `gpt-6.1-terra`.
- Retry for a failed review run, with **Retry** in the run view and
  `aio review retry RUN_ID`. It resumes at the failed stage from saved state,
  reuses saved calls, and can change roles and the verification floor.
- A verification floor for review runs, on the launcher and as `--verify-floor`.
  Findings below it stay labeled and away from the fixer and the sweep, even when
  already confirmed; unchecked ones stay pending. A run with
  such findings stops with `clean_above_floor` instead of `clean`.
- Model tiers for review runs: code in the engine picks a small, medium, or
  large model for each group and role, with **Auto** or a fixed tier on the
  launcher and `aio review start --tier`, and `tierModels` and `tierPaths` in
  the policy file.
- A list of models that review runs refuse: Claude models with `fable` in the
  name and Codex models with `astra` in the name.
  The list doesn't cover GitHub Copilot, which keeps automatic model selection.
- `aio-server`, a systemd user service that owns Docker, boxes,
  projects, worktrees, secrets, usage, and terminals, with a REST and
  WebSocket API on `127.0.0.1:21400`.
- The AI Orchestrator engine, baked into the image, which runs the review pipeline
  inside each project container.
- A multi-vendor review pipeline with the `offload`, `balanced`, and `fast`
  profiles, cross-vendor verification, a test and lint gate, stop
  conditions, human decisions, and a post-push loop on the pull request.
- Usage ceilings per vendor account, with leases that move work between
  vendors or pause a run until a window resets.
- **AI Orchestrator Review**, an app with a run launcher, a findings browser, a
  policy editor, and a live infrastructure dashboard.
- The `aio` CLI with `box` and `review` commands, plus `migrate`,
  `setup`, and `doctor`.
- Dev servers proxied at `http://PORT.BOX.localhost:21400/`, found
  automatically, with optional explicit TCP maps per project.
- Secrets from 1Password references, served on request by a per-container
  broker socket and the `aio-secret` command in the image, never put
  in a container's environment. When a project has secret references, the
  opening prompt tells the agent how to use `aio-secret`.
- Starting roles for a review run: the run launcher's **Profile and roles**
  section and `aio review start --role ROLE=VENDOR[,VENDOR]` give roles to
  vendors from round 1 over the profile's defaults, through the run
  request's optional `roles` field.
- A repository policy file, `.aio/policy.yaml`.
- Tray icons and desktop notifications.
- A one-time import of 3.x records and settings into SQLite.
- A `.deb` package with the server, the CLI, both apps, desktop entries, the
  systemd user unit, and the image build context.
- An image with a digest-pinned base, pinned CLI versions in
  `image/versions.env`, and a health check on the engine.
- Continuous integration on every push and pull request.

### Changed

- A vendor's limit no longer fails a review run. The engine stops calling that
  vendor, tells the server not to redirect calls to it, moves the role, and pauses
  or asks for a decision when no vendor can take it.
- A role assignment and a profile switch work on a failed run, ahead of a retry.
- The **Model usage** panel in the Boxes app shows each usage window
  that a vendor's CLI reports on its own line, with its own percentage, reset
  time, and sample age. A window whose reset time has passed shows **No recent
  data** instead of a percentage, and the panel refreshes every minute.
- The product name is AI Orchestrator, and the command is `aio`. Container
  names use the `aio-agent-` prefix, the image is `aio-agent`, data lives in
  `~/.ai-orchestrator`, and per-project notes live in `.aio/`. The import
  from Claude Box 3.x reads `~/.claude-box` and renames the boxes.
- Every box runs in its project's shared container. Classic boxes move into
  it on their first start.
- Terminals use xterm.js, with scrollback and selection.
- The box filter also matches container names.
- An empty Starter prompt template turns the starter prompt off.
- Project TCP maps listen on `127.0.0.1` unless a map sets
  `allInterfaces`.
- Project containers drop the `MKNOD` and `SETFCAP` capabilities.
- The container user has no passwordless `sudo`. `sudo` is off unless the
  settings name a 1Password reference for a sudo password, which a container
  gets only as a SHA-512 crypt hash and which `sudo` asks for on every use.
  The server runs its root steps with `docker exec --user root`.

### Removed

- Classic one-container-per-box mode.
- The port pool and the port hint prompt.
- `agent.env` files as a source of secrets.
- The Qt app under `gui/` and the bash launcher scripts. The tag `v3.3.5`
  keeps them.

### Deferred

- macOS and Windows packages.
