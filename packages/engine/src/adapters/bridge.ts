// Turns a CLI adapter (`CliVendorAdapter`) into the engine core's
// `VendorAdapter`. The core asks for a role's output shape by method; the CLI
// adapter takes any schema, so the bridge picks the schema, maps the request
// and result field names, and leaves the CLI behavior to the adapter.
import {
  blockedModelMessage,
  isBlockedRequestedModel,
  type UsageSample,
  type Vendor,
} from "@aio/contracts";
import { z } from "zod";
import {
  ClusterOutputSchema,
  ConfirmOutputSchema,
  FixOutputSchema,
  ReviewOutputSchema,
  SweepOutputSchema,
  VerifyBatchOutputSchema,
  VerifyOutputSchema,
  type AdapterMethod,
  type AdapterRequest,
  type AdapterResult,
  type AdapterSet,
  type ContinueRequest,
  type LimitInfo,
  type RawUsageSample,
  type VendorAdapter,
} from "../core.js";
import {
  CLUSTER_OUTPUT_JSON_SCHEMA,
  CONFIRM_OUTPUT_JSON_SCHEMA,
  FIX_OUTPUT_JSON_SCHEMA,
  REVIEW_OUTPUT_JSON_SCHEMA,
  SWEEP_OUTPUT_JSON_SCHEMA,
  VERIFY_BATCH_OUTPUT_JSON_SCHEMA,
  VERIFY_OUTPUT_JSON_SCHEMA,
} from "../prompts/schema.js";
import { isRetryable } from "./retry.js";
import {
  AdapterError,
  tokenBreakdown,
  type CliRequest,
  type CliResult,
  type CliVendorAdapter,
} from "./types.js";

interface MethodSchema {
  output: z.ZodType<unknown, z.ZodTypeDef, unknown>;
  /** The JSON Schema the prompts in `src/prompts` show the vendor. */
  json: Record<string, unknown>;
}

/** The output schema each core method parses, and the JSON Schema the CLI gets. */
export const METHOD_SCHEMAS: Record<AdapterMethod, MethodSchema> = {
  review: { output: ReviewOutputSchema, json: REVIEW_OUTPUT_JSON_SCHEMA },
  continueReview: { output: ReviewOutputSchema, json: REVIEW_OUTPUT_JSON_SCHEMA },
  verify: { output: VerifyOutputSchema, json: VERIFY_OUTPUT_JSON_SCHEMA },
  verifyBatch: { output: VerifyBatchOutputSchema, json: VERIFY_BATCH_OUTPUT_JSON_SCHEMA },
  fix: { output: FixOutputSchema, json: FIX_OUTPUT_JSON_SCHEMA },
  confirm: { output: ConfirmOutputSchema, json: CONFIRM_OUTPUT_JSON_SCHEMA },
  sweep: { output: SweepOutputSchema, json: SWEEP_OUTPUT_JSON_SCHEMA },
  cluster: { output: ClusterOutputSchema, json: CLUSTER_OUTPUT_JSON_SCHEMA },
};

/** The schema of a prose answer (`AdapterRequest.textAnswer`): any text. */
const TEXT_ANSWER: MethodSchema = { output: z.string(), json: { type: "string" } };

/** Maps a core request to a CLI request for `method`. */
export function toCliRequest(
  method: AdapterMethod,
  request: AdapterRequest | ContinueRequest,
): CliRequest<unknown> {
  const schema = request.textAnswer
    ? TEXT_ANSWER
    : request.output
      ? { output: request.output.schema, json: request.output.json }
      : METHOD_SCHEMAS[method];
  const addDirs = [
    ...(request.extraDirs ?? []),
    ...(request.scratchDir ? [request.scratchDir] : []),
  ];
  return {
    prompt: request.prompt,
    cwd: request.repoPath,
    ...(addDirs.length > 0 ? { addDirs } : {}),
    ...(request.scratchDir ? { scratchDir: request.scratchDir } : {}),
    ...(request.shellCommands?.length ? { shellCommands: request.shellCommands } : {}),
    ...(request.readDirs?.length ? { readDirs: request.readDirs } : {}),
    tools: request.toolPolicy,
    ...(request.hiddenDirs?.length ? { hiddenDirs: request.hiddenDirs } : {}),
    timeoutMs: request.timeoutMs,
    ...(request.maxTurns !== undefined ? { maxTurns: request.maxTurns } : {}),
    ...(request.maxInputTokens !== undefined ? { maxInputTokens: request.maxInputTokens } : {}),
    ...(request.model !== undefined ? { model: request.model } : {}),
    ...(request.effort !== undefined ? { effort: request.effort } : {}),
    ...(request.signal !== undefined ? { signal: request.signal } : {}),
    ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
    ...(request.sessionFolder !== undefined ? { sessionFolder: request.sessionFolder } : {}),
    ...(request.account !== undefined ? { account: request.account } : {}),
    ...(request.isolation !== undefined ? { isolation: request.isolation } : {}),
    ...(request.team !== undefined ? { team: request.team } : {}),
    ...(request.callKey !== undefined ? { callKey: request.callKey } : {}),
    outputSchema: schema.output,
    jsonSchema: schema.json,
    ...(request.textAnswer ? { textAnswer: true } : {}),
  };
}

/**
 * Maps a CLI result to a core result. The CLI adapter stamps a ceiling on
 * each usage sample; the core stamps the ceiling in force, so the bridge
 * drops it. A missing model falls back to the requested one, then the
 * vendor name.
 */
export function toCoreResult<T>(
  vendor: Vendor,
  result: CliResult<unknown>,
  requestedModel: string | undefined,
): AdapterResult<T> {
  const usage: RawUsageSample[] = result.usage.map(({ ceiling: _ceiling, ...sample }) => sample);
  return {
    output: result.output as T,
    model: result.model ?? requestedModel ?? vendor,
    sessionId: result.sessionId,
    ...(result.accountFolder !== undefined ? { accountFolder: result.accountFolder } : {}),
    tokens: {
      in: result.tokens.input,
      out: result.tokens.output,
      ...tokenBreakdown(result.tokens),
    },
    usage,
    premiumRequests: result.premiumRequests,
    ...(result.aiCredits !== undefined ? { aiCredits: result.aiCredits } : {}),
    costEstimate: result.costUsd ?? 0,
    ...(result.toolErrors?.length ? { toolErrors: result.toolErrors } : {}),
  };
}

/** The core's view of one CLI adapter. */
export class BridgedAdapter implements VendorAdapter {
  readonly vendor: Vendor;

  constructor(readonly cli: CliVendorAdapter) {
    this.vendor = cli.vendor;
  }

  review(request: AdapterRequest) {
    return this.call<z.infer<typeof ReviewOutputSchema>>("review", request);
  }

  continueReview(request: ContinueRequest) {
    return this.call<z.infer<typeof ReviewOutputSchema>>("continueReview", request);
  }

  verify(request: AdapterRequest) {
    return this.call<z.infer<typeof VerifyOutputSchema>>("verify", request);
  }

  verifyBatch(request: AdapterRequest) {
    return this.call<z.infer<typeof VerifyBatchOutputSchema>>("verifyBatch", request);
  }

  fix(request: AdapterRequest) {
    return this.call<z.infer<typeof FixOutputSchema>>("fix", request);
  }

  confirm(request: AdapterRequest) {
    return this.call<z.infer<typeof ConfirmOutputSchema>>("confirm", request);
  }

  sweep(request: AdapterRequest) {
    return this.call<z.infer<typeof SweepOutputSchema>>("sweep", request);
  }

  cluster(request: AdapterRequest) {
    return this.call<z.infer<typeof ClusterOutputSchema>>("cluster", request);
  }

  detectLimit(error: unknown): LimitInfo | null {
    return this.cli.detectLimit(error);
  }

  /**
   * An `AdapterError` is retried only for the kinds `isRetryable()` names;
   * any other error, such as the core's own call timeout, gets its retry.
   */
  isRetryable(error: unknown): boolean {
    return !(error instanceof AdapterError) || isRetryable(error);
  }

  private async call<T>(
    method: AdapterMethod,
    request: AdapterRequest | ContinueRequest,
  ): Promise<AdapterResult<T>> {
    // The last gate before a CLI: no path reaches a vendor with a blocked model.
    if (
      request.model !== undefined &&
      isBlockedRequestedModel(this.vendor, request.model, request.codexAstra)
    ) {
      // A retry fails the same way, so the core must not spend a second attempt.
      throw new AdapterError(
        this.vendor,
        "blocked_model",
        blockedModelMessage(this.vendor, request.model),
      );
    }
    const seen: UsageSample[] = [];
    const onUsage = (sample: UsageSample) => {
      seen.push(sample);
      const { ceiling: _ceiling, ...raw } = sample;
      request.onUsage?.(raw);
    };
    const cli = { ...toCliRequest(method, request), onUsage };
    try {
      const result =
        method === "continueReview"
          ? await this.cli.continueReview({
              ...cli,
              sessionId: (request as ContinueRequest).sessionId,
            })
          : await this.cli[method](cli);
      return toCoreResult<T>(this.vendor, result, request.model);
    } catch (error) {
      if (error instanceof AdapterError) error.usage = seen;
      throw error;
    }
  }
}

/** Bridges every CLI adapter in `adapters`. */
export function bridgeAdapters(adapters: Partial<Record<Vendor, CliVendorAdapter>>): AdapterSet {
  const out: AdapterSet = {};
  for (const [vendor, cli] of Object.entries(adapters) as [Vendor, CliVendorAdapter][]) {
    out[vendor] = new BridgedAdapter(cli);
  }
  return out;
}
