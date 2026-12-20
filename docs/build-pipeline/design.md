# Build pipeline design

This document describes the build pipeline, a sister to the review pipeline in
AI Orchestrator. The build pipeline takes a request from a planning
conversation to a release-ready pull request. A team of role-based agents
does the work, the way a small development team does. For the terms this
document uses, see the `GLOSSARY.md` file at the repository root.

A build can be as small as a bug fix or a settings page, or as large as a
whole new app.

## Principles

The build pipeline keeps every principle of the review pipeline: a program
runs the loops, every handoff is a file, vendors check each other,
deterministic work stays deterministic, and every loop has an exit. It adds
the following principles:

- **Plan by conversation, execute by code.** Planning needs judgment and the
  owner, so it happens in a conversation. Execution needs repetition and
  patience, so the engine runs it with rule-based routing.
- **One voice for the owner.** The owner talks to the Project manager. Every
  other agent works behind it, and the owner can still watch and join any
  conversation in the team chat.
- **Roles are data.** Each role is a definition file. Adding or changing a
  role needs no engine change.
- **Small core, specialists on demand.** Every build seats the core team. The
  bench and on-call roles join only when the project or a trigger calls for
  them.
- **Specs and tests before code.** Developers work against acceptance
  criteria and against tests that a different agent wrote. A Developer never
  grades its own work.
- **The owner approves direction, not keystrokes.** The owner approves the
  build plan and anything that changes what the build delivers. Everything
  else runs unattended.
- **The repository holds the record.** Each decision, with its reason, lands
  in the repository, so the owner can learn months later why something works
  the way it does.
- **Seats earn their place.** The pipeline ships in phases. A seat or a step
  joins the default flow only when measurements show that it improves the
  result for its cost.

## Phases

A build has two phases with one handoff between them.

### Planning

Planning is a conversation between the owner and the Project manager, which is
the box's main Claude Code session. An `aio-build` skill gives the session
the Project manager role. The Project manager runs the planning team behind
the conversation:

1. The Analyst turns the request into a spec: stories, edge cases, numbered
   acceptance criteria, a verification method for each criterion, a size
   estimate, and the secrets and external services the build needs.
2. The Librarian answers questions about the existing code and earlier
   decisions.
3. The Architect writes the architecture, the contracts, the milestones, and
   the task graph.
4. Specialists add design consults, such as privacy constraints.
5. The Critic attacks the plan in a meeting. The Architect revises it until no
   major objection remains or the meeting reaches its round cap.
6. The engine records each decision as a file when it happens. The Scribe
   turns those files into the committed record.

A request can start as free text or as a GitHub issue. A build plan that
starts from an issue links back to it. Only the owner starts a build. An
issue is input to planning, and nothing starts a build from an issue by
itself.

When the owner approves, the Project manager freezes and versions the build
plan in the `.aio/builds/SLUG/` directory and starts execution through the
skill. Replace `SLUG` with a short kebab-case name for the build.

At approval, the Project manager asks whether the build can push its build
branch and open its pull request, unless the owner already said so. The build
plan records the answer. Without that answer, the build stops at an
escalation before the push.

### Execution

The engine carries out the build plan in the background. The owner watches in
the Builds area of the Boxes app, or not at all. Execution ends
when the build is release ready or when it needs a decision that only the
owner can make.

Execution has three parts, as the following table shows. Using the product
is the last part of build and test, not a part of the review, so the review
reads the fixes that using it leads to:

| Part | Steps |
|---|---|
| Build and test | Preflight, Contracts, tests first, tasks, brief tests, and harden |
| Review | The review run and its fixes |
| Release | Release ready |

## Build size

The Analyst estimates a build size, and the owner can change it. The size
sets the planning seats, the Critic meeting's round cap, and the task limit,
as the following table shows:

| Size | Example | Planning | Task limit |
|---|---|---|---|
| Small | A bug fix | The Project manager writes the spec and plan itself. No Critic. | One task |
| Medium | A settings page | The full planning team, with a Critic meeting of one round | Five tasks |
| Large | A new app | The full planning team, with a Critic meeting of up to three rounds | No limit |

Tasks run one at a time, in dependency order, at every size. The design
plans parallel Developers for medium builds and the release train for large
ones, but each joins only when a measurement shows a gap that it closes; see
[Delivery phases](#delivery-phases).

### Flow

The Analyst also recommends a flow. A small or medium task that isn't
high-risk gets the single-session flow: one Developer session, one review
run, and a fix pass in the same session. A large task or a high-risk one
gets the pipeline. A task is high-risk when it changes stored data, runs a
migration, or crosses an account or security boundary across several
packages. The engine refuses a spec whose recommendation breaks this rule.

This rule is the size threshold: in the T1 and T2 measurements, the
pipeline didn't pay off below it. For the reasons, see the
`docs/adr/0008-route-builds-by-size-to-a-single-session.md` file.

The Project manager shows the recommendation to the owner before planning
goes further. The owner can choose either flow, and the freeze records the
choice (`aio-build freeze --flow`) in the frozen version, the build plan's
`flow` field, and the status file.

A single-session build runs these steps of the milestone loop and skips the
rest:

1. **Preflight**, as in a pipeline build.
2. **Tasks**, with one Developer session. The first task's call starts the
   session, and every later task and attempt resumes it. The task gate
   checks each attempt. No tests are locked, so the Developer writes the
   tests that show each criterion holds, in its owned files.
3. **Brief tests**, as in a pipeline build, for a plan with owner's
   criteria.
4. **Harden**, without the UI check, which needs a test lock: the build
   branch must work from a fresh clone.
5. **Review**: one review run on the whole build diff, as in single PR
   mode. The run's fixer resumes the Developer's session, so the confirmed
   findings go back to the session that wrote the code.
6. **Release ready**, without the criteria trace and the Scribe. The
   final gate, the push answer, and the push and CI loop run as in a
   pipeline build. The pull request lists the criteria as the plan states
   them, and the digest lists the criteria and the usage by seat and step.

It skips the Contracts step, tests first, and the Scribe. Usage is recorded
by seat and step as in a pipeline build, so the two flows compare over time.

### Default planning answers

The Analyst lists each open question with a recommended answer and a flag
for whether another answer would change an acceptance criterion. The
Project manager asks the owner only the flagged questions. For every other
question, the draft plan takes the recommended answer and lists it in the
build plan's `defaultedAnswers` field, which the planning status file and
each hand-off show. The owner can still overrule a defaulted answer, and
plan approval stays the owner's decision.

### Owner's criteria

The owner's criteria are the criteria the owner stated, word for word. The
Analyst copies them into its spec's `ownerCriteria` list, and the engine
refuses a spec whose owner's criteria no Analyst brief of the build holds
word for word, white space and Markdown emphasis aside. A build that starts
from an issue skips that check, because the engine doesn't read the issue.
The draft plan and every frozen version keep the list in `ownerCriteria`.

The owner's criteria rank above the acceptance criteria that the planning
team derives from them, above the defaulted answers, and above the policy's
wording. The engine enforces that order as follows:

- **Departing questions:** the Analyst never recommends an answer that
  departs from an owner's criterion. A question whose honest answer departs
  from one names it in `conflictsWith`, has no recommended answer, and has
  `changesCriterion` set. The planning status file asks it as "this departs
  from owner criterion N: keep the criterion or change it?". The draft plan
  never defaults it, even when the owner said to take the recommended
  answers, and a freeze refuses a plan whose `defaultedAnswers` answer it.
- **Every seat hears them:** the planning context of the Analyst, the
  Architect, and the Critic, and the prompt of every execution seat, list
  the owner's criteria with the precedence statement. The execution seats
  include the Developer, the Test engineer, the Coverage checker, the
  Brief tester, the Debugger, the Scribe, and the review run's fixer.
- **The Critic checks them:** before the plan freezes, the Critic checks
  each acceptance criterion and each defaulted answer against the owner's
  criteria, and raises each contradiction as a major point.
- **The review fixer follows them:** the build review run's fixer fixes a
  confirmed finding that a derived criterion or a locked test stands
  against, when the owner's criteria support the fix, and updates the
  locked test in the same commit. It leaves a finding unfixed only when an
  owner's criterion requires the current behavior, and names that
  criterion. After a clean review run, the engine locks each locked test
  that the fixer changed and records it as an amendment; see
  [Test disputes](test-disputes.md#review-amendments).

## Team

The following sections list the roles. Each role is a Markdown file with YAML
front matter that holds the role's purpose, activation, inputs, outputs and
their schemas, permissions, default placement, and rules. AI Orchestrator
ships the role library. A repository overrides a role by name, or adds one,
in its `.aio/team/` directory. During planning, the owner can tell the
Project manager to change a role's rules for one build, and the Scribe
records the change in the build plan.

For the fields of a role file and how the engine loads it, see
[Role definition format](roles.md).

### Specialties

Each agent runs as its own session, which the engine starts from the role
definition. No two agents share a context.

A specialty is a named pack of guidance for one technology, such as Node.js,
TypeScript, or Go. The Architect tags each task with its specialties, and the
engine adds those packs to the prompt of every agent that works on the task:
the Developer, the Test engineer, and the fixer. A task can have several.

A role sets the job and its rules. A specialty adds knowledge of the
technology. One Developer role therefore covers every technology, and a
technology that needs different rules gets a role file of its own.

A specialty names a skill in the account's skills folder, and the engine
reads that skill's text for an agent on any vendor. A repository adds its own
specialties in its `.aio/team/specialties/` directory. Usage reports break
down by seat and by specialty. For how to add a specialty, see
[Specialties](specialties.md).

### Core team

Every build seats the core team, scaled by build size.

| Role | Purpose | Output |
|---|---|---|
| Project manager | The owner's single point of contact. It runs planning, triages escalations, and directs the build team. | Decisions, directions, and digests |
| Analyst | Turns the request into a spec | The spec and acceptance criteria |
| Architect | Designs the structure and splits the work | The architecture, contracts, milestones, and task graph |
| Critic | Attacks the plan before any code exists | Objections with severities |
| Test engineer | Writes tests from the criteria before the code exists, fills the brief tests' adapter, then tries to break the integrated code | Tests, fixtures, UI checks, adapters, and bug reports |
| Brief tester | Writes black-box behavior tests from the owner's criteria without seeing the code | A brief test suite outside the repository |
| Developer | Writes the code for one task, and fixes review findings | Commits on a task branch |
| Simplifier | Removes bloat without changing behavior | A cleanup commit |
| Scribe | Writes the record | ADRs, glossary entries, the architecture doc, the walkthrough, changelog entries, and closing records |
| Librarian | Reads the record and the code | Answers about the code and earlier decisions |

### Bench

The engine seats bench roles from the project's traits and its policy file.

| Role | Seated when | Output |
|---|---|---|
| UI designer | The project has a user interface | Component hierarchy, design tokens, and interface text |
| Data engineer | The project has a database or complex queries | Schemas, migrations, and index plans |
| DevOps engineer | The project ships containers, CI, or deployments | Container files, CI workflows, and environment templates |
| Technical writer | The project is public, exposes an API, or needs setup docs | The README, API reference, and guides |

### On-call roles

The engine activates an on-call role when its trigger fires. Every trigger
runs as code. The Project manager can also seat any role by hand.

An on-call role takes one of two forms. A seat puts an agent to work. A review
lens adds a focus area to the build's next review pipeline run and starts no
agent of its own.

| Role | Trigger | Form |
|---|---|---|
| Debugger | Two gate failures in a row on one failure fingerprint | Seat |
| Integrator | A merge conflict, or a contract test that fails after a merge | Seat |
| Migration specialist | A change to a schema, a public API, or a stored format | Seat |
| Performance engineer | A change to a hot path that the policy file marks, or a failed performance budget | Review lens |
| Dependency auditor | A change to a lockfile or a dependency manifest | Review lens |
| Privacy reviewer | A change to a regulated-data path that the policy file marks | Review lens |
| Accessibility reviewer | A change to user interface files | Review lens |

### Specialist hooks

A specialist role can contribute in two ways, and it has no stage of its own:

- **Design consult:** during planning, it adds constraints and acceptance
  criteria to the spec.
- **Review lens:** during execution, it adds a focus area to the review
  pipeline's reviewers.

Security works this way too. Its review lens is always on, and its design
consult runs when a build touches risk paths.

## Placement

Each seat has a placement: a vendor, a model tier, and an effort. The tiers are
the review pipeline's `large`, `medium`, and `small` tiers, which map to
concrete models in the policy file. Each of the following levels overrides
the one before it:

1. The role library default.
2. The single-vendor setting, which places every seat on one vendor.
3. The build plan.
4. A live change during execution, which takes effect when the next agent
   starts in that seat.

The following table lists the defaults:

| Role | Vendor | Tier | Effort |
|---|---|---|---|
| Project manager | Claude | The box's model | The box's effort |
| Analyst | Claude | Large | Medium |
| Architect | Claude | Large | High |
| Critic | Codex | Large | High |
| Test engineer | Codex | Large | Medium |
| Developer | Claude | Large | Medium |
| Debugger | Claude | Large | High |
| Simplifier | Claude | Medium | Medium |
| Integrator | Claude | Medium | Medium |
| Design consults and bench roles | Codex | Medium | Medium |
| Scribe | Codex | Medium | Low |
| Librarian | Codex | Small | Low |

Copilot is off by default because of its small allowance, and no step
requires it. The owner can turn
it on for a build as a second Critic or as a pull request reviewer. With
the single-vendor setting, a rule that requires another vendor falls back to a
fresh session on the same vendor. Without it, a seat on its shipped default
vendor moves to the first other vendor (Claude, then Codex) when a rule
excludes that vendor, such as a coverage check whose Test engineer the plan
places on Claude. A vendor that the plan, a live change, or a repository role
chose stays, and the engine raises a placement escalation instead.

The owner asks for the single-vendor setting, such as "Claude only", before
planning starts. The Project manager passes `--single-vendor VENDOR` to the
first `aio-build plan` request, and the planning record keeps the vendor:
every planning seat, consults included, runs on it, and the Critic runs as
a fresh agent on the Architect's vendor instead of refusing the meeting. A
freeze writes the vendor into the build plan's `singleVendor` field, and
refuses a plan that names another one. A build plan written without
planning seats sets the field itself. During execution, the setting holds
for every seat call, and the build's review run gives every role to the
vendor with the cross-vendor rule off (see
[Run on one vendor](../review-pipeline.md#run-on-one-vendor)). No call of
the build, a limit fallback included, goes to another vendor.

## Team chat

The team chat is where agents exchange messages and where the owner watches
and joins in. AI Orchestrator owns it as a message bus, and agents from every
vendor reach it through an MCP server.

Every message is a file in the build's directory, and the app displays those
files as a conversation. An agent doesn't write a chat message about its
work. The handoff, the question, the meeting reply, or the bug report is the
message.

### Messages

Each message has a sender, an addressee, a type, a task or milestone, and a
body. The engine delivers a message straight to its addressee. The Project
manager isn't in the path, so a message costs tokens only in the context that
receives it. The Project manager receives digests that code builds, not the
raw traffic.

When a message names no addressee, the engine routes it by type:

- **Test dispute:** to the Test engineer.
- **File request:** to the Developer of the task that owns the file.
- **Contract question:** to the Architect. The Architect's seat is
  read-only, so a Developer that needs a contract changed sends a contract
  dispute in its report instead.
- **Any other type:** to the Project manager.

An agent can send five questions per task, a cap that the build plan can
change. A question past the cap goes to the Project manager as an escalation.

### Owner posts

The owner can post to any agent, and only that agent spends tokens. The
engine records each owner post as a decision and attaches it to the task.
The tests, the UI checks, the reviewers, and the Simplifier then work from
the post and don't undo it. When an owner post contradicts an acceptance
criterion, the engine flags the post to the Project manager as a change to
the build plan.

### Direct messages

An agent can message the owner directly, for example to raise a concern that
the Project manager dismissed. Each agent has a rate limit, such as two
direct messages per milestone. A direct message doesn't pause work by itself,
and the Project manager and the record can see every one.

### Session resume

The engine stores the session ID of every agent, with its seat and task. When
a message arrives for an agent whose turn ended, the engine resumes that
session, so the agent doesn't rediscover the code. Three rules apply:

- **Size:** a resumed session rereads its whole history, at full price after
  the vendor's prompt cache expires. When a session is larger than a set
  threshold and its cache expired, the engine starts a fresh agent with the
  task's files and the message thread instead.
- **Staleness:** the engine adds a summary of the commits that landed after
  the session's last turn.
- **One turn at a time:** the engine queues the messages for each session.

### Views

The app filters the messages by task, milestone, and seat. A slice is the set
of messages that one agent received, and the owner can view each agent's
slice. Channels and side chats, which group messages into threads with
several members, join only when a measurement shows a gap that they close.

### Meetings

The Project manager opens a meeting for one proposal. Each turn is a message,
and code takes the turns:

1. The proposer posts the proposal.
2. Each invited role replies once per round. A reply is concise and
   structured, with a soft cap of about 200 words that the role definition can
   change. It states a position (object, concern, or no objection), a severity
   (major or minor) for each point, and the reasons.
3. The proposer revises. The meeting repeats until no major objection
   remains, or until it reaches its round cap. The build size sets the
   default cap: one round for a small or medium build, so that planning
   doesn't grow the design past the acceptance criteria, and three for a
   large build.
   The Project manager can end the meeting earlier, such as once the plan
   it discusses is frozen. The turn under way stops, and the major
   objections of the last full round stay open.
4. The Project manager reports the outcome and any open objections.

The owner's posts in a meeting jump the queue. Every member reads them at its
next turn.

## Milestones

A build has one or more milestones, each a working and tested increment.
The build plan sets one of two delivery modes:

- **Single PR (the default for small and medium builds):** milestones are
  checkpoints on one build branch, and the owner gets one pull request.
- **Release train (the default for large builds):** each milestone becomes its
  own pull request. When the owner hasn't merged milestone N yet, milestone
  N+1 stacks on its branch. When the branch of milestone N changes after
  milestone N+1 starts, the engine rebases milestone N+1 and reruns its
  full suite. A conflict seats the Integrator.

Task branches and integration branches stay internal. In single PR mode, the
build moves to the next milestone without waiting and sends the owner a
digest. The owner can tell the Project manager to pause after any milestone.

### Preflight

Before the first milestone, the engine makes the fresh build worktree ready
with the build plan's setup commands, such as a dependency install. Each
setup command runs once, before every other command, with the leading
`NAME=value` assignments of the plan's test commands in front, or in an
`export` before a setup command that isn't one simple command, so the
dependencies install for the same Node.js or interpreter that the tests
use. A setup command that fails stops the build with a `preflight`
escalation that holds the command's output tail. A plan without setup
commands runs none: when the worktree's root holds a lockfile, such as
`pnpm-lock.yaml`, the engine sends the Project manager a warning that names
it instead of guessing a package manager. Agents never install
dependencies or rebuild native modules themselves; a task that changes the
dependencies reruns the plan's setup commands as written.

The environment is plan state. What the setup commands put outside the
build's files, such as a package manager shim or a Playwright browser
cache, lives in the container, and a box restart loses it. Preflight
records the container's start identity, the boot ID and the start time of
process 1, in the `preflight.json` file. When a drive starts in a container
with another identity, such as after a restart or an engine install, the
engine runs the setup commands and the check that the plan's commands run
again before any agent call, records the rerun under `restarts`, and raises
a `preflight` escalation when one fails. Setup commands must therefore be
safe to run more than once. When the Project manager repairs the
environment by hand to resolve a `preflight` escalation, it passes the
repair's command with `aio-build resolve SLUG ESCALATION retry --setup
"COMMAND"`. The engine adds the command to the plan's setup commands, after
earlier repairs and before the plan's own commands, which the repair can be
needed for, so every later setup run replays it.

The engine then checks that the test, type check, and lint commands that
the build plan names all run, and records a baseline from three runs of the
repository's tests:

- **Known failing:** a test that fails in every run. It doesn't block a
  task or count as a regression. The final gate before release doesn't
  excuse it: see [Release ready](#release-ready).
- **Flaky:** a test whose result differs between runs. The engine quarantines
  it. Its result doesn't block the build, count as a regression, or feed a
  failure fingerprint.
- **Known check failures:** the lines that a failing type check or lint
  command prints at preflight, with line and column numbers left out. A
  later run of that command that prints only those lines doesn't fail the
  task gate; a new line does. The final gate before release doesn't
  excuse them.

The Scribe lists both kinds of test in the pull request.

### Milestone loop

Each milestone runs these steps in order:

1. **Contracts.** A Developer writes the shared types and interfaces, with
   stubs, so that tests compile against the real signatures. See
   [Contracts](#contracts).
2. **Tests first.** The Test engineer writes the milestone's acceptance and
   contract tests from the criteria and the contracts. The engine checks the
   tests and locks them.
3. **Tasks.** Developers work tasks from the task graph in dependency order,
   one at a time, in the build worktree. Each Developer gets a context pack that code
   assembles from the task: its owned files, contracts, criteria, and its
   excerpt of the build plan. See [Context pack](#context-pack).
4. **Integrate.** The engine merges task branches in dependency order and runs
   the full suite.
5. **Brief tests.** An agent that never saw the code writes behavior tests
   from the owner's criteria, and the build must pass them before its
   review. See [Brief tests](#brief-tests).
6. **Harden.** The build must work as a product before its review: the build
   branch runs from a fresh clone, and the Test engineer locks a passing
   test for each UI check criterion. In a medium or large build with a start
   command, an agent then uses the product, and the Developer fixes the bugs
   it finds. See [Harden](#harden).
7. **Simplify.** The Simplifier cleans up, and the tests must stay green.
8. **Review.** The engine starts a review pipeline run, with the review lenses
   of every seated specialist as focus areas. The Developer seat fills the
   fixer role. The run's verification floor is `P3`: a disprover checks every
   cluster above `nit` in rank order, the fixer gets every confirmed finding,
   P3 included, and a `nit` is listed without a disprover call.
9. **Release ready.** In release train mode, the milestone goes to the
   post-push loop. In single PR mode, the next milestone starts.

The engine runs the Contracts, Tests first, Tasks, Brief tests, Harden,
Review, and Release ready steps, after preflight. The Integrate and Simplify
steps join only when a measurement shows a gap that they close; see
[Delivery phases](#delivery-phases). A single-session build runs fewer
steps still; see [Flow](#flow).

The review pipeline runs once for each pull request. In release train mode,
it runs on each milestone diff. In single PR mode, it runs one time, on the
whole build diff after the last milestone, and the earlier milestones end
with the full suite.

The build size sets which steps run, as the following table shows. The
Integrate and Simplify rows show the design for when those steps join:

| Step | Small | Medium | Large |
|---|---|---|---|
| Contracts | Skipped | Runs | Runs |
| Tests first | One failing test for the change | Runs | Runs |
| Tasks | One task | Runs | Runs |
| Integrate | Skipped | Runs | Runs |
| Brief tests | Runs | Runs | Runs |
| Harden: the product runs | Runs | Runs | Runs |
| Harden: use and fix | Skipped | One round | Up to two rounds |
| Simplify | Skipped | Last milestone only | Each milestone |
| Review | Runs | Runs | Runs |

The build size also limits the tasks in the build plan, because each task
costs a cold Developer start. The plan check refuses a small plan with more
than one task and a medium plan with more than five, at a freeze and at a
start. A large plan has no limit. The Contracts step doesn't count as a task.
Every planning seat hears the limits in its prompt.

### Contracts

In a medium or large build, the Contracts step runs after preflight and
before tests first. Without it, the Test engineer can't test a criterion
whose types, routes, or schemas don't exist yet: its tests fail on imports,
not on assertions. The step works as follows:

- **Scope:** the contract files are the union of every task's `contracts`
  list. A small build, and a plan whose tasks list no contract files, skip
  the step, and `STATUS.md` shows it as skipped.
- **Work:** a Developer writes each contract file, and a stub with the real
  signature for each function, route, or command that the tests call. A
  stub returns a value of its type that doesn't meet the criteria, so a
  test fails on an assertion. The Developer may change the contract files
  and the tasks' owned files, but no test path, with two exceptions for an
  existing test that a contract change breaks, such as a route catalog
  test with a case for every route: a test that a task lists in its
  `contracts`, and a file that a resolution of the step's escalation gives
  it with `--own`.
- **Gate:** the task gate runs the plan's test, type check, and lint
  commands. Each must pass, or fail only the way the preflight baseline
  records, so the existing suite stays green. A failed attempt goes back
  with the gate report, up to the attempt cap of a task, and then escalates
  as `contracts`. An attempt that fails only on existing files that the
  step can't change, or that passes but changed such files, escalates as
  `contracts` at once and names the files, because another attempt can't
  pass without them.
- **Commit:** the engine commits the contracts and stubs before tests
  first, and the tasks start from that commit.

The Contracts step owns the contracts, so the Architect doesn't plan a task
whose only job is to write them. Each task lists, in `contracts`, the
contract files that it implements, and owns the files of its own code,
stubs included. A plan that still has such a task, such as a plan frozen
before the step existed, runs it as an ordinary task after tests first: its
contract files exist by then, so the task finishes what the step left.

### Tests first

The tests are the standard that grades the build, so the engine checks them
before any Developer starts:

- **Criterion IDs:** each test names the acceptance criterion that it serves.
- **Red check:** the engine runs the tests against the contract stubs. Each
  test must fail on an assertion, not on a syntax, import, load, or setup
  error, and its command must run at least one test. A test that passes
  before the code exists goes back to the Test engineer, unless the build
  plan marks its criterion as one that already holds. Each test's command
  runs with the leading `NAME=value` assignments of the plan's test commands
  in front; see [Per-test commands](task-graph.md#per-test-commands).
- **Rounds:** the engine sends tests that fail these checks back to the
  Test engineer, with the problems, for another round. The Test engineer
  gets three rounds, and one more for every five criteria it tests, up to
  ten rounds. A round after the third runs only while the round before it
  left fewer problems than the one before that. When the rounds run out, or
  a round after the third makes no progress, tests first raises a
  `tests_first` escalation. The Test engineer's brief tells it to write at
  least one test for every criterion before it adds more cases to a
  criterion that already has one.
- **Coverage check:** in medium and large builds, an agent on a different
  vendor from the Test engineer reads each criterion with its tests, one
  time. It reports each criterion that the tests don't check, and the Test
  engineer revises once.
- **Test lock:** the engine records a hash of each test file. The gate fails
  a Developer commit that changes a locked file. A Developer can add tests of
  its own. A change that only reformats a locked file, such as the project's
  formatter makes, passes, and the engine locks the reformatted file when the
  gate passes. For a JavaScript or TypeScript file, both versions must parse
  to the same syntax tree, with the same comments; layout such as
  whitespace, semicolons, trailing commas, and quote style doesn't count. In
  another file, only trailing whitespace can change. Files whose
  indentation or trailing spaces carry meaning, such as Python, YAML, and
  Markdown, and files that can hold multi-line strings take no such change.
  The check refuses whatever it can't prove is formatting.

A Developer that believes a locked test is wrong sends a test dispute with
its reason. The dispute goes to the Test engineer, not to the Project
manager, and it doesn't count as a gate attempt. It ends in one of these
ways:

- **Amended:** the Test engineer fixes the test. The fixed test must pass the
  red check and the plan's lint commands; a fix that fails the lint goes
  back to the Test engineer once. The engine locks the fixed version and
  records the amendment with its reason.
- **Rejected:** the Test engineer answers with its reason, and the Developer
  continues.
- **Ruled on:** a second dispute about one test, or a third dispute in one
  task, goes to the Project manager.
- **Escalated:** an amendment that changes what a criterion means is a change
  to the acceptance criteria, so it goes to the owner.

A Developer that believes a contract file is wrong sends a contract dispute
the same way. It goes to the Contracts step's Developer seat, which owns the
contracts, and it doesn't count as a gate attempt either. For details, see
[Contract disputes](test-disputes.md#contract-disputes).

### Tasks

A task is the smallest unit of work in the task graph. Each task has the
following:

- An owned file set, which the Architect assigns.
- The contracts that it implements.
- The acceptance criteria IDs that it serves.
- The tests that must pass.
- Its dependencies.

Each task costs a cold Developer start, so the Architect plans fewer,
larger tasks within the build size's task limit, and merges tasks rather
than splits them. Tasks run one at a time; parallel Developers, with a
default cap of three that the build plan can raise, join only when a
measurement shows a gap that they close.

The Architect predicts each owned file set from the code that exists, and a
prediction is often incomplete. The engine enforces the sets and repairs
them:

- The gate compares each task's diff with its owned file set.
- A file that the task creates, or a file that no task owns, joins the task's
  set, and the engine records the change.
- An attempt that passes the tests, the type check, and the lint, but
  changes files outside the task's owned file set, raises an
  `unowned_files` escalation at once, with the files and their owners, so
  that the Project manager can give the task the files before it spends
  its other attempts. The Contracts step does the same with a `contracts`
  escalation, and a resolution with `--own` gives the step the files.
- A change to a file that another task owns fails the gate. The Developer
  sends a file request. When the owning task hasn't started or is finished,
  the engine grants the request and adds a dependency between the two tasks.
  Otherwise, the owning task's Developer makes the change.
- The build plan lists the shared files, such as dependency manifests,
  lockfiles, route indexes, and migration lists. Any task can declare a
  shared file, and the engine doesn't run two tasks that declare the same
  shared file at the same time.

For the dependency rules, the gate's treatment of earlier and later tasks,
and oscillation, see [Task graph](task-graph.md).

### Context pack

A Developer that surveys the repository before it starts pays for that
survey on every cold start: in the T2 measurement, each one cost about 2.4M
tokens in. So the tasks step gives each task's call a context pack in its
prompt, under the `Context pack` heading, and the prompt tells the agent
not to survey the repository. The pack holds these parts:

- **Build plan excerpt:** the build title, the task's milestone and its
  goal, the task's own entry, the tasks it builds on, its tests, the shared
  files, and the architecture up to 8,000 characters.
- **Acceptance criteria:** the text of each criterion that the task serves,
  and no other.
- **Contract files:** the current contents of each contract file.
- **Owned files:** the current contents of each owned file, with each glob
  expanded to the files it matches. An owned file that doesn't exist yet is
  listed as one the task can create.

The pack bounds its size, so that a task with large files doesn't trade a
survey for an equally large prompt:

- A file over 24,000 characters goes in by reference: its path, size, and
  line count, for the agent to read the parts it needs from the worktree.
- File contents stop at 120,000 characters in all, about 30K tokens. Each
  file past that point goes in by reference.
- A binary file goes in by reference.
- One glob lists at most 200 files, and the pack gives the count of the
  rest.

The engine builds the pack when the task's first attempt starts and saves
it as `tasks/TASK/pack.md` in the build directory, with its key and the
files it includes in `tasks/TASK/pack.json`, where `TASK` is the task ID.
Every later attempt reuses the saved pack, so a retry and a restarted
engine send the same text, and the pack says that the worktree holds the
agent's earlier work. A plan amendment that changes the task's entry, such
as `own` on a retry, changes the key, and the next attempt gets a fresh
pack.

### Task gate

After each Developer attempt, the gate runs these checks:

- The task's tests.
- The tests that earlier tasks in the milestone made pass.
- Type checks and lint.
- The test lock and the owned file set.

When a test fails, the gate runs it one more time. A test that then passes
is flaky, and the engine quarantines it. When the build wrote that test, it
also goes back to the Test engineer.

A failure fingerprint is the set of failing checks, each with its first error
line after the engine strips line numbers, paths, addresses, and timestamps.
When the gate fails twice in a row on the same failure fingerprint, the
engine seats the Debugger, and the Developer applies its diagnosis. After four
attempts, the task escalates.

### Brief tests

A build's own tests encode its Developers' reading of the brief. In one
measured build, the code passed its 216 unit tests and 50 end-to-end tests
and still failed three tests that a person wrote from the brief alone: a PIN
silently cut to eight digits, and a badge that counted only the user's own
chores. So after the tasks, and before the review, the build must pass
behavior tests that an agent wrote from the owner's criteria without
seeing the code. The step runs in every flow and size, for a plan with
owner's criteria, unless the plan sets `briefTests` to `false`. A plan
without owner's criteria skips it, and `brief-tests/result.json` says why.

The step has three parts, and each saves its record under `brief-tests/`
as it goes, so a restarted engine continues from the last finished part:

1. **The suite.** The engine writes `brief-tests/brief.md`: the owner's
   criteria, word for word, one numbered line each, and then the owner's
   brief, word for word, when the plan has one in its `ownerBrief` field.
   The Project manager gives the owner's brief at planning with
   `aio-build plan SLUG analyst BRIEF_FILE --owner-brief FILE`. The Brief tester writes
   a black-box suite from it, in Node.js unless the brief names another
   product kind: test files, and adapter files whose functions throw an
   error that starts with `BRIEF_ADAPTER_UNFILLED`. Every app-specific
   detail, such as a label or a route, goes in the adapter. The engine
   checks each round, up to three rounds:
   - Each test names its owner's criteria and the brief lines it checks,
     such as `L5-6` or `L5, L11-12`. The lines must include a line of each
     criterion it names, and the test file must name the test's ID. A test
     that names no criterion must cite a line of the owner's brief: a rule
     the brief states but no criterion does is optional to cover.
   - Each owner's criterion has at least one test.
   - The red check: the engine clones the build base into a temporary
     folder and runs each test against it with the adapter unfilled. Each
     test must fail, on an assertion or on the adapter's error, and not on
     a syntax, import, or load error, a timeout, or a run of no tests. A
     test that passes there checks nothing about the product.

   A round that passes saves the author's files in `brief-tests/authored/`.
   Nothing else changes them: the engine puts them back before every run.
2. **The adapter.** The Test engineer, who sees the app, fills each adapter
   function in so that it drives the app's real interface, as the held-out
   suite's scorer does: a browser through Playwright for a web app, the
   command line for a CLI, or the public API for a library. It may change
   nothing else; the engine puts back any other change, in the suite or in
   the worktree. A function that the app has no way to support stays
   unfilled, and the tests that use it fail: that failure is a finding.
3. **The run.** The engine runs the suite's setup commands and each test in
   `brief-tests/suite/`, with `APP_DIR` set to the build worktree. A failing
   test goes to a Developer fix call, with the test's brief lines, its
   source, and its output, through the same fix path as the final gate.
   After two fix calls that leave a test failing, the step raises a
   `brief_tests` escalation; a retry gives two more fix calls. When every
   test passes, the engine saves the trace in `brief-tests/result.json`:
   each owner's criterion with its tests.

The Developer can't change a brief test: the suite lives outside the
repository. A Developer that believes a test misreads the brief disputes it
in its report's `dispute` field. The test stays, and the dispute goes to the
owner as a `brief_tests` escalation at the owner level. The owner's `retry`
keeps the test, and the Developer's next fix calls hear the ruling. A
`clarify` with the owner's reading sends the test back to the Brief tester,
which amends the suite; the amended suite goes through the same checks and
gets its adapter filled again. A dispute that names an adapter file instead
sends the adapter back to the Test engineer.

The review run's intent ends with the trace, so the reviewers spend on what
behavior tests rarely reach: error paths, unlisted methods, time and
ordering, restored data, and operations across features. The release ready
step runs the suite again on the final branch, after the review's fixes, and
its digest names the suite.

#### Why the Brief tester can't read the code

The Brief tester is a confined seat: its role file says `access: confined`.
The engine enforces the confinement through what the seat can read, not
only through its prompt:

- The engine copies the brief and the author's own earlier files into a new
  folder outside the repository, and starts the agent there. The folder
  never holds the filled adapter, which shows the app.
- The call has no shell. It may read and edit only that folder: Claude Code
  runs in `dontAsk` mode, with `Read` and `Edit` allowed under the folder
  alone, and denied for the repository, the build worktree, and the build
  directory.
- The call gets no team chat, no session that a message could resume, and
  no decision log, since each of those can carry the code.

Only the Claude CLI can confine an agent this way: Codex and Copilot can
read any file in the container. Their adapters refuse a confined call, and
the plan-approval check refuses a plan that places the Brief tester on
another vendor, through `singleVendor` or `placements`. Such a plan can set
`briefTests` to `false` to build without brief tests.

#### How the brief tests fit with Harden

The brief tests and [Harden](#harden) both exercise the finished product
before the review, and they divide the work by what each can see. The brief
tests own conformance to the owner's words on ordinary paths, written
without the code. Harden runs after them, so it starts from a build that
passes them, with the code and the running app in view.

### Harden

Harden is the last part of build and test. It runs once, after the brief
tests and before the review, in every flow and size, so the Developer's
fixes and the tests that it leads to are part of what the review reads. It
has three parts, in order. The first two answer whether the product runs:

1. The [fresh-clone check](#fresh-clone-check), with its Developer fix
   calls.
2. The [UI check](#ui-check), for each UI check criterion that no locked
   test names. A single-session build locks no tests, so it skips this
   check.
3. [Use and fix](#use-and-fix), which finds and fixes the bugs that the
   build's tests miss.

Each part saves its records under `harden/` as it goes, so a restarted
engine continues from the last finished one. A part that runs out of fix
calls or rounds, or that the environment blocks, raises a `harden`
escalation.

[Release ready](#release-ready) runs the two checks again, with records, call
keys, and fix counts of its own under `release/`. The review's fixes can
break a fresh clone that harden passed, so the fresh-clone check always
runs again. The UI check's tests are in the test lock by then, and the
criteria trace reruns them, so release ready runs the UI check only for a
criterion that still has no locked test.

#### Use and fix

An agent uses the finished product the way a person does and writes a
failing test for each bug. The Developer then fixes the bugs against those
tests. A medium pipeline build whose plan has a start command gets one
round. A large one gets a second round when the first one locked the test of
a high or medium bug. A small build, a single-session build, and a build
without a start command skip it, and `harden/use.json` and the release ready
digest say why. Each round has three parts.

**Use.** A fresh Test engineer call starts in a throwaway clone of the build
branch, where the engine ran the plan's setup and build commands. The prompt
holds the owner's brief with line numbers, the criteria, the start commands
and their ready probes, the brief tests that pass, and flows through the
state that several files share. In a second round, it also holds the first
round's bugs, the commits since, and the areas that the first round left
out. The agent tries flows across features, unusual orders, undo and edit
after completion, bad input, restarts, and restored data.

- For each bug, the agent reports a title, a severity, the steps, the
  expected and actual results, a basis, and a failing test in a file of its
  own. A basis is a criterion, a line of the owner's brief, or one of
  `crash`, `server_error`, `data_loss`, and `security`. The engine checks
  that a named criterion or line exists. A bug without a valid basis moves to
  the list of undefined behavior, and nobody changes code for it.
- The engine takes only test files from the clone: a path that the plan's
  test entries cover, a test file added to a folder that holds one of the
  plan's test files, or a file that `--own` gave. It never takes a change to a
  locked test.
- A call stops at 3 million input tokens, cache reads included. The adapter
  counts them while the call runs: Claude Code reports them after each model
  response, and the engine reads Codex's rollout file every 5 seconds. The
  engine stops a call when its next response would pass the cap, so the
  responses in flight can take it past the cap. All attempts of one call
  share the cap.
- A call that stops at a limit on tokens, time, turns, or output isn't made
  again. The agent saves its report after each bug, and the engine goes on
  with the saved report and the test files. The record and the digest say
  that the call stopped.
- After the call, the engine stops every process that still runs in the clone
  and deletes the clone, also after a failure or a cancel. When a process
  from elsewhere holds the start command's port, the step escalates and
  leaves the process alone.
- An engine that restarts during the call stops what the call left running,
  deletes its clone, and makes the call again in another clone. The attempts
  that the engine recorded count against the token cap.

**Check.** The engine runs each bug's test twice in the build worktree with
the red check, and the plan's type check and lint commands with the tests in
place. A test that passes, fails on an error instead of an assertion, or
gives two different results goes back to the Test engineer once with the
reason. A test that still doesn't hold is dropped, and the digest lists its
bug as unproven. The rest are committed and join the test lock.

Each bug gets an ID such as `BUG:1`, which the test lock holds in place of a
criterion ID. A plan ID can't hold a colon, so the criteria trace, the UI
check, and a park never take a bug's test as proof of a criterion, even when
the test names one.

**Fix.** One Developer call gets all of the open bugs. The engine then runs
every bug's test and the plan's test, type check, and lint commands. A round
gets at most two fix calls. A bug that is still open raises a `harden`
escalation, and a retry gives two more. The Developer can dispute a bug's
test, and the owner decides, as for a brief test.

Only the owner can accept a bug as known. Its test then leaves the branch and
the test lock, so the final gate and CI stay green, and the digest and the
pull request list the bug under "Known bugs". Nobody can park a bug.

The review run's intent lists the bugs that were found and fixed, and the
areas that the agent tried and didn't try. Release ready's final gate runs
each locked bug test by its own command, because the review's fixes can break
one and the plan's test commands can leave its file out. A failure takes the
final gate's fix calls.

### Build review

The build size sets how deeply the build's review run reads the diff, as
the following table shows. A small build's run uses the defaults of a
stand-alone run. In one measured large build, a run at those defaults read
192 files and 24,590 changed lines in 56 seconds and raised no finding, so
larger builds read deeper:

| Setting | Small | Medium | Large |
|---|---|---|---|
| Profile | `offload` | `balanced` | `balanced` |
| Depth | `standard` | `thorough` | `thorough` |
| Model tier | `auto` | `auto` | `large` |
| Round cap | 2, the depth's own | 5 | 5 |
| Flow reviewers | None | None | One for each milestone |

For what each setting does, see [Depth](../review-pipeline.md#depth),
[Profiles](../review-pipeline.md#profiles), and
[Model tiers](../review-pipeline.md#model-tiers). A `thorough` run has the
`lean` shape, with the `checklist` finder template. The run's verification
floor is always `P3`, so a `nit` that shares no cluster with a finding above
it is listed without a disprover call. A build on one vendor keeps every call of the run on
that vendor at any size, and the profile then has no effect.

A flow reviewer reads by feature flow instead of by file group. It gets
every file of its milestone's tasks: the owned files, the tests, and the
contracts. Its brief holds the milestone's goal, its tasks, their acceptance
criteria, and the contracts, and asks it to find behavior that breaks when
two features meet. It reviews the changed lines of those files in the run's
first round, beside the file group reviewers, and its findings go through
verification like any other. The run's task list names it `Review flow M1`,
for milestone `M1`. A milestone whose files the build didn't change gets
no flow reviewer. Lockfiles and generated, vendored, and minified files stay
out of a flow; the file group reviewers read them. When a flow's diff is too
large for one prompt, the flow reviewer reads it with `git diff` instead.
The build sets the flows in the run request's `flowReviews` field, which a
stand-alone run can set too. A run with milestone flows also derives flows
from shared state, because the bugs between features often cross milestones.
A run without them derives flows as any run does. For more information, see
[Flow reviewers](../review-pipeline.md#flow-reviewers) and
[Derived flows](../review-pipeline.md#derived-flows).

To change these settings for one build, add a `review` field to the build
plan before the freeze. Each setting it names replaces the size's, and each
one it leaves out keeps the size's value:

```json
{
  "review": {
    "depth": "standard",
    "modelTier": "auto",
    "flowReviews": false
  }
}

```

The field takes `profile`, `depth`, `modelTier`, `roundCap` (1 to 25), and
`flowReviews`. A `flowReviews` value of `false` turns off derived flows too.
A plan that lowers the depth to `standard` without a
`roundCap` gets the depth's own cap of 2.

### Review findings

Inside a build, the review pipeline's stages run unchanged. The fixer runs
with the Developer seat's placement and the task context, as a fresh agent.
In the single-session flow, the fixer resumes the Developer's session
instead.
A finding that needs a plan change, such as a contract flaw, goes to the
Project manager instead. The Project manager either sends it to the build
team, or works it through in a planning meeting first.

A review run that ends clean with follow-ups counts as clean: it passed the
same test as a clean run, with findings that no vendor would check. The pull
request lists those findings for the owner to check before the merge.

A confirmed `nit` never goes to the fixer and doesn't keep a run from ending
clean, as in the review pipeline. So a build can reach release ready with
confirmed nits in the code. The pull request lists them under **Review nits**,
and the release ready digest names them, so the owner can fix or leave each
one.

## Verification methods

The Analyst gives each acceptance criterion one verification method, and the
owner approves the methods with the spec:

- **Test:** an automated test.
- **UI check:** the Test engineer runs the app in the box with a headless
  browser and asserts on the page state. Tests first covers only the test
  criteria, because the app doesn't exist before the code. The UI check
  criteria get their tests at harden, once the code exists and before the
  review; see [UI check](#ui-check). It attaches screenshots for the
  owner. A model judges a screenshot against the UI designer's spec only when
  the build plan opts in.
- **Owner check:** a manual item on the pull request's checklist.
- **Command:** a command that the owner runs, such as an install, a start,
  or a build. The criterion carries a `proof`: the command line, an
  optional folder, and what it must do. The proof expects an exit status
  (default 0), with an optional regular expression that the output must
  match, or a ready probe for a command that keeps running, such as a
  server. The engine runs each proof in the fresh-clone check, at harden and
  again at release ready, and the criteria trace records the release ready
  result. Tests first and the
  coverage check skip these criteria. The plan-approval check refuses a
  command criterion without a proof, a proof on another method, an output
  pattern that isn't a valid regular expression, and a proof with both a
  ready probe and an exit status or output pattern, with the plan's other
  problems in one message. The Analyst gives this
  method to each criterion whose text names a command the owner runs, the
  Critic checks each use, and the owner sees every proof with the spec.

  ```json
  {
    "id": "AC1",
    "text": "With no environment variables set, `pnpm start` serves the app on port 3000.",
    "verification": "command",
    "proof": { "command": "pnpm start", "expect": { "ready": { "port": 3000 } } }
  }
  ```

## Release ready

A milestone or build is release ready when all of the following hold:

- The build branch works from a fresh clone after the review's fixes, and
  every command criterion's proof passes there. See [Fresh-clone check](#fresh-clone-check).
- Every test and UI check criterion has at least one passing locked test,
  which the engine verifies by tracing criteria IDs to tests. Each test
  criterion's tests passed the red check in tests first, and each UI check
  criterion's tests passed the UI check. A criterion that the Project
  manager parked for an engine defect counts in place of a traced one when
  a test that mentions its ID passes, but the push waits until the owner
  accepts it. For details, see [Park](escalations.md#park).
- The brief tests pass on the final branch, after the review's fixes. A
  failure goes to Developer fix calls, as at the brief tests step, and past
  two of them to a `release_ready` escalation. A test that the Developer
  disputes there goes to the owner as a `release_ready` escalation, and a
  retry keeps the test; the suite can't change at this step.
- The full test suite, type checks, and lint pass, apart from flaky tests.
  CI runs the same commands with no base to compare against, so the final
  gate doesn't excuse a known failing test or a known check failure from
  the preflight baseline, as the task gates do. A Developer fix call gets
  the files that such an inherited failure names, and a failure that
  remains escalates. Only the owner can accept an inherited failure: the
  final gate then excuses the baseline's failures, and the pull request
  lists them as known failing tests.
- The review pipeline reports the diff clean.
- CI passes after push. A Copilot pull request review runs only when the
  build opts in, and it never blocks.
- The docs, the changelog entry, the version bump, and the pull request
  description are written, with owner checks listed.

### Fresh-clone check

The build worktree holds ignored files, such as installed dependencies and
build output, that can hide a missing step: a `start` script that needs a
build first, or an install that the pinned package manager refuses. So the
check clones the build branch with `git clone --no-hardlinks` into a new
temporary folder. It runs twice: as the first part of harden, so the review
reads its fixes, and as the first part of release ready, because the
review's fixes can break it. Each run does the following, in order:

1. The plan's setup commands, in the environment of the plan's test
   commands, as preflight runs them. A failing setup command ends the check.
2. The plan's start commands (`commands.start`), right after setup and
   before any build, as the owner runs them in a fresh clone. The engine
   starts each one, waits for its ready probe, then stops the command's
   process group and checks that the probe's port is free again. A probe
   is a URL that must answer with a status below 500, or a local port that
   must accept a connection, within `timeoutSeconds` (default 60).
3. The proof of each command criterion, in the same state.
4. The plan's build commands (`commands.build`).
5. The plan's test, type check, and lint commands. The final gate decides a
   failure that the build worktree has too, so the check counts a failure
   only when the same command passes in the worktree and fails again in the
   clone.

The engine deletes the clone afterwards and saves the run in
`harden/fresh-clone.json` or `release/fresh-clone.json`, by the step that
ran it. A pass at harden never counts as release ready's run. A plan without
start commands skips the start part, and the release ready digest says so.

```json
"commands": {
  "setup": [{ "command": "pnpm install --frozen-lockfile" }],
  "test": [{ "command": "pnpm test" }],
  "build": [{ "command": "pnpm build" }],
  "start": [{ "command": "pnpm start", "ready": { "port": 3000, "timeoutSeconds": 90 } }]
}
```

A failure goes to a Developer fix call with the check's report, at most two
times in each step (`fresh-clone-fixes.json`, beside the step's record), and
the check runs again after each one. A failure past that raises an
escalation of the step's kind, `harden` or `release_ready`; a retry
gives two more fix calls, and `--own FILES` gives the fix calls files
outside their paths, such as a new configuration file. Some failures come
from the environment, not the branch: a probe's port in use before the
start, or a clone that fails. Those escalate at once, with no fix call.

A start command that leaves a process running outside its process group,
such as a daemon, keeps the port open after the stop. The check fails it,
and can't stop that process.

### UI check

The harden step runs the UI check, after its fresh-clone check, for each
UI check criterion that no locked test names. The Test engineer lists a
passing test for each one, such as a headless browser test that a Developer
wrote and that names the criterion's ID, or writes one in the plan's test
paths. The engine gives it the build's changed files that mention each
criterion, and then checks each round:

- Each listed test names a UI check criterion in scope, and its file exists
  and mentions that ID.
- Each test's command passes and runs at least one test. The code exists, so
  there is no red check.
- Each criterion in scope has a passing test, and the plan's type check and
  lint commands pass with the tests in place.

A round that passes commits the Test engineer's files and adds its tests to
the test lock. The review then reads them, the criteria trace at release
ready runs them, and no later Developer call changes them. The review run's
fixer can, as it can any locked test; see
[Test disputes](test-disputes.md). After two rounds that fail, the step
raises a `harden` escalation that names each criterion without a passing
test. A retry gives the Test engineer two more rounds, and `--own FILES`
gives it files outside the test paths, such as a browser test folder.

Release ready runs the UI check before the criteria trace, with rounds of
its own and a `release_ready` escalation, only for a criterion that still
has no locked test: in a build that an older engine took past harden, after
the review's fixer deleted a criterion's only test, or when the owner asks
for the trace again after an engine fix. Neither step runs it for a parked
criterion.

A single-session build has no locked tests and no Scribe, so it skips the
criteria trace and the written record. Its pull request lists the criteria
as the plan states them.

The pipeline never merges. After the owner merges, the Project manager tags
and releases with the `release-versioning` skill, but only when the owner
tells it to.

## Escalations

An escalation is a decision that execution can't make inside the build plan's
bounds. It works as follows:

- The engine pauses the affected task and its dependents. Independent tasks
  continue.
- The escalation goes to the Project manager, which resolves anything inside
  the plan: retries, task order, seating on-call roles, and clarifications
  that the plan already implies. It can also give the escalation's task
  more files to change, such as a file that the plan left out of every
  task, as long as the file isn't a test path and no unfinished task owns
  it. The engine adds the files to the task's owned files in the build
  plan.
- After a planning meeting, the Project manager can approve a change to
  contracts or architecture. The Scribe records that change as a decision,
  with the meeting linked.
- A change to acceptance criteria, scope, or milestones goes to the owner. The
  owner decides alone or with the planning team, and the Project manager then
  directs the build team.
- An escalation that an engine defect raised pauses the build. The Project
  manager resolves it with the `engine defect` cause and writes an engine
  defect note in the build directory, and a separate session fixes the
  engine. The build continues once the owner resumes it. For details, see
  [Escalations](escalations.md#engine-defects). An engine defect that only
  keeps a proof step from proving finished work parks the criteria
  instead, and the build goes on.

The following conditions escalate:

- A task that reaches its attempt cap.
- Oscillation, which is a test that a later task breaks after an earlier task
  made it pass.
- A milestone review that reaches its round cap.
- A Developer that needs to change a contract.
- A missing secret or external service. An agent never works around the gap,
  for example with a mock that ships.

For the escalation kinds, levels, and the resolve request, see
[Escalations](escalations.md).

## Boxes and lifecycle

A build runs in one box, next to the Project manager's session. Each box runs
at most one active build, and stand-alone review runs can run beside it. For
parallel builds on one project, use another box.

When the box stops, the build pauses. It resumes when the box starts. A
build in planning pauses too: its seat calls and meeting turns wait for the
box start, and a call under way finishes. The
Project manager is the box's main session, and the engine delivers
escalations and digests into it as messages. Each delivery is a one-line
pointer to the file, typed into the session.

The Project manager's session can run for days and compact many times, so it
doesn't hold the build in its context. The engine keeps the build's state in
a `STATUS.md` file in the `.aio/builds/SLUG/` directory, and the `aio-build`
skill has the Project manager reread that file and the build plan after a
compaction or a restart. At each milestone end, the engine also writes a
Project manager hand-off: the plan state, the open escalations, the owner's
decisions, the defaulted answers, and the usage to date. The server clears
the session before it delivers the hand-off, so each milestone starts a
fresh Project manager session from that file, and the session's context
doesn't grow with the build. For details, see
[The Project manager hand-off](pm-delivery.md#the-project-manager-hand-off).
Every escalation and digest is also a file. When the
session doesn't wake on a message, the escalation waits in the Builds area,
and the app notifies the owner.

When the owner cancels a build, the engine stops every agent and keeps every
branch and worktree. The Scribe writes a closing record of what got done,
what was learned, and why the build stopped. The build stays resumable until
the owner deletes it. Deleting it removes the internal branches and worktrees
and keeps the record.

## Secrets

During planning, the Analyst lists every secret and external service the
build needs, and the owner ticks those secrets for the project before
approval. Secrets belong to a project, not to one box. During execution, agents get secrets only through the `aio-secret`
command.

## Record

The repository is the canonical record. The Scribe promotes durable records
into committed files in each pull request:

- ADRs in the `docs/adr/` directory.
- The `GLOSSARY.md` file.
- The architecture doc.
- A codebase walkthrough, updated in each pull request.

The build plan stays as working state in the `.aio/builds/SLUG/` directory,
which Git ignores. A memory sink interface copies each record to the owner's
memory archive. The Librarian reads the archive through its tools. The sink lets the archive live inside
AI Orchestrator or stay a local add-on without a design change.

### Call patches

Every build records what each of its seat calls changed, so a replay harness
can later run the build through the engine with no model call. After each
seat call that can write, the engine saves two files in the build's
`calls/patches/` directory, next to the call's `calls/KEY.json` record:

- `KEY.patch.gz`: the change from the worktree at the call's start to the
  worktree at its end, as `git diff --binary`, compressed with gzip. It
  covers commits, uncommitted changes, and untracked files that Git doesn't
  ignore, and leaves out the `.aio/` folder.
- `KEY.json`: the patch's record. `start` and `end` name commits whose trees
  are the worktree before and after the call, and `startHead` and `endHead`
  name the branch head at each point. The record also gives the number of
  changed files and the patch's size before and after compression.

The patch applies to the `start` tree and gives the `end` tree. The engine
builds each snapshot in a temporary index, so recording changes nothing in
the worktree, its index, or the build branch, and the engine handles the call
as it would without the recorder.

A patch whose compressed size is over 8 MiB isn't stored. Its record then
has no `patch` file and a `note` that says why, as does the record of a call
that changed no file. A call that the call cache answers after a restart
makes no call and leaves no new patch. A read-only seat call, a failed call,
and the calls of the build's review run leave no patch; the review run keeps
its own records under `.aio/runs/`.

## Usage watcher

Builds have no quota budgets. Instead, an account-wide watcher in AI
Orchestrator covers builds and stand-alone review runs:

- **Ceiling alert:** the watcher alerts when a 5-hour window passes 90%, but
  only when the current burn rate reaches 100% before the window resets.
- **Burn alarm:** the watcher alerts on an abnormal jump, such as more than
  30% of a window in 15 minutes.
- **7-day window:** the same two rules, with thresholds that the owner sets.

For the thresholds and how to change them, see
[Usage watcher](../review-pipeline.md#usage-watcher).

Stand-alone review runs keep their usage ceilings, which pause and redirect
calls. Calls of a build that the server knows as live are exempt from the ceilings. The watcher reads the usage
of one machine and doesn't combine machines.

Alerts appear in the apps and on the desktop, never in a box's session, and
each rule alerts at most once for each account and window until the window
resets or usage passes the rule's next level. The owner tells the Project
manager to pause or continue. Nothing pauses on its own, except when a
vendor actually hits its limit, in which case the engine waits for the reset,
or moves a review role off a quota with no reset time; see
[Limits and usage](#limits-and-usage).
The Project manager's milestone digests report the usage each milestone
spent.

The engine attributes usage to each seat and each milestone loop step, so the
owner can see which seats earn their cost. The Analyst's size estimate
includes an expected usage range, and the watcher alerts when a build's
corrected usage passes three times the high end of that range, a factor that
the owner can change.

A build's corrected usage is the tokens in of its agent calls: planning,
every step, and its review runs. The Claude and Codex adapters record only a
resumed session's own turns, not the session's running total, so each
session counts once. Like the estimate, it leaves out tokens out and the
Project manager's session. In T2, the alert counted tokens in and out with
resumed sessions' totals, against an estimate that was 17 times too low.

The usage estimate learns from finished builds. When a build finishes, the
engine adds its corrected usage, size, and task count to a table in
`.aio/builds/usage-history.json`, one entry per build. The Analyst's prompt
carries the table: for each size, the number of finished builds, the median
task count, the lowest, median, and highest tokens in, and the median tokens
in per task. The Analyst's rules tell it to scale from that row and to widen
the range when the row has few builds.

A size with no finished build in the project shows a built-in measured
build instead: a small bug fix with one task used about 2 million tokens in,
a medium feature with 10 tasks used about 54 million, and a large build
with 9 tasks used about 31.5 million, without the usage that engine defects
caused. Three runs of that large build used 23.3 to 33.4 million, and the
anchor is their median. Before these anchors, an Analyst estimated 1.5 to
3.5 million for the medium build. The table reports medians, not a
fitted model; replace them with a fit once enough builds are measured.

## App

The Boxes app gets a Builds area beside the box list. A box that runs a build
shows a badge that links to the build. The Builds area shows the messages as a conversation, with filters by task, milestone, and
seat. It also shows the direct messages, a milestone board, the usage by
seat, and a box for the owner's posts. Usage watcher alerts appear across the
whole app.

## Delivery phases

The pipeline ships in phases, so that evidence from real builds decides
what the default flow includes. For the reasons, see the
`docs/adr/0006-ship-in-phases-and-add-seats-by-evidence.md` file.

### Phase 1

Phase 1 is the smallest flow that carries the mechanisms with the most effect
on quality:

- Planning with the Project manager, the Analyst, the Architect, and one
  Critic meeting.
- The build plan, with acceptance criteria and verification methods.
- Tasks that run one at a time, in dependency order.
- Tests first on a different vendor from the Developer, with the red check,
  the coverage check, the test lock, and test disputes.
- Preflight, the Contracts step, the task gate, and the Debugger.
- One review pipeline run for each pull request, in single PR mode.
- Messages as files, with direct addressing, owner posts, and session resume.
- Escalations.
- The Scribe as one step before each pull request.
- Usage by seat and by step.
- A Builds area with the message view, the milestone board, and the box for
  owner posts.

### Measurement

After phase 1 worked, the measurement ran tasks two ways: through the build
pipeline, and through a baseline of one top-tier Claude Code session followed
by one review run. It compared the following:

- The usage, in total and by seat.
- The confirmed findings in the final review.
- The acceptance criteria that the result meets.
- The owner interventions.

The pipeline didn't beat the baseline. On T1, a small bug fix, it used about
0.9 times the baseline's tokens in and took twice the working time. On T2, a
medium feature, it used about 4.3 times the baseline's tokens in, about 3
times without the usage that engine defects caused, and needed five owner
interventions against one. Both arms ended with equal final review results.
Half of T2's tokens went to the Project manager, and each of its 10 tasks
paid for a cold Developer start.

### Phase 2

Phase 2 makes the pipeline reliable, then cheaper, then sends each task to
the cheaper flow when the pipeline doesn't pay off, and asks less of the
owner. It ships the following:

- **Reliability:** engine tests that drive whole builds through each
  escalation path that T2 hit, and a medium build that must finish without
  an engine-defect escalation. A failed or stopped Codex call records its
  usage, and a paused build starts no message turn. An engine defect pauses
  the build and goes to a separate session through an engine defect note;
  see [Escalations](#escalations).
- **Cost:** the Project manager hand-off at each milestone end, and reading
  rules that keep the Project manager on digests and escalation files; see
  [Boxes and lifecycle](#boxes-and-lifecycle). The task limit by build size,
  the context pack for each Developer call, a Critic round cap from the
  build size, and an Architect rule to meet the acceptance criteria without
  extra hardening; see [Build size](#build-size) and
  [Context pack](#context-pack).
- **When to use the pipeline:** the Analyst's flow recommendation, the size
  threshold, and the single-session flow, which the owner chooses at the
  freeze; see [Flow](#flow).
- **Owner load:** default planning answers; the quota fallback in a build's
  review run, see [Limits and usage](#limits-and-usage); the usage estimate
  that learns from finished builds, with an alert on corrected usage, see
  [Usage watcher](#usage-watcher); and the `aio-box-review` command, with
  which a box starts a review run of its own branch.

### Remeasurement

The phase 2 cuts overlap, and no measurement covers them. A
remeasurement decides the default flow for each build size: it reruns T2,
runs a second medium task and one large task, and runs the baseline beside
each. The pipeline passes a task when it meets all of the following:

- At most 1.5 times the baseline's tokens in, review included.
- No more confirmed findings than the baseline at each severity in the
  final review run.
- At least as many acceptance criteria met.
- No engine-defect escalation and no engine reinstall.
- At most one more owner intervention than the baseline.

If the pipeline passes the large task but not the medium ones, the size
threshold stays, and the pipeline stays the default for large tasks only.
If it fails the large task too, the single-session flow becomes the default
for every size, and the parts of the pipeline that helped, such as the
criteria trace and the test lock, move into it. Until the remeasurement
reports, the size threshold in [Flow](#flow) sets the recommendation.

### Later additions

Each of the following joins the default flow only when a measurement shows
a gap that it closes:

- Parallel Developers, with a worktree for each task.
- The Simplify step, and the Integrate step that parallel Developers need.
- Use and fix in Harden for single-session builds, and for products without
  a start command, such as a CLI or a library.
- A review pipeline run for each milestone in single PR mode.
- The bench roles, and the on-call roles other than the Debugger.
- The Librarian as a seat during execution.
- Channels and side chats.
- The release train.
- The memory sink.

## Fit with AI Orchestrator

The following sections describe how the build pipeline sits on the parts of
AI Orchestrator that predate it.

### Engine

The build state machine runs in the `aio-engine` process, beside the review
state machine. Both use one shared core for agent calls: leases, tiers, the
limit fallback, the call cache, and events. For the reasons, see the
`docs/adr/0007-builds-run-in-the-review-engine.md` file.

The Project manager reaches the engine with the `aio-build` command, which
the image ships like the `aio-secret` command. The command talks to the
engine over a local socket that accepts only build requests: call a planning
seat, run a meeting, freeze the build plan, start, pause, read the status,
and post. The planning team runs as engine calls under leases, so planning
usage counts by seat.

The server copies the `aio-build` skill from the installed package into each
Claude account at start. The skill refuses to run in a Codex or Copilot box. For
the owner's walkthrough, see [Run your first build](first-build.md).

### Code and files

A build keeps its state in the `PROJECT_ROOT/.aio/builds/SLUG/` directory,
beside the `.aio/runs/` directory. Replace `PROJECT_ROOT` with the project's
primary checkout. Role overrides in the `.aio/team/` directory are local,
because Git ignores the `.aio/` directory.

A build works in one build worktree under the `.worktrees/` directory.
Tasks, the task gate, and the review run all use that worktree,
and the Project manager's own checkout stays untouched. A worktree for each
task arrives with parallel Developers.

The build plan holds its own setup, test, type check, and lint commands.
The draft plan takes each list from the policy file when the policy sets
it, and from the Architect's design otherwise. The plan's build and start
commands, which only the fresh-clone check runs, always come from the
Architect's design; a plan without them leaves the fields out.

### Review pipeline

A build starts its review run without a box ID, so the Project manager's
session gets no hold-edits message. A review decision inside that run becomes
a build escalation. A Copilot review is an option of every review run, in a
build or stand-alone, and no run requires one.

Review lenses need a focus-area option in the review pipeline. That option
arrives with the roles that use it.

### Team chat

The team chat MCP server is one HTTP endpoint in the engine process. Each
agent gets its own token, so the engine knows the sender. The engine attaches
the server to one agent call only, and attaches it again on every resume:

- **Claude Code:** the `--mcp-config` and `--strict-mcp-config` flags, with
  the bus tools in the `--allowedTools` flag.
- **Codex:** `-c` overrides on the `codex exec` and `codex exec resume`
  commands: `mcp_servers.NAME.url=URL`, `mcp_servers.NAME.bearer_token_env_var`
  for the agent's token, and `mcp_servers.NAME.default_tools_approval_mode`
  set to `approve`. Without the approval setting, `codex exec` refuses every
  bus tool call.

The engine types into an interactive Claude Code session only when the
session shows its input prompt and no dialog, because a dialog takes the
`Enter` key as its answer. For the evidence behind these rules, see
[Vendor CLI facts for the build pipeline](vendor-cli-facts.md).
For the message files, the routing, and the engine API of the bus, see
[Team chat bus](team-chat.md).

### Permissions

A role definition declares one of two permissions: read-only, or a list of
writable path globs. The engine enforces the permission itself. After each
agent turn, it compares the worktree with the role's paths and rejects a turn
that changed anything else. Claude seats also get the matching tool flags.
Codex runs with full access inside the container, so for a Codex seat the
engine detects a violation after the turn and can't prevent it.

### Session resume

The size rule uses a cache window for each vendor, set in configuration. The
defaults are 60 minutes for Claude and 30 minutes for Codex. A spike measured
Codex cache hits on resumes after 45 minutes, so the Codex default is
conservative. A placement
change starts a fresh agent, because a different model or effort invalidates
the cache.

### Limits and usage

When a vendor hits its limit during a build, the engine waits for the reset.
It doesn't redirect the call to another vendor, so the rules that require a
different vendor keep holding.

The build's review run makes one exception. When a role's vendor reports a
quota with no reset time, such as a monthly quota, the run moves the role to
the next vendor that can take it, as any review run does, and emits
`role.reassigned` with the vendor that lost the role and the reason `limit`.
The cross-vendor rules still hold for the move. With no such vendor, the run
stops at a `ceiling` decision, which becomes a review escalation. The fixer
never moves.

The Project manager's session makes no engine calls. The engine reads that
seat's usage from the session's transcript at each digest, as tokens only.

## Open questions

- Which project traits the engine can detect reliably for bench seating.
- Scaffolding for greenfield projects, which follows support for repositories
  that already exist.
