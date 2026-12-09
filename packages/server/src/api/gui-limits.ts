// The limits on a GUI app on another PC, which calls the hub's API through the
// GUI listener with a `gui:` caller header.
//
// Each server applies them to its own routes in `api/server.ts`, by the route
// that Fastify matched. A call that the machine proxy forwards to another
// machine is checked twice more:
//
// - The proxy checks the forwarded call before it sends it, with the same
//   router and URL handling as the machine that serves it, so a node that
//   predates the forwarded caller header can't be reached either.
// - The forwarded call keeps the app's caller header, and the dispatcher on the
//   other end keeps it as well, so that machine applies its own limits too.
import { API_PREFIX, serverRoutes } from "@aio/contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { GUI_CALLER_PREFIX, LINK_CALLER_HEADER } from "../hub/protocol.js";
import { ApiError } from "./errors.js";
import { MAX_FORWARD_HOPS, parseProxyUrl } from "./machines.js";

/** The routes that no call over a link reaches. */
const LINK_REFUSED_KEYS = ["node.join", "auth.session"] as const;

/**
 * The routes that a GUI app on another PC can't reach, beyond the
 * `LINK_REFUSED_KEYS`. Enrollment and revocation stay on the hub, so a stolen
 * GUI key can't enroll another client, or revoke the ones that could remove it.
 */
const GUI_REFUSED_KEYS = [
  "machines.enroll",
  "machines.revoke",
  "gui.list",
  "gui.enroll",
  "gui.revoke",
] as const;

/** The routes that no call over a link reaches, by their route pattern. */
export const LINK_REFUSED_ROUTES: ReadonlySet<string> = new Set(
  LINK_REFUSED_KEYS.map((key) => serverRoutes[key].path),
);

/** The routes that a GUI app can't reach, by their route pattern. */
export const GUI_REFUSED_ROUTES: ReadonlySet<string> = new Set(
  GUI_REFUSED_KEYS.map((key) => serverRoutes[key].path),
);

/**
 * The settings a GUI app on another PC can't change. They decide what a machine
 * trusts and where it listens: a grant hands 1Password values and sign-ins to a
 * machine.
 */
export const GUI_REFUSED_SETTINGS = [
  "role",
  "nodeGrants",
  "linkPort",
  "guiPort",
  "linkHost",
  "linkAddress",
] as const;

/** True for a call that a GUI app on another PC started. */
export function isGuiCaller(headers: Record<string, string | string[] | undefined>): boolean {
  const caller = headers[LINK_CALLER_HEADER];
  return typeof caller === "string" && caller.startsWith(GUI_CALLER_PREFIX);
}

/** The refusal for a route that no call over a link reaches. */
export function linkRouteRefusal(): ApiError {
  return new ApiError("unauthorized", "This route can't be called over a link.", undefined, 403);
}

/** The refusal for a route that a GUI app can't reach. */
export function guiRouteRefusal(): ApiError {
  return new ApiError(
    "unauthorized",
    "Manage enrollment on the hub. A GUI app on another PC can't.",
    undefined,
    403,
  );
}

/**
 * The refusal for a settings change from a GUI app, or null when the app may
 * make it. A body that isn't an object names no setting.
 */
export function guiSettingsRefusal(body: unknown): ApiError | null {
  if (typeof body !== "object" || body === null) return null;
  const refused = GUI_REFUSED_SETTINGS.filter((name) => name in body);
  if (refused.length === 0) return null;
  return new ApiError(
    "unauthorized",
    `Change ${refused.join(", ")} on the hub. A GUI app on another PC can't.`,
    undefined,
    403,
  );
}

/** The refusal for a forwarded settings change that the proxy can't read. */
function unreadableSettingsRefusal(): ApiError {
  return new ApiError(
    "unauthorized",
    "Send a settings change as a JSON object. A GUI app on another PC can't send anything else.",
    undefined,
    403,
  );
}

/** The refusal for a forwarded path that the proxy can't resolve. */
function unresolvedPathRefusal(): ApiError {
  return new ApiError(
    "unauthorized",
    "The hub can't resolve the path of this call. A GUI app on another PC can't send it.",
    undefined,
    403,
  );
}

/** The route header that the guard's router answers with. */
const ROUTE_HEADER = "x-aio-guard-route";

type GuardedKey = (typeof LINK_REFUSED_KEYS)[number] | (typeof GUI_REFUSED_KEYS)[number];

/**
 * Checks a GUI app's call that the machine proxy forwards. It finds the route
 * that the call reaches on the machine that serves it, the way that machine's
 * own API finds it, and refuses what `api/server.ts` refuses there.
 */
export interface ProxiedCallGuard {
  /**
   * The refusal for a call, or null when it may go on. `url` is the proxy URL
   * the hub received; `body` is the raw body.
   */
  check(method: string, url: string, body: Buffer | undefined): Promise<ApiError | null>;
  close(): Promise<void>;
}

/**
 * The path a forwarded call reaches in the end, or null when it can't be
 * resolved. Each server on the way parses the URL as `inject` does, which
 * resolves dot segments, including escaped ones, and then serves a machine
 * proxy URL by forwarding `/api/v1/<rest>` or by rewriting it to that route.
 * Either way, the call ends at `/api/v1/<rest>`, so every proxy prefix comes
 * off.
 */
export function forwardedTarget(url: string): string | null {
  let current = url;
  for (let hop = 0; hop <= MAX_FORWARD_HOPS; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(current, "http://guard.invalid");
    } catch {
      return null;
    }
    const normal = `${parsed.pathname}${parsed.search}`;
    const target = parseProxyUrl(normal);
    if (!target) return normal;
    current = `${API_PREFIX}/${target.rest}${target.query === undefined ? "" : `?${target.query}`}`;
  }
  return null;
}

/**
 * Builds the guard. Its router is a Fastify instance that holds only the
 * guarded routes, so a path matches them exactly as Fastify on the serving
 * machine matches it: with its escapes decoded, its parameters, and the same
 * trailing slash and case rules.
 */
export async function createProxiedCallGuard(): Promise<ProxiedCallGuard> {
  const router: FastifyInstance = Fastify({ logger: false });
  router.removeAllContentTypeParsers();
  const keys: GuardedKey[] = [...LINK_REFUSED_KEYS, ...GUI_REFUSED_KEYS];
  for (const key of [...keys, "settings.patch" as const]) {
    const def = serverRoutes[key];
    router.route({
      method: def.method,
      url: def.path,
      handler: async (_request, reply) => reply.header(ROUTE_HEADER, key).code(204).send(),
    });
  }
  await router.ready();

  return {
    async check(method, url, body) {
      const target = forwardedTarget(url);
      if (target === null) return unresolvedPathRefusal();
      const res = await router.inject({ method: method.toUpperCase() as "GET", url: target });
      const key = res.headers[ROUTE_HEADER];
      if (typeof key !== "string") return null;
      if ((LINK_REFUSED_KEYS as readonly string[]).includes(key)) return linkRouteRefusal();
      if ((GUI_REFUSED_KEYS as readonly string[]).includes(key)) return guiRouteRefusal();
      // `settings.patch`: the body is checked as the serving machine reads it.
      const text = body?.toString("utf8").trim() ?? "";
      if (text === "") return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return unreadableSettingsRefusal();
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return unreadableSettingsRefusal();
      }
      return guiSettingsRefusal(parsed);
    },
    close: () => router.close(),
  };
}
