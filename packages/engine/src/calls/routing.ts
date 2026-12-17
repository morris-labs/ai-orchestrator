// Model choice and a plain routing for callers without role rules of their own.
import {
  type AgentRole,
  BLOCKED_DEFAULT_FALLBACK,
  CODEX_ASTRA_TIER_MODELS,
  DEFAULT_TIER_MODELS,
  type ModelTier,
  type PolicyFile,
  type Vendor,
} from "@aio/contracts";
import type { EngineDeps } from "../core.js";
import type { CallRouting } from "./types.js";

/**
 * Chooses a model for `vendor` at `tier`: the policy's mapping, then the
 * built-in one. With no tier, the engine's model for the vendor. With
 * `preferBuiltIn`, the built-in mapping wins over the policy's. With
 * `codexAstra`, the models it names win over both on Codex.
 */
export function chooseTierModel(
  models: EngineDeps["models"],
  tierModels: PolicyFile["tierModels"],
  vendor: Vendor,
  tier: ModelTier | undefined,
  preferBuiltIn = false,
  codexAstra = false,
): { model: string | undefined; note: string | null } {
  const existing = models?.[vendor] ?? BLOCKED_DEFAULT_FALLBACK[vendor];
  if (!tier) return { model: existing, note: null };
  const astra = codexAstra && vendor === "codex" ? CODEX_ASTRA_TIER_MODELS[tier] : undefined;
  if (astra) return { model: astra, note: "the run uses Codex Astra and Sol" };
  const builtIn = DEFAULT_TIER_MODELS[vendor]?.[tier];
  const mapped = preferBuiltIn && builtIn ? builtIn : (tierModels?.[vendor]?.[tier] ?? builtIn);
  if (mapped) return { model: mapped, note: null };
  return {
    model: existing,
    note: `${vendor} has no mapping for the ${tier} tier, so the call uses ${existing ?? "the CLI's default model"}`,
  };
}

/** Options for `basicRouting`. */
export interface BasicRoutingOptions {
  /** The order to try vendors in when one hits a limit. */
  fallbackOrder: readonly Vendor[];
  /** The timeout for a call that names none, in milliseconds. */
  timeoutMs: number;
  /** The engine's model per vendor. */
  models?: EngineDeps["models"];
  /** The policy's tier mapping. */
  tierModels?: PolicyFile["tierModels"];
  /** Whether Codex calls use Astra and Sol. Read at each call. Absent means no. */
  codexAstra?: () => boolean;
  /** The turn cap for a call in a role that names none. Absent means no cap. */
  maxTurns?: (role: AgentRole) => number | undefined;
}

/**
 * Routing with no role rules: every vendor takes every role, a call moves on
 * a limit unless it sets `allowFallback: false` or continues a session, and
 * moves are not recorded anywhere.
 */
export function basicRouting(options: BasicRoutingOptions): CallRouting {
  return {
    fallbackOrder: options.fallbackOrder,
    canTake: () => true,
    movable: (spec) => spec.allowFallback !== false && spec.method !== "continueReview",
    assigned: (_spec, vendor) => vendor,
    moved: () => Promise.resolve(),
    model: (vendor, tier) =>
      chooseTierModel(
        options.models,
        options.tierModels,
        vendor,
        tier,
        false,
        options.codexAstra?.(),
      ),
    timeoutMs: () => options.timeoutMs,
    ...(options.maxTurns ? { maxTurns: options.maxTurns } : {}),
  };
}
