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

/** Shortest quoted value that the assignment rule treats as a secret. */
const MIN_QUOTED_SECRET = 8;

const SECRET_PATTERNS: readonly SecretPattern[] = [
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

// A PEM or PGP private key's BEGIN and END lines. Labels such as `RSA`,
// `ENCRYPTED`, `OPENSSH`, and `PGP ... BLOCK` are short, so the bounds keep
// a long run of capitals from costing more than one pass.
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----/g;
const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----/g;

/** White space or escaped line breaks between the words of a cut-off key. */
const KEY_SEPARATOR = /(?:\s|\\[nr])+/y;
/** One word of a cut-off key: a header name or value, or a base64 run. */
const KEY_WORD = /[^\s\\]+/y;
/** A real line break, or one written as the escape `\n` or `\r`. */
const LINE_BREAK = /[\r\n]|\\[nr]/;
const HEADER_NAME = /^[A-Za-z][A-Za-z-]*:/;
/** A base64 run at the start of a word, which can end in a quote or other punctuation. */
const BASE64_RUN = /^[A-Za-z0-9+/=]{16,}/;
/** Real keys have a few headers, such as `Proc-Type`, `DEK-Info`, and `Version`. */
const MAX_KEY_HEADERS = 8;
/** The longest header, name and value, that the scan reads before it gives up. */
const MAX_HEADER_CHARS = 1024;

/**
 * Where a private key that the text cuts off before its END line stops:
 * after the header lines, such as `Proc-Type: 4,ENCRYPTED`, and the base64
 * runs that follow `from`, on separate lines or flattened onto one, with
 * real or escaped line breaks. A header's value runs to the end of its line
 * or to the first whole base64 word. The key ends at the first word that
 * isn't base64, or inside a word whose base64 is followed by punctuation,
 * such as a closing quote. With no other body, a header word that starts
 * with base64 counts as one. Returns `null` when no base64 run follows,
 * since the BEGIN line and headers alone hold no secret. The header limits bound the
 * work for a BEGIN line with no key after it.
 */
function cutOffKeyEnd(text: string, from: number): number | null {
  let pos = from;
  let end: number | null = null;
  let headers = 0;
  /** Where the header being read starts, or `-1` outside a header. */
  let headerStart = -1;
  /** The end of the base64 in the last header word that started with some. */
  let lastInValue: number | null = null;
  for (;;) {
    KEY_SEPARATOR.lastIndex = pos;
    const separator = KEY_SEPARATOR.exec(text)?.[0] ?? "";
    const at = pos + separator.length;
    KEY_WORD.lastIndex = at;
    const word = KEY_WORD.exec(text)?.[0];
    if (word === undefined) break;
    if (LINE_BREAK.test(separator)) headerStart = -1;
    const run = BASE64_RUN.exec(word)?.[0];
    // In a header's value, only a whole base64 word starts the key's body;
    // one that ends in punctuation, such as `0123456789ABCDEF0123,`, is
    // part of the value.
    const inValue = headerStart >= 0 && run !== undefined && run.length < word.length;
    // Such a word can also be a flattened key's only body word, ending in a
    // quote, so the scan redacts through it when it finds no other body.
    if (inValue) lastInValue = at + run.length;
    if (run !== undefined && !inValue) {
      end = at + run.length;
      if (run.length < word.length) break;
      headerStart = -1;
    } else if (end === null && headers < MAX_KEY_HEADERS && HEADER_NAME.test(word)) {
      headers++;
      headerStart = at;
    } else if (
      headerStart >= 0 &&
      !word.startsWith("-----") &&
      at + word.length - headerStart <= MAX_HEADER_CHARS
    ) {
      // Another word of the header's value. An armor line, such as the next
      // BEGIN line, is never part of one.
    } else {
      break;
    }
    pos = at + word.length;
  }
  return end ?? lastInValue;
}

/**
 * Replaces each private key in `text`: the whole block from BEGIN to END,
 * or a cut-off key's headers and base64 (see `cutOffKeyEnd`). Finds each
 * key's END line with one forward search, so many BEGIN lines without one
 * cost one pass.
 */
function redactPrivateKeys(text: string): string {
  let out = "";
  let last = 0;
  /** The first END line at or after the last search, `null` when there is none, or `undefined` before the first search. */
  let nextEnd: RegExpExecArray | null | undefined;
  KEY_BEGIN.lastIndex = 0;
  for (let begin = KEY_BEGIN.exec(text); begin !== null; begin = KEY_BEGIN.exec(text)) {
    const after = begin.index + begin[0].length;
    if (nextEnd === undefined || (nextEnd !== null && nextEnd.index < after)) {
      KEY_END.lastIndex = after;
      nextEnd = KEY_END.exec(text);
    }
    const stop = nextEnd ? nextEnd.index + nextEnd[0].length : cutOffKeyEnd(text, after);
    if (stop === null) continue;
    out += `${text.slice(last, begin.index)}[redacted private key]`;
    last = stop;
    KEY_BEGIN.lastIndex = stop;
  }
  return out + text.slice(last);
}

/**
 * Replaces each credential in `text` that has a recognizable form with a
 * marker that names its kind, such as `[redacted GitHub token]`. Running it
 * twice gives the same text.
 */
export function redactSecretText(text: string): string {
  let out = redactPrivateKeys(text);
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
