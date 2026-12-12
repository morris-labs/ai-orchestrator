// A code-side guard for credentials in review text. A reviewer or a
// disprover that copies a secret into a finding would otherwise carry it into
// the run folder, the exports, and pull request comments. The prompts ask for
// a location instead of the value; this guard catches the values that have a
// recognizable form. It can't recognize personal data, so the prompt rule
// stays the only guard for that.

/** One recognizable credential form and the marker that takes its place. */
interface SecretPattern {
  pattern: RegExp;
  replace: string | ((match: string, ...groups: string[]) => string);
}

/** A line break, or one written as the escape `\n` or `\r`, as in JSON or a log. */
const LINE_BREAK = String.raw`(?:[\r\n]|\\[nr])`;

/** White space, or an escaped line break. */
const BREAK = String.raw`(?:\s|\\[nr])`;

/** Shortest quoted value that the assignment rule treats as a secret. */
const MIN_QUOTED_SECRET = 8;

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    // A PEM or PGP private key: the whole block, or, when the text cuts it
    // off before its END line, the header lines (such as `Proc-Type` and
    // `DEK-Info` in an encrypted key) and the base64 lines that follow.
    // Each header line starts after a line break and each base64 run after
    // a break, so no stretch of text can match more than one way.
    pattern: new RegExp(
      String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|(?:${LINE_BREAK}+[A-Za-z][A-Za-z-]*:[^\r\n\\]*)*${BREAK}*[A-Za-z0-9+/=]{16,}(?:${BREAK}+[A-Za-z0-9+/=]{16,})*)`,
      "g",
    ),
    replace: "[redacted private key]",
  },
  {
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
    replace: "[redacted GitHub token]",
  },
  { pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replace: "[redacted AWS access key]" },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, replace: "[redacted Slack token]" },
  { pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, replace: "[redacted Stripe key]" },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, replace: "[redacted Google API key]" },
  { pattern: /\bsk-[A-Za-z0-9_-]{24,}/g, replace: "[redacted API key]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: "[redacted JSON web token]",
  },
  {
    // The password of a URL such as `postgres://user:PASSWORD@host`, with or
    // without a user. The password runs to the last `@` before a space, so
    // one that holds a raw `@` or `/` goes whole. A port followed by a path,
    // as in `https://host:443/@scope/name`, isn't a password.
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)(?!\d*[/?#])\S+(@[^\s@]*)/gi,
    replace: (_m, before: string, after: string) => `${before}[redacted]${after}`,
  },
  {
    // A quoted value of 8 or more characters assigned to a name that says
    // it is a secret, such as `DB_PASSWORD = "VALUE"`, `api_key: 'VALUE'`,
    // `token := "VALUE"`, `"secret" => "VALUE"`, `password: str = "VALUE"`,
    // or `\"password\": \"VALUE\"` in escaped JSON. The value can hold
    // spaces, the other quote, and escaped characters. A value that the
    // escapes would leave unclosed, such as `"C:\keys\"`, ends at the first
    // closing quote instead.
    pattern:
      /(\b[A-Za-z0-9_.-]*(?:passw(?:or)?d|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*\\?["']?\s*(?::=|=>|:\s*[A-Za-z_][\w.<>[\]|]*\s*=|[:=])\s*)(\\?)(["'])((?:(?!\2\3)(?:\\.|[^\\\r\n]))+|(?:(?!\2\3)[^\r\n])+)\2\3/gi,
    replace: (match: string, before: string, escape: string, quote: string, value: string) =>
      value.length < MIN_QUOTED_SECRET
        ? match
        : `${before}${escape}${quote}[redacted]${escape}${quote}`,
  },
];

/**
 * Replaces each credential in `text` that has a recognizable form with a
 * marker that names its kind, such as `[redacted GitHub token]`. Running it
 * twice gives the same text.
 */
export function redactSecretText(text: string): string {
  let out = text;
  for (const { pattern, replace } of SECRET_PATTERNS) {
    out =
      typeof replace === "string"
        ? out.replace(pattern, replace)
        : out.replace(pattern, replace as (match: string, ...groups: string[]) => string);
  }
  return out;
}

/**
 * Applies `redactSecretText` to every string in `value`, such as a finding
 * and its history, and keeps the shape. Returns `value` itself when nothing
 * changes.
 */
export function redactSecrets<T>(value: T): T {
  if (typeof value === "string") return redactSecretText(value) as T;
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => redactSecrets(item));
    return items.some((item, i) => item !== value[i]) ? (items as T) : value;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = redactSecrets(item);
      if (next !== item) changed = true;
      out[key] = next;
    }
    return changed ? (out as T) : value;
  }
  return value;
}
