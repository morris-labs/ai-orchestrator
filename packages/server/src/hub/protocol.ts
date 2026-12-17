// The hub-node link protocol: the frames that travel over the one WebSocket
// a node keeps open to its hub, and the hello that both ends exchange first.
//
// Every frame is a JSON text frame. Request and stream bodies travel as
// base64, so a frame never mixes text and bytes. Either end can send
// requests and open streams; the side that starts one numbers it with its
// own prefix (`h` on the hub, `n` on the node), so the two ends never pick
// the same id.
import {
  MachineRoleSchema,
  RUN_BUDGET_CAPABILITY,
  RUN_CONCURRENCY_CAPABILITY,
  RUN_DERIVED_FLOWS_CAPABILITY,
  RUN_FLOW_REVIEWS_CAPABILITY,
  RUN_INTENT_CAPABILITY,
  RUN_FINDER_TEMPLATE_CAPABILITY,
  RUN_REQUIREMENTS_INVENTORY_CAPABILITY,
  RUN_FINDER_PASSES_CAPABILITY,
  RUN_ACCOUNTS_CAPABILITY,
  RUN_SINGLE_VENDOR_CAPABILITY,
  RUN_CODEX_ASTRA_CAPABILITY,
} from "@aio/contracts";
import { z } from "zod";

/**
 * The link protocol's major version. Both ends must have the same one; a
 * change that an older end can't understand raises it. Anything smaller
 * goes in the capability list instead.
 */
export const LINK_PROTOCOL = 1;

/**
 * What this server can do over a link. A feature that needs the other end's
 * help checks the other end's list first, so an older machine keeps working
 * without it.
 */
export const LINK_CAPABILITIES: readonly string[] = [
  "http.v1",
  "stream.v1",
  "machines.v1",
  "secrets.op.v1",
  "credentials.v1",
  "flow.v1",
  "health.v1",
  RUN_CONCURRENCY_CAPABILITY,
  RUN_SINGLE_VENDOR_CAPABILITY,
  RUN_CODEX_ASTRA_CAPABILITY,
  RUN_FLOW_REVIEWS_CAPABILITY,
  RUN_DERIVED_FLOWS_CAPABILITY,
  RUN_BUDGET_CAPABILITY,
  RUN_INTENT_CAPABILITY,
  RUN_FINDER_TEMPLATE_CAPABILITY,
  RUN_REQUIREMENTS_INVENTORY_CAPABILITY,
  RUN_FINDER_PASSES_CAPABILITY,
  RUN_ACCOUNTS_CAPABILITY,
];

/**
 * The bytes a stream may send before the receiver grants more credit, with
 * `flow.v1`. A receiver grants credit back once its own sink has taken the
 * bytes, so a slow sink slows the sender instead of filling memory.
 */
export const STREAM_WINDOW = 1024 * 1024;

/** The largest link frame either end accepts. */
export const MAX_LINK_FRAME = 64 * 1024 * 1024;

/**
 * The largest body or stream message one frame can carry. Base64 turns 3 bytes
 * into 4, and 1 MiB stays free for the rest of the frame. A sender refuses
 * anything larger, because the receiver closes the whole link on a frame over
 * `MAX_LINK_FRAME`.
 */
export const MAX_LINK_PAYLOAD = Math.floor((MAX_LINK_FRAME - 1024 * 1024) / 4) * 3;

/** WebSocket close codes the link uses. */
export const LINK_CLOSE = {
  /** The other end speaks another protocol major version. */
  protocolRefused: 4400,
  /** The machine's certificate is revoked. */
  revoked: 4403,
  /** A newer link from the same machine replaced this one. */
  replaced: 4409,
  /** The other end didn't say hello in time. */
  helloTimeout: 4408,
} as const;

/** The paths on the hub's link listener. */
export const LINK_PATHS = {
  enroll: "/link/v1/enroll",
  connect: "/link/v1/connect",
} as const;

/**
 * The header that a link's dispatcher sets on every call it injects into the
 * API, naming the other end. The dispatcher overwrites any value that the
 * other end sends, so a route can refuse link callers whatever form the path
 * took on its way to the route. The one exception is a GUI app's value from a
 * link peer, which the dispatcher keeps, because it only narrows what the call
 * can do.
 */
export const LINK_CALLER_HEADER = "x-aio-link-caller";

/**
 * The start of the caller header's value for a call from a GUI app through the
 * hub's GUI listener. The client ID follows. Calls from a node never have it,
 * because a machine ID starts with `m`.
 */
export const GUI_CALLER_PREFIX = "gui:";

/** Paths under this prefix reach a link end's own handlers, never its API. */
export const LINK_INTERNAL_PREFIX = "/link/v1/";

/**
 * The limits of a hello's text fields. The hub stores a node's hello and
 * returns it in every machine list, so the frame limit is far too large for
 * these fields. Each limit leaves ample room for what a real server sends.
 */
export const MAX_HELLO_CAPABILITIES = 64;
export const MAX_HELLO_CAPABILITY = 64;
export const MAX_HELLO_VERSION = 128;
export const MAX_HELLO_PLATFORM = 32;
export const MAX_HELLO_NAME = 256;

export const LinkHelloSchema = z.object({
  type: z.literal("hello"),
  protocol: z.number().int(),
  capabilities: z.array(z.string().max(MAX_HELLO_CAPABILITY)).max(MAX_HELLO_CAPABILITIES),
  serverVersion: z.string().max(MAX_HELLO_VERSION),
  platform: z.string().max(MAX_HELLO_PLATFORM),
  name: z.string().max(MAX_HELLO_NAME),
  role: MachineRoleSchema,
});
export type LinkHello = z.infer<typeof LinkHelloSchema>;

const Headers = z.record(z.string(), z.string());

export const LinkFrameSchema = z.discriminatedUnion("type", [
  LinkHelloSchema,
  z.object({ type: z.literal("refuse"), reason: z.string() }),
  z.object({
    type: z.literal("req"),
    id: z.string(),
    method: z.string(),
    path: z.string(),
    query: z.string().optional(),
    headers: Headers,
    body: z.string().optional(),
  }),
  z.object({
    type: z.literal("res"),
    id: z.string(),
    status: z.number().int(),
    headers: Headers,
    body: z.string(),
  }),
  z.object({
    type: z.literal("open"),
    id: z.string(),
    path: z.string(),
    query: z.string().optional(),
    headers: Headers,
  }),
  z.object({ type: z.literal("opened"), id: z.string() }),
  z.object({
    type: z.literal("openFailed"),
    id: z.string(),
    status: z.number().int(),
    message: z.string(),
  }),
  z.object({ type: z.literal("data"), id: z.string(), binary: z.boolean(), data: z.string() }),
  // A long reason still ends the stream, so it's trimmed instead of refused.
  z.object({
    type: z.literal("end"),
    id: z.string(),
    code: z.number().int(),
    reason: z.string().transform(closeReason),
  }),
  z.object({ type: z.literal("credit"), id: z.string(), bytes: z.number().int().positive() }),
]);
export type LinkFrame = z.infer<typeof LinkFrameSchema>;

/** Parses one frame, or returns `null` for anything that isn't one. */
export function parseFrame(text: string): LinkFrame | null {
  try {
    const parsed = LinkFrameSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The protocol major version of a hello. */
export function protocolMajor(protocol: number): number {
  return Math.trunc(protocol);
}

/** Why two ends can't link, or `null` when their protocol versions agree. */
export function protocolMismatch(ours: number, theirs: number): string | null {
  if (protocolMajor(ours) === protocolMajor(theirs)) return null;
  const newer = theirs > ours ? "this machine" : "the other machine";
  return `The link protocol versions differ: this machine speaks ${ours}, the other machine speaks ${theirs}. Update AI Orchestrator on ${newer} so both speak the same version.`;
}

/** The platforms a machine record names; anything else shows as `null`. */
export function machinePlatform(platform: string): "linux" | "darwin" | "win32" | null {
  return platform === "linux" || platform === "darwin" || platform === "win32" ? platform : null;
}

/**
 * A close code that `ws` lets a program send. Codes the protocol reserves
 * for the library, such as 1005 (no status) and 1006 (abnormal close),
 * become 1000 and 1011.
 */
export function sendableCloseCode(code: number | undefined): number {
  if (code === undefined || code === 1005) return 1000;
  if (code === 1006 || code === 1015) return 1011;
  if ((code >= 1000 && code <= 1014 && code !== 1004) || (code >= 3000 && code <= 4999)) {
    return code;
  }
  return 1011;
}

/** A close reason short enough for a close frame, which holds 123 bytes. */
export function closeReason(reason: string): string {
  // Each UTF-16 code unit takes at least one byte, so this bounds the loop
  // however long a reason the other end sent.
  let out = reason.slice(0, 120);
  while (Buffer.byteLength(out) > 120) out = out.slice(0, -1);
  return out;
}
