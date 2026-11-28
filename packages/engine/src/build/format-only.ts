// The formatting-only check: proof that a change to a locked test changes
// only how the file is laid out, not what it says. A formatter such as
// Prettier, Black, or gofmt rewraps lines, reindents, adds or drops trailing
// commas, and swaps quote styles. The check compares both versions as token
// lists that ignore exactly those differences, so a Developer can run the
// project's formatter on a locked test without failing the test lock.
//
// The comparison is deliberately strict: anything it can't prove is a
// formatting change counts as a real change.
//
// - Whitespace between tokens doesn't count, except between two word
//   characters or two operator characters, where it separates tokens
//   (`return x`, `a - -b`).
// - A comma right before a closing bracket doesn't count.
// - A single- or double-quoted string on one line counts by its text when it
//   holds no quote or backslash, so `'a'` and `"a"` are the same.
// - Template literals, and every other character, count as they are.
//
// Files in languages where indentation carries meaning, such as Python and
// YAML, never pass: reindenting one can change what it does.

/** Files whose indentation carries meaning: no change to one is formatting-only. */
const INDENTATION_MATTERS =
  /(?:\.(?:py|pyi|pyw|ya?ml|coffee|nim|hs|lhs|fs|fsi|fsx|sass|styl|pug|jade|haml|slim|mk)|(?:^|\/)(?:GNU)?[Mm]akefile)$/;

const WORD = /[\p{L}\p{N}_$]/u;
const OPERATOR = /[-+*/%&|^<>=!~?:.]/;
const CLOSERS = new Set([")", "]", "}"]);

/** The end of the string literal that starts at `start`, or -1 when it isn't one. */
function stringEnd(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\\") {
      i += 1;
      continue;
    }
    if (c === quote) return i + 1;
    // Only a template literal spans lines; an unclosed quote, such as an
    // apostrophe in a comment, is one character.
    if (c === "\n" && quote !== "`") return -1;
  }
  return -1;
}

/** A string literal as the comparison counts it. */
function stringToken(literal: string): string {
  if (literal.startsWith("`")) return literal;
  const body = literal.slice(1, -1);
  return /["'\\]/.test(body) ? literal : `"${body}"`;
}

/** True when whitespace between characters `a` and `b` separates two tokens. */
function separates(a: string, b: string): boolean {
  return (WORD.test(a) && WORD.test(b)) || (OPERATOR.test(a) && OPERATOR.test(b));
}

/** The file's tokens, as the formatting-only comparison counts them. */
export function formatTokens(text: string): string[] {
  const raw: string[] = [];
  let gap = false;
  const push = (token: string) => {
    const last = raw.at(-1);
    if (gap && last !== undefined && separates(last.at(-1) ?? "", token[0] ?? "")) raw.push(" ");
    raw.push(token);
    gap = false;
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (/\s/.test(c)) {
      gap = true;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const end = stringEnd(text, i);
      if (end > 0) {
        push(stringToken(text.slice(i, end)));
        i = end;
        continue;
      }
    }
    push(c);
    i += 1;
  }
  // Drop trailing commas: a comma whose next token closes a bracket.
  const tokens: string[] = [];
  for (let j = 0; j < raw.length; j += 1) {
    if (raw[j] === ",") {
      let k = j + 1;
      while (raw[k] === " ") k += 1;
      if (CLOSERS.has(raw[k] ?? "")) continue;
    }
    tokens.push(raw[j] ?? "");
  }
  return tokens;
}

/**
 * True when `after` differs from `before` only in formatting, as the module
 * comment defines it. A file whose indentation carries meaning passes only
 * when it didn't change.
 */
export function formattingOnly(path: string, before: string, after: string): boolean {
  if (before === after) return true;
  if (INDENTATION_MATTERS.test(path)) return false;
  const a = formatTokens(before);
  const b = formatTokens(after);
  return a.length === b.length && a.every((token, i) => token === b[i]);
}
