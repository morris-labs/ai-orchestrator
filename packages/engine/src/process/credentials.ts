// Gets the credentials a child needs from the secrets broker, which replaces
// the container environment as their source (see `docs/secrets.md`).
// The engine asks only for the names a profile takes (`wantsCredential()`)
// and that the project lists, and hands the values to that one child.
//
// Without a broker, as for an engine started by hand, children get nothing
// from here. A broker that fails costs a warning, not the child: a vendor
// CLI signed in with OAuth doesn't need a key, and one that does reports its
// own sign-in error.
import { wantsCredential, type EnvProfile } from "./env.js";

/** What the engine asks for credentials; `BrokerClient` in production. */
export interface CredentialSource {
  names(): Promise<string[]>;
  read(names: readonly string[], caller?: string): Promise<Record<string, string>>;
}

let source: CredentialSource | null = null;
let warn: (message: string, fields?: Record<string, unknown>) => void = () => undefined;
/**
 * The broker failures reported since the last read that succeeded, each by
 * its warning and reason, so that a child's warning doesn't hide the
 * engine's own warning for the same failure.
 */
const warned = new Set<string>();

/**
 * Sets the broker the engine asks, or `null` for none, and where its
 * warnings go. The engine calls this once at startup.
 */
export function setCredentialSource(
  next: CredentialSource | null,
  onWarning?: (message: string, fields?: Record<string, unknown>) => void,
): void {
  source = next;
  warn = onWarning ?? (() => undefined);
  warned.clear();
}

/** What a child loses when the broker fails. */
const CHILD_WARNING =
  "The secrets broker didn't give a child its credentials; it starts without them";

/** Reports a broker failure as `summary`, once for each reason until a read succeeds again. */
function warnOnce(err: unknown, summary: string, fields: Record<string, unknown>): void {
  const message = (err as Error).message;
  const key = `${summary}\0${message}`;
  if (warned.has(key)) return;
  warned.add(key);
  warn(summary, {
    ...fields,
    reason: message,
  });
}

/**
 * The credentials the profile's child takes, from the broker. Never rejects:
 * returns `{}` without a broker, for the `untrusted` profile, and when the
 * broker fails, which it reports once until a call succeeds again.
 */
export async function credentialsFor(
  profile: EnvProfile,
  caller: string,
): Promise<Record<string, string>> {
  if (!source || profile === "untrusted") return {};
  try {
    const names = (await source.names()).filter((n) => wantsCredential(n, profile));
    const values = names.length > 0 ? await source.read(names, `engine ${profile}: ${caller}`) : {};
    warned.clear();
    return values;
  } catch (err) {
    warnOnce(err, CHILD_WARNING, { profile });
    return {};
  }
}

/**
 * The value of one credential that no profile takes, such as an account's
 * `claude setup-token` token, for the engine to use itself. Returns
 * `undefined` without a broker, when the broker doesn't list `name`, and
 * when the broker fails, which it reports as `credentialsFor()` does.
 */
export async function credentialNamed(name: string, caller: string): Promise<string | undefined> {
  if (!source) return undefined;
  try {
    if (!(await source.names()).includes(name)) return undefined;
    const value = (await source.read([name], `engine: ${caller}`))[name];
    warned.clear();
    return value;
  } catch (err) {
    warnOnce(err, `The secrets broker didn't give the engine ${name}; it goes on without it`, {
      name,
    });
    return undefined;
  }
}
