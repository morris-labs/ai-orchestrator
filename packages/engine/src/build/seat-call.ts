// The agent call for one turn of a seat: the role's prompt and permission,
// the seat's placement, and the task's specialties. Execution steps and
// planning seats build their calls here, so every seat's call names its
// seat and step the same way.
import type {
  AgentRole,
  BuildStep,
  RoleDefinition,
  RoleName,
  SeatPlacement,
  Vendor,
} from "@aio/contracts";
import { z } from "zod";
import type { AgentCallSpec } from "../calls/index.js";
import type { AdapterOutput } from "../core.js";
import { placeCall } from "./placements/index.js";
import { roleAnswerSchema, rolePrompt, type RoleTask } from "./roles/index.js";
import { specialtyCall, type SpecialtyPack } from "./specialties/index.js";

/**
 * The vendors whose CLI can confine an agent to one folder (see
 * `ToolAccess`), so a confined role's seat can run on them.
 */
export const CONFINING_VENDORS: readonly Vendor[] = ["claude"];

/** The lease estimate of one seat's turn, in tokens. */
export const SEAT_ESTIMATE_TOKENS = 100_000;

/** A role's answer: a JSON object, which the step that asked reads. */
const RoleAnswerSchema = z.record(z.unknown());

/**
 * The review role that a seat's leases and events name, until they name the
 * seat itself (ADR 0007): a seat that writes files, in the repository or in
 * a confined folder, is a `fixer`, and a read-only seat a `reviewer`.
 */
export function agentRoleFor(role: RoleDefinition): AgentRole {
  return role.permission.access === "read-only" ? "reviewer" : "fixer";
}

/** What one seat turn needs beyond its role and placement. */
export interface SeatTurn {
  seat: RoleName;
  /** Unique in the build; a finished call with this key is never made again. */
  key: string;
  step: BuildStep;
  task: RoleTask;
  /** The folder the agent works in. */
  repoPath: string;
  /** Scratch space for the agent. */
  scratchDir: string;
  /** For a confined role: the folders the agent must not read. */
  hiddenDirs?: readonly string[];
  /** The task's specialty packs. */
  specialties?: readonly SpecialtyPack[];
  /** The prompt, when the caller wrote one. Default: the role prompt for the task. */
  prompt?: string;
  /** The answer's shape. Default: the task's answer, or the role's. */
  output?: AdapterOutput;
  /** The session to resume. Absent, the turn starts a fresh agent. */
  sessionId?: string;
  /** The account folder that holds `sessionId`; `null` for the CLI's home folder. */
  sessionFolder?: string | null;
  /** How long the call can run. Default: the role's `turnTimeoutMinutes`. */
  timeoutMinutes?: number;
  /**
   * The most input tokens the call can read. A call that stops there, or at
   * another limit, isn't made again: its caller goes on with what the call
   * left behind (`AgentCallSpec.keepCapped`).
   */
  maxInputTokens?: number;
}

/** The agent call for one turn of `role`'s seat on `placement`. */
export function seatCallSpec(
  role: RoleDefinition,
  placement: SeatPlacement,
  turn: SeatTurn,
): AgentCallSpec {
  const access = role.permission.access;
  const writes = access !== "read-only";
  const packs = turn.specialties ?? [];
  return placeCall(
    specialtyCall(
      {
        key: turn.key,
        role: agentRoleFor(role),
        method: writes ? "fix" : "review",
        request: {
          prompt: turn.prompt ?? rolePrompt(role, { ...turn.task, specialties: packs }),
          repoPath: turn.repoPath,
          toolPolicy: access,
          ...(turn.hiddenDirs?.length ? { hiddenDirs: [...turn.hiddenDirs] } : {}),
          scratchDir: turn.scratchDir,
          timeoutMs: (turn.timeoutMinutes ?? role.turnTimeoutMinutes) * 60_000,
          ...(turn.maxInputTokens !== undefined ? { maxInputTokens: turn.maxInputTokens } : {}),
          output: turn.output ?? {
            schema: RoleAnswerSchema,
            json: ((turn.task.answer?.schema ?? roleAnswerSchema(role)) as Record<
              string,
              unknown
            > | null) ?? { type: "object" },
          },
          ...(turn.sessionId !== undefined ? { sessionId: turn.sessionId } : {}),
          ...(turn.sessionId !== undefined && turn.sessionFolder !== undefined
            ? { sessionFolder: turn.sessionFolder }
            : {}),
        },
        ...(turn.maxInputTokens !== undefined ? { keepCapped: true } : {}),
        groupId: null,
        estimateTokens: SEAT_ESTIMATE_TOKENS,
        seat: turn.seat,
        step: turn.step,
      },
      packs,
    ),
    placement,
  );
}
