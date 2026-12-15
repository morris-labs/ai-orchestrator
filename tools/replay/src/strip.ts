// What the export removes from a build's records before they go into a
// fixture: host paths, account folders, and session IDs. It also finds the
// secrets that the repository's redaction rules recognize, so the export can
// refuse a fixture that holds one.
import { redactSecretText } from "@aio/contracts";
import { HOME_PLACEHOLDER, REPO_PLACEHOLDER } from "./fixture.js";

/** The record fields that name an account folder or a vendor session; the export drops them. */
export const DROPPED_FIELDS: ReadonlySet<string> = new Set([
  "accountFolder",
  "sessionFolder",
  "sessionId",
  "account",
]);

/** What `Stripper` replaces. */
export interface StripOptions {
  /** The source repository's absolute path, which becomes `REPO_PLACEHOLDER`. */
  repoPath: string;
  /** Session IDs that the records name, which become `SESSION`. */
  sessionIds?: Iterable<string>;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces host paths, account folders, and session IDs in record text. The
 * repository path becomes `REPO_PLACEHOLDER`, any other `/home/NAME` becomes
 * `HOME_PLACEHOLDER`, an account folder `accounts/VENDOR/NAME` becomes
 * `accounts/VENDOR/account`, and a session ID becomes `SESSION`.
 */
export class Stripper {
  private readonly repo: RegExp;
  private readonly sessions: RegExp | null;

  constructor(options: StripOptions) {
    const repo = options.repoPath.replace(/\/+$/, "");
    this.repo = new RegExp(`${escape(repo)}(?=$|[/\\s"'\`:),\\]])`, "g");
    const ids = [...new Set(options.sessionIds ?? [])].filter((id) => id.length >= 8);
    this.sessions = ids.length > 0 ? new RegExp(ids.map(escape).join("|"), "g") : null;
  }

  text(value: string): string {
    let text = value.replace(this.repo, REPO_PLACEHOLDER);
    text = text.replace(/\/home\/[A-Za-z0-9._-]+(?=$|[/\s"'`:),\]])/g, HOME_PLACEHOLDER);
    text = text.replace(
      /(\.ai-orchestrator\/accounts\/[a-z]+\/)[A-Za-z0-9._@-]+/g,
      (_m, prefix: string) => `${prefix}account`,
    );
    if (this.sessions) text = text.replace(this.sessions, "SESSION");
    return text;
  }

  /** `value` with every string stripped and the `DROPPED_FIELDS` removed, at any depth. */
  value<T>(value: T): T {
    return this.walk(value) as T;
  }

  private walk(value: unknown): unknown {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((v) => this.walk(v));
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value)) {
        if (DROPPED_FIELDS.has(key)) continue;
        out[key] = this.walk(v);
      }
      return out;
    }
    return value;
  }
}

/** One secret that `findSecrets` found. */
export interface SecretMatch {
  /** Where the text came from, such as a fixture file. */
  source: string;
  /** The 1-based line of the text that holds it. */
  line: number;
  /** The line with the secret redacted, so a report never repeats the value. */
  redacted: string;
}

/**
 * The lines of `text` that hold a secret, by the repository's redaction
 * rules (`redactSecretText`): a line that the rules change holds one.
 */
export function findSecrets(source: string, text: string): SecretMatch[] {
  if (redactSecretText(text) === text) return [];
  const matches: SecretMatch[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const redacted = redactSecretText(line);
    if (redacted !== line) matches.push({ source, line: i + 1, redacted: redacted.slice(0, 200) });
  });
  // A secret that spans lines, such as a private key, changes the whole text only.
  if (matches.length === 0) matches.push({ source, line: 0, redacted: "a secret across lines" });
  return matches;
}

/** Thrown when a fixture would hold a secret; the export writes nothing. */
export class SecretFound extends Error {
  constructor(readonly matches: readonly SecretMatch[]) {
    super(
      [
        `The fixture would hold ${matches.length} ${matches.length === 1 ? "secret" : "secrets"}, so the export wrote nothing:`,
        ...matches
          .slice(0, 20)
          .map((m) => `- ${m.source}${m.line > 0 ? `:${m.line}` : ""}: ${m.redacted}`),
        ...(matches.length > 20 ? [`- and ${matches.length - 20} more`] : []),
      ].join("\n"),
    );
    this.name = "SecretFound";
  }
}
