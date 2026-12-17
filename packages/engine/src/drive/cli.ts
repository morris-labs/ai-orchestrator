// The `aio-drive` command: drives the boxes and review runs of a project
// that the owner granted this box, through the secrets broker. The server
// takes this box's project from the container's broker socket or token and
// the box from `AIO_BOX_ID`, and refuses every project the box's grant
// doesn't name. See `docs/box-drive.md`.
import {
  BUILD_SOCKET_ENV,
  DRIVE_MAX_SCREEN_LINES,
  EffortSchema,
  PlatformSchema,
  ProfileSchema,
  RunDepthSchema,
  VendorSchema,
  type BrokerDriveCreateInput,
  type BrokerDriveReviewStartRequest,
  type BrokerReviewRunResponse,
  type DriveBox,
  type DriveJob,
  type RunState,
} from "@aio/contracts";
import {
  budgetArg,
  finderTemplateArg,
  formatResult,
  intentArg,
  intentOf,
  type IntentFlags,
} from "../box-review/cli.js";
import { BrokerClient, BrokerError, type BrokerClientErrorCode } from "../secrets/broker-client.js";

export const DRIVE_USAGE = `Usage:
  aio-drive projects [--json]
  aio-drive boxes PROJECT_ID [--json]
  aio-drive new PROJECT_ID [--name NAME] [--platform PLATFORM] [--model MODEL]
                [--effort EFFORT] [--layout LAYOUT] [--no-skip-permissions]
                [--no-start] [--no-wait] [--json]
  aio-drive message BOX_ID TEXT...
  aio-drive screen BOX_ID [--lines N] [--json]
  aio-drive stop BOX_ID [--json]
  aio-drive review start PROJECT_ID (--repo PATH | --box BOX_ID) [--base REF]
                [--tip BRANCH] [--exact-base] [--read-only] [--profile PROFILE]
                [--depth DEPTH] [--vendor VENDOR] [--codex-astra]
                [--budget-tokens N]
                [--budget-calls N] [--budget-minutes N] [--stop-after STAGE]
                [--intent TEXT | --intent-file FILE | --intent-pr]
                [--finder-template TEMPLATE] [--wait] [--json]
  aio-drive review status RUN_ID [--wait] [--json]
  aio-drive help

Drives the boxes and review runs of another project through the AI
Orchestrator secrets broker. The owner must first grant this box that
project: in the Boxes app under Drive other projects in the box's Edit Box
dialog, or with aio box drive BOX_ID PROJECT_ID on the host.

Requests:
  projects  List the projects this box may drive.
  boxes     List a granted project's boxes and their status.
  new       Create a box in a granted project, in the project's folder, with
            a new conversation and the default accounts, and wait until it's
            created.
  message   Type one message into a box's session, as aio box message does.
            Everything after BOX_ID is the message, such as
            "! aio-build resume SLUG". The server types nothing while the
            session shows a dialog or holds unsent text.
  screen    Print the text of a box's session pane, with scrollback.
  stop      Stop a box's session.
  review    Start a review run in a granted project, or print a run of one.

Options:
  --name NAME             The conversation name; a worktree or workspace
                          layout needs one.
  --platform PLATFORM     claude (the default), codex, or copilot.
  --model MODEL           The model to pass; absent leaves it to the settings.
  --effort EFFORT         The effort to pass.
  --layout LAYOUT         worktree, workspace, root, or auto (the default).
  --no-skip-permissions   Don't make bypass permissions available.
  --no-start              Save the box without starting it.
  --lines N               Scrollback lines above the pane, from 0 to ${DRIVE_MAX_SCREEN_LINES}.
                          Default: 100.
  --repo PATH             The repository to review, as an absolute path inside
                          the project's folder.
  --box BOX_ID            Review this box's working tree and branch.
  --base REF              The base ref. Default: origin/main.
  --tip BRANCH            The branch to review. Default: the box's branch, or
                          the checked-out branch.
  --exact-base            Diff from the base commit, not the merge base.
  --read-only             Review without fixing.
  --profile PROFILE       offload (the default), balanced, or fast.
  --depth DEPTH           standard (the default) or thorough.
  --vendor VENDOR         claude, codex, or copilot: run every agent call of
                          the review run on this one vendor, with the
                          cross-vendor rule off.
  --codex-astra           Run Codex calls on Astra at the large tier and Sol
                          at the medium tier, in place of Sol and Terra.
  --budget-tokens N       Stop the run at a budget decision once it spends N
                          weighted tokens, where a cache read counts at its
                          discounted weight.
  --budget-calls N        Stop the run at a budget decision after N agent
                          calls.
  --budget-minutes N      Stop the run at a budget decision N minutes after
                          it starts.
  --stop-after STAGE      find or verify: end the run after this stage of
                          round 1.
  --intent TEXT           What the change is meant to do, such as the
                          owner's brief. Reviewers and disprovers rank it
                          above the change's own comments and tests.
  --intent-file FILE      Read the statement of intent from FILE.
  --intent-pr             Use the open pull request's title and description
                          as the statement of intent.
  --finder-template TEMPLATE
                          current or checklist: the prompt that file group
                          and flow reviewers get. Default: current at the
                          standard depth, and checklist at thorough.
  --wait                  Wait until the run ends.
  --no-wait               Print the job and return without waiting.
  --json                  Print the server's answer as JSON.

Exit status: 0 on success, 1 for a failed job or run or any other failure,
2 for a usage error, 3 when the broker can't be reached, 4 when the server
refuses the request, such as for a project that no grant names, and 6 when a
run waits for a decision in the Review app.
`;

/** How often the command reads a job while it waits. */
export const JOB_POLL_MS = 2_000;

/** How often the command reads a run while it waits. */
export const RUN_POLL_MS = 15_000;

const ENDED: ReadonlySet<RunState["status"]> = new Set(["finished", "failed", "cancelled"]);

const REFUSED: ReadonlySet<BrokerClientErrorCode> = new Set([
  "validation",
  "not_found",
  "run_not_found",
]);

type DriveClient = Pick<
  BrokerClient,
  | "driveProjects"
  | "driveBoxes"
  | "driveCreate"
  | "driveJob"
  | "driveMessage"
  | "driveScreen"
  | "driveStop"
  | "driveReviewStart"
  | "driveReviewRun"
>;

export interface DriveCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  /** The broker to ask. Default: a `BrokerClient` for `env`. */
  client?: DriveClient;
  /** Waits between reads of a job or run. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

export type DriveCommand =
  | { kind: "help" }
  | { kind: "projects"; json: boolean }
  | { kind: "boxes"; projectId: string; json: boolean }
  | {
      kind: "new";
      request: Omit<BrokerDriveCreateInput, "boxId">;
      wait: boolean;
      json: boolean;
    }
  | { kind: "message"; target: string; text: string }
  | { kind: "screen"; target: string; lines?: number; json: boolean }
  | { kind: "stop"; target: string; json: boolean }
  | {
      kind: "review-start";
      request: Omit<BrokerDriveReviewStartRequest, "boxId">;
      wait: boolean;
      json: boolean;
    }
  | { kind: "review-status"; runId: string; wait: boolean; json: boolean };

/** Reads options for one request; throws an `Error` that explains a usage error. */
class Args {
  readonly positional: string[] = [];
  private i = 0;
  constructor(
    private readonly request: string,
    private readonly args: readonly string[],
  ) {}

  /** Walks the arguments, handing each option to `option`, which returns false for an unknown one. */
  each(option: (name: string, value: () => string) => boolean): this {
    for (this.i = 0; this.i < this.args.length; this.i += 1) {
      const arg = this.args[this.i]!;
      if (!arg.startsWith("--")) {
        this.positional.push(arg);
        continue;
      }
      const value = (): string => {
        const v = this.args[this.i + 1];
        if (v === undefined || v.startsWith("--")) throw new Error(`${arg} needs a value.`);
        this.i += 1;
        return v;
      };
      if (!option(arg, value)) throw new Error(`${this.request} doesn't take ${arg}.`);
    }
    return this;
  }

  /** The positional arguments, which must number exactly `names.length`. */
  exactly(...names: string[]): string[] {
    if (this.positional.length !== names.length) {
      throw new Error(
        names.length === 0
          ? `${this.request} takes no arguments, only options.`
          : `${this.request} needs ${names.join(" and ")}.`,
      );
    }
    return this.positional;
  }
}

function choice<T>(
  option: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  v: string,
  names: string,
): T {
  const parsed = schema.safeParse(v);
  if (!parsed.success) throw new Error(`${option} takes ${names}, not ${v}.`);
  return parsed.data;
}

/** Parses the arguments; throws an `Error` whose message explains a usage error. */
export function parseDriveArgs(argv: readonly string[]): DriveCommand {
  const [first, ...rest] = argv;
  if (first === undefined) {
    throw new Error("Name a request: projects, boxes, new, message, screen, stop, or review.");
  }
  if (first === "help" || first === "--help" || first === "-h") return { kind: "help" };
  let json = false;
  const jsonOnly = (name: string) => {
    if (name !== "--json") return false;
    json = true;
    return true;
  };
  switch (first) {
    case "projects": {
      new Args(first, rest).each(jsonOnly).exactly();
      return { kind: "projects", json };
    }
    case "boxes": {
      const [projectId] = new Args(first, rest).each(jsonOnly).exactly("a project ID");
      return { kind: "boxes", projectId: projectId!, json };
    }
    case "new": {
      const request: Omit<BrokerDriveCreateInput, "boxId"> = { projectId: "" };
      let wait = true;
      const args = new Args(first, rest).each((name, value) => {
        if (name === "--name") request.name = value();
        else if (name === "--platform")
          request.platform = choice(name, PlatformSchema, value(), "claude, codex, or copilot");
        else if (name === "--model") request.model = value();
        else if (name === "--effort")
          request.effort = choice(name, EffortSchema, value(), EffortSchema.options.join(", "));
        else if (name === "--layout") {
          const v = value();
          if (!["worktree", "workspace", "root", "auto"].includes(v)) {
            throw new Error(`--layout takes worktree, workspace, root, or auto, not ${v}.`);
          }
          request.layout = v as "worktree";
        } else if (name === "--no-skip-permissions") request.skipPermissions = false;
        else if (name === "--no-start") request.start = false;
        else if (name === "--no-wait") wait = false;
        else return jsonOnly(name);
        return true;
      });
      request.projectId = args.exactly("a project ID")[0]!;
      return { kind: "new", request, wait, json };
    }
    case "message": {
      // Everything after the box is the message, options included, so a
      // message such as "--help me" reaches the session as typed.
      const [target, ...words] = rest[0] === "--" ? rest.slice(1) : rest;
      const text = (words[0] === "--" ? words.slice(1) : words).join(" ");
      if (target === undefined || target.startsWith("--"))
        throw new Error("message needs a box ID.");
      if (text.trim() === "") throw new Error("message needs the text to type.");
      return { kind: "message", target, text };
    }
    case "screen": {
      let lines: number | undefined;
      const args = new Args(first, rest).each((name, value) => {
        if (name === "--lines") {
          const v = value();
          const n = Number(v);
          if (!/^\d+$/.test(v) || n > DRIVE_MAX_SCREEN_LINES) {
            throw new Error(`--lines takes a whole number from 0 to ${DRIVE_MAX_SCREEN_LINES}.`);
          }
          lines = n;
          return true;
        }
        return jsonOnly(name);
      });
      const [target] = args.exactly("a box ID");
      return { kind: "screen", target: target!, ...(lines !== undefined ? { lines } : {}), json };
    }
    case "stop": {
      const [target] = new Args(first, rest).each(jsonOnly).exactly("a box ID");
      return { kind: "stop", target: target!, json };
    }
    case "review": {
      const [sub, ...more] = rest;
      if (sub === "start") {
        const request: Omit<BrokerDriveReviewStartRequest, "boxId"> = { projectId: "" };
        let wait = false;
        const intent: IntentFlags = {};
        const args = new Args("review start", more).each((name, value) => {
          if (name === "--repo") request.repo = value();
          else if (name === "--box") request.targetBox = value();
          else if (name === "--base") request.base = value();
          else if (name === "--tip") request.tip = value();
          else if (name === "--exact-base") request.exactBase = true;
          else if (name === "--read-only") request.readOnly = true;
          else if (name === "--codex-astra") request.codexAstra = true;
          else if (name === "--profile")
            request.profile = choice(name, ProfileSchema, value(), "offload, balanced, or fast");
          else if (name === "--depth")
            request.depth = choice(name, RunDepthSchema, value(), "standard or thorough");
          else if (name === "--vendor")
            request.vendor = choice(name, VendorSchema, value(), "claude, codex, or copilot");
          else if (name === "--wait") wait = true;
          else if (budgetArg(request, name, value)) return true;
          else if (finderTemplateArg(request, name, value)) return true;
          else if (intentArg(intent, name, value)) return true;
          else return jsonOnly(name);
          return true;
        });
        const parsedIntent = intentOf(intent);
        if (parsedIntent) request.intent = parsedIntent;
        request.projectId = args.exactly("a project ID")[0]!;
        if (request.repo === undefined && request.targetBox === undefined) {
          throw new Error("review start needs --repo or --box.");
        }
        return { kind: "review-start", request, wait, json };
      }
      if (sub === "status") {
        let wait = false;
        const [runId] = new Args("review status", more)
          .each((name) => {
            if (name === "--wait") wait = true;
            else return jsonOnly(name);
            return true;
          })
          .exactly("a run ID");
        return { kind: "review-status", runId: runId!, wait, json };
      }
      throw new Error("Name a review request: start or status.");
    }
    default:
      throw new Error(`${first} isn't a request.`);
  }
}

function boxRows(boxes: readonly DriveBox[]): string {
  if (boxes.length === 0) return "The project has no boxes.\n";
  return boxes
    .map(
      (b) =>
        `${b.id}  ${b.status}  ${b.platform}  ${b.branch ?? "-"}  ${b.conversationName}` +
        (b.activeRunId ? `  (under review: ${b.activeRunId})` : ""),
    )
    .map((line) => `${line}\n`)
    .join("");
}

function exitCodeFor(run: RunState): number {
  if (run.status === "finished") return 0;
  if (run.status === "waiting_decision") return 6;
  if (ENDED.has(run.status)) return 1;
  return 0;
}

const timer = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `aio-drive` and returns its exit status. */
export async function driveMain(argv: readonly string[], io: DriveCliIo): Promise<number> {
  let command: DriveCommand;
  try {
    command = parseDriveArgs(argv);
  } catch (err) {
    io.stderr(`aio-drive: ${(err as Error).message}\n\n${DRIVE_USAGE}`);
    return 2;
  }
  if (command.kind === "help") {
    io.stdout(DRIVE_USAGE);
    return 0;
  }
  const boxId = io.env[BUILD_SOCKET_ENV.boxId];
  if (!boxId) {
    io.stderr(
      `aio-drive: ${BUILD_SOCKET_ENV.boxId} isn't set. Run aio-drive in a box session, which the server gives the box's ID.\n`,
    );
    return 2;
  }
  const sleep = io.sleep ?? timer;
  const print = (value: unknown, text: () => string, json: boolean) =>
    io.stdout(json ? `${JSON.stringify(value, null, 2)}\n` : text());
  try {
    const client = io.client ?? new BrokerClient({ env: io.env });
    switch (command.kind) {
      case "projects": {
        const projects = await client.driveProjects(boxId);
        print(
          { projects },
          () =>
            projects.length === 0
              ? "This box may drive no other project. Ask the owner to grant one.\n"
              : projects.map((p) => `${p.id}  ${p.name}  ${p.root}\n`).join(""),
          command.json,
        );
        return 0;
      }
      case "boxes": {
        const boxes = await client.driveBoxes(boxId, command.projectId);
        print({ boxes }, () => boxRows(boxes), command.json);
        return 0;
      }
      case "new": {
        let job: DriveJob = await client.driveCreate({ boxId, ...command.request });
        if (command.wait) {
          io.stderr(`Creating a box in ${command.request.projectId} (job ${job.id}).\n`);
          while (job.status === "running") {
            await sleep(JOB_POLL_MS);
            job = await client.driveJob(boxId, job.id);
          }
        }
        print(
          job,
          () =>
            job.status === "running"
              ? `Creating a box (job ${job.id}).\n`
              : job.status === "finished"
                ? `Created ${job.boxId ?? "the box"}.\n`
                : `Box creation failed: ${job.error?.message ?? "no reason given"}\n`,
          command.json,
        );
        return job.status === "failed" ? 1 : 0;
      }
      case "message": {
        await client.driveMessage({ boxId, target: command.target, text: command.text });
        io.stdout("Sent.\n");
        return 0;
      }
      case "screen": {
        const screen = await client.driveScreen(boxId, command.target, command.lines);
        print(screen, () => screen.screen, command.json);
        return 0;
      }
      case "stop": {
        const box = await client.driveStop({ boxId, target: command.target });
        print(box, () => `${box.id} is ${box.status}.\n`, command.json);
        return 0;
      }
      case "review-start":
      case "review-status": {
        let runId: string;
        if (command.kind === "review-start") {
          const run = await client.driveReviewStart({ boxId, ...command.request });
          runId = run.id;
          if (!command.wait) {
            print(run, () => `Started run ${run.id}.\n`, command.json);
            return 0;
          }
          io.stderr(`Started run ${run.id}.\n`);
        } else {
          runId = command.runId;
        }
        let result: BrokerReviewRunResponse = await client.driveReviewRun(boxId, runId);
        let last = "";
        while (command.wait && !ENDED.has(result.run.status)) {
          if (result.run.status === "waiting_decision") break;
          const now = `${result.run.status}, ${result.run.stage}, round ${result.run.round}`;
          if (now !== last) io.stderr(`Run ${runId}: ${now}.\n`);
          last = now;
          await sleep(RUN_POLL_MS);
          result = await client.driveReviewRun(boxId, runId);
        }
        print(result, () => formatResult(result), command.json);
        return exitCodeFor(result.run);
      }
    }
  } catch (err) {
    if (err instanceof BrokerError) {
      io.stderr(`aio-drive: ${err.message}\n`);
      if (err.code === "unreachable" || err.code === "unsupported" || err.code === "protocol") {
        return 3;
      }
      return REFUSED.has(err.code) ? 4 : 1;
    }
    io.stderr(`aio-drive: ${(err as Error).message}\n`);
    return 1;
  }
}
