# Test disputes

A Developer that believes a locked test is wrong sends a test dispute. The
dispute goes to the Test engineer, not to the Project manager, and it
doesn't count as a gate attempt. This page describes how the engine settles
a dispute. For the test lock itself, see the tests first section of the
[build pipeline design](design.md).

## Send a dispute

The Developer leaves the locked test as it is and puts the dispute in the
`dispute` field of its report:

```json
{
  "summary": "Added the cart total.",
  "criteria": [{ "id": "AC1", "met": true }],
  "dispute": {
    "test": "test/cart.test.mjs",
    "reason": "AC1 asks for the sum of the prices, but the test wants double."
  },
  "blocked": null
}
```

The report requires both the `dispute` and `blocked` fields. Each takes
`null` when the Developer has nothing to report in it.

For an answer with a dispute, the engine skips the task gate and keeps the
task's attempt count. Once the dispute is settled, the same attempt runs
again with a call of its own, and its context says how the dispute ended.

The report field is the only way to send a dispute. The team chat refuses
a `test_dispute` message from an agent and tells it to use the report.

A dispute about a file that the lock doesn't hold, or in a build without a
test lock, ends rejected without a call to the Test engineer.

## How a dispute ends

| Outcome | When | What happens |
| :--- | :--- | :--- |
| Amended | The Test engineer fixes the test and answers `amend`. | The engine runs the red check on the fixed test, then commits it, locks it again, and records the amendment. |
| Rejected | The Test engineer answers `reject`, or its fix fails the red check. | The test stands as it is locked, and the Developer gets the reason. |
| Ruled on | A second dispute about one test, or a third dispute in one task. | The engine raises a `test_dispute` escalation for the Project manager, and the task waits. |
| Escalated | The Test engineer's fix changes what a criterion means. | The engine saves the fix as a patch, keeps the locked test, and raises a `test_dispute` escalation for the owner. |

### The Test engineer's turn

The Test engineer gets the disputed file as its only owned file, the
Developer's reason, and the criteria of the file's tests. It answers with
this object:

- **`verdict`:** `amend` or `reject`.
- **`reason`:** why, which the Developer reads.
- **`changesCriterion`:** `true` when the fix changes what a criterion
  means.
- **`tests`:** with `amend`, every test in the file, when the names or
  commands changed; otherwise `null`. The field is required, as every field
  of a Codex answer's strict schema is. When the dispute prompt said to
  leave it out, Codex wrote whitespace after the last field until the
  model's output limit stopped the call.

A dispute call can run for 15 minutes by default, less than the Test
engineer's other turns. To change that, set `dispute` under
`calls.timeoutMinutes` in the [policy file](../policy.md#call-limits).

Before the turn, the engine puts back any change that the Developer made to
a locked test and commits the task's work. After the turn, it puts back any
file that the Test engineer changed other than the disputed test. The
engine counts those changes from the branch head when the Test engineer's
turn began, so a commit that another seat's message turn makes while the
dispute waits for the seat stays on the branch.

### The red check of an amendment

The engine runs the red check on the fixed test against the code as it was
before the task: it puts the task's other changes back to the task's base
for the run, then restores them. Each test must fail on an assertion, as in
tests first. A fix that fails the red check isn't locked, and the dispute
ends rejected.

### The amendment record

An amended test changes the `test-lock.json` file in the build directory:
the file's hash, its tests, the lock's commit, and a new entry in
`amendments`:

- **`dispute`:** the dispute file, such as `tasks/T1/dispute-1.json`.
- **`taskId`:** the task whose Developer disputed the test.
- **`test`:** the test file.
- **`reason`:** the Test engineer's reason.
- **`commit`:** the commit that holds the fixed test.
- **`at`:** when the engine locked it.

The task gate's permission check doesn't count a test that a dispute of the
same task amended as the Developer's change.

## Review amendments

The build review run's fixer can change a locked test: when a confirmed
finding conflicts with a derived acceptance criterion and the owner's
criteria support the fix, the fixer fixes the code and updates the test in
the same commit. After the run ends clean, the engine locks each locked
test that differs from the lock and records an amendment for it:

- **`dispute`:** `review/run-RUN_ID`, where `RUN_ID` is the review run's ID.
- **`taskId`:** the task whose `tests` list the file, or `review` when no
  task lists it.
- **`reason`:** that the review run's fixer changed the test.
- **`commit`:** the build branch head after the review run.

A locked test that the fixer deleted leaves the lock, with an amendment
that records it.

## Resolve a dispute escalation

- **Ruled on:** resolve with `clarify` and the ruling, or with `retry` to keep
  the test as it is locked. The engine gives a `clarify` ruling to the Test
  engineer, the only seat that can change a locked test. The Test engineer
  applies it to the disputed file and answers `amend` or `reject`, and the
  amendment goes through the red check and the lock like any other. The
  Developer's next try reads the ruling too. A ruling can change only the
  disputed file.
- **Escalated:** the owner resolves with `changes` that include `criteria`
  to accept the fix. The engine then applies the saved patch, runs the red
  check, and locks the fix. A resolution without `criteria` keeps the locked
  test.

For example, to accept a fix that changes a criterion, run this command,
where `BUILD` is the build's slug and `ESCALATION` is the escalation's ID:

```bash
aio-build resolve BUILD ESCALATION retry --owner --changes criteria --note "AC1 means the plain sum."

```

## Contract disputes

A Developer that believes a contract file is wrong, such as a signature
that its task's criteria can't fit, sends a contract dispute. The Contracts
step wrote the contracts, so the dispute goes to that step's Developer seat
as a fresh agent, not to the Architect, whose seat is read-only. Like a
test dispute, it doesn't count as a gate attempt, and the attempt runs again
once the dispute is settled. The Developer leaves the contract as it is and
puts the dispute in the `contractDispute` field of its report:

```json
{
  "summary": "Implemented the discount.",
  "criteria": [{ "id": "AC2", "met": false }],
  "contractDispute": {
    "file": "src/discount.ts",
    "reason": "AC2 needs the rate as a parameter, and the contract has no place for it."
  }
}
```

The dispute ends in one of these ways:

| Outcome | When | What happens |
| :--- | :--- | :--- |
| Amended | The Contracts step's seat changes the contract and answers `amend`, and the plan's checks pass. | The engine commits the change, and the Developer implements the amended contract. |
| Rejected | The seat answers `reject`, its change fails the checks, the file isn't a contract file, or the build ran no Contracts step. | The contract stands, and the Developer gets the reason. |
| Ruled on | A second contract dispute about one file, or a third in one task. | The engine raises a `contract_dispute` escalation for the Project manager, and the task waits. |

The seat may change the contract files, the files that resolutions of the
Contracts step's escalations gave it, and the owned files of the tasks that
haven't started, for their stubs, but no test path. The engine puts back
any other change. Before the engine commits an amendment, the plan's type
check and lint commands must pass with it, or fail only as they did at
preflight, or only on lines that name the disputing task's own files other
than the contract files: that task's Developer adapts its code next. The
dispute's file records the amendment's commit and paths, in `amended`. The
task gate leaves those paths be, even when the disputing task doesn't own
them, and setting a waiting task aside keeps them.

To rule on a `contract_dispute` escalation, resolve with `clarify` and the
ruling: the Contracts step's seat applies it to the contract, and the
Developer's next try reads the outcome. Resolve with `retry` to keep the
contract as it is. A contract change that the architecture doesn't already
imply needs a planning meeting first.

## Files

Each dispute saves `tasks/TASK/dispute-N.json` in the build directory as it
goes: the claim, the Test engineer's or the Contracts step seat's answer,
the red check, and the outcome. A contract dispute's file has
`"kind": "contract"`, and its `test` field names the contract file. Test
and contract disputes of a task share one numbering. A restarted build
continues from the last finished part. An escalated fix waits in
`tasks/TASK/dispute-N.patch`.
