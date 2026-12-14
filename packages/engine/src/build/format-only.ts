// The formatting-only check: proof that a change to a locked test changes
// only how the file is laid out, not what it says. The project's lint can
// demand a layout that the locked bytes don't have, so a Developer can run the
// project's formatter on a locked test without failing the test lock.
//
// The check refuses whatever it can't prove is formatting, and a refused
// change goes to the owner as a change to a locked test.
//
// - A JavaScript or TypeScript file passes when both versions parse without
//   errors to the same syntax tree. The comparison ignores whitespace and
//   line breaks outside literals, semicolons that end a statement or a type
//   member, trailing commas, a leading `|` or `&` in a union or intersection
//   type, parentheses around a lone arrow function parameter or around JSX,
//   and quotes around a string or a property name that doesn't need them. It
//   compares the value of each string and number, the text of each regular
//   expression and template literal, JSX text as a JSX compiler reads it, and
//   the text of each comment, with each comment line trimmed.
// - In another text file, only trailing whitespace on a line and blank lines
//   at the end of the file can change, except after a backslash. A file that can hold a multi-line
//   string, a document whose trailing spaces can carry meaning, and a file
//   whose indentation carries meaning pass only when they didn't change.
import ts from "typescript";

/** The parse mode for each JavaScript and TypeScript file extension. */
const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
  ts: ts.ScriptKind.TS,
  mts: ts.ScriptKind.TS,
  cts: ts.ScriptKind.TS,
  tsx: ts.ScriptKind.TSX,
  js: ts.ScriptKind.JS,
  mjs: ts.ScriptKind.JS,
  cjs: ts.ScriptKind.JS,
  jsx: ts.ScriptKind.JSX,
};

/** Files where any change can change meaning: indentation or trailing spaces count. */
const ANY_CHANGE_COUNTS =
  /(?:\.(?:py|pyi|pyw|ya?ml|coffee|nim|hs|lhs|fs|fsi|fsx|sass|styl|pug|jade|haml|slim|mk|md|markdown|txt|snap|diff|patch|csv|tsv)|(?:^|\/)(?:GNU)?[Mm]akefile)$/;

/** Delimiters of a string or heredoc that can span lines, whose trailing spaces count. */
const MULTI_LINE_STRING = /"""|'''|`|<<|\[\[|\b[rR]#*"/;

/** Property-like nodes whose name can be an identifier or a string with the same meaning. */
const NAMED = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.EnumMember,
]);

/** Type members, whose `;` or `,` separator is a matter of layout. */
const TYPE_MEMBERS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.IndexSignature,
  ts.SyntaxKind.CallSignature,
  ts.SyntaxKind.ConstructSignature,
]);

const JSX_ROOTS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.JsxElement,
  ts.SyntaxKind.JsxSelfClosingElement,
  ts.SyntaxKind.JsxFragment,
]);

/** The script kind for `path`, or undefined when it isn't JavaScript or TypeScript. */
function scriptKind(path: string): ts.ScriptKind | undefined {
  const dot = path.lastIndexOf(".");
  return dot < 0 || dot < path.lastIndexOf("/") ? undefined : SCRIPT_KINDS[path.slice(dot + 1)];
}

/**
 * JSX text as a JSX compiler reads it: each line trimmed except at the outer
 * ends, blank lines dropped, and lines joined with one space.
 */
export function jsxText(text: string): string {
  const lines = text.split(/\r\n|\n|\r/);
  let lastNonBlank = -1;
  lines.forEach((line, i) => {
    if (/[^ \t]/.test(line)) lastNonBlank = i;
  });
  let out = "";
  lines.forEach((line, i) => {
    let trimmed = line.replace(/\t/g, " ");
    if (i > 0) trimmed = trimmed.replace(/^ +/, "");
    if (i < lines.length - 1) trimmed = trimmed.replace(/ +$/, "");
    if (trimmed === "") return;
    out += i === lastNonBlank ? trimmed : `${trimmed} `;
  });
  return out;
}

/** A comment as the comparison counts it: each line trimmed. */
function commentToken(text: string): string {
  return `//${text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join("\n")}`;
}

/** True when `node` is the last of `siblings`. */
function isLast(node: ts.Node, siblings: readonly ts.Node[]): boolean {
  return siblings.at(-1) === node;
}

/** True when the comparison skips token `node`, a child of `parent`, as layout. */
function isLayoutToken(node: ts.Node, parent: ts.Node, siblings: readonly ts.Node[]): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.SemicolonToken:
      return isLast(node, siblings);
    case ts.SyntaxKind.CommaToken:
      return (
        isLast(node, siblings) &&
        (parent.kind === ts.SyntaxKind.SyntaxList || TYPE_MEMBERS.has(parent.kind))
      );
    case ts.SyntaxKind.BarToken:
    case ts.SyntaxKind.AmpersandToken:
      return (
        siblings[0] === node &&
        parent.kind === ts.SyntaxKind.SyntaxList &&
        (parent.parent?.kind === ts.SyntaxKind.UnionType ||
          parent.parent?.kind === ts.SyntaxKind.IntersectionType)
      );
    case ts.SyntaxKind.OpenParenToken:
    case ts.SyntaxKind.CloseParenToken:
      return (
        (parent.kind === ts.SyntaxKind.ArrowFunction &&
          isLoneParameter(parent as ts.ArrowFunction)) ||
        (parent.kind === ts.SyntaxKind.ParenthesizedExpression &&
          JSX_ROOTS.has((parent as ts.ParenthesizedExpression).expression.kind))
      );
    default:
      return false;
  }
}

/** True when an arrow function's one parameter can stand without parentheses. */
function isLoneParameter(arrow: ts.ArrowFunction): boolean {
  const [only] = arrow.parameters;
  return (
    arrow.parameters.length === 1 &&
    only !== undefined &&
    ts.isIdentifier(only.name) &&
    !only.type &&
    !only.initializer &&
    !only.dotDotDotToken &&
    !only.questionToken &&
    !arrow.typeParameters &&
    !arrow.type
  );
}

/** The leaf as the comparison counts it, or undefined when it doesn't count. */
function leafToken(
  file: ts.SourceFile,
  node: ts.Node,
  parent: ts.Node | undefined,
): string | undefined {
  const kind = node.kind;
  if (ts.isJsxText(node)) {
    const text = jsxText(node.text);
    return text === "" ? undefined : `${kind}:${text}`;
  }
  if (
    parent !== undefined &&
    NAMED.has(parent.kind) &&
    (parent as ts.NamedDeclaration).name === node &&
    (ts.isIdentifier(node) || ts.isStringLiteral(node))
  ) {
    return `name:${node.text}`;
  }
  if (ts.isTemplateLiteralToken(node)) return `${kind}:${node.rawText ?? node.text}`;
  // A directive such as "use strict" counts by its exact text: an escape
  // inside one makes it an ordinary string.
  if (ts.isStringLiteral(node) && parent?.kind === ts.SyntaxKind.ExpressionStatement) {
    return `${kind}:${node.getText(file).slice(1, -1)}`;
  }
  if (
    ts.isIdentifier(node) ||
    ts.isPrivateIdentifier(node) ||
    ts.isStringLiteral(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isRegularExpressionLiteral(node)
  ) {
    return `${kind}:${node.text}`;
  }
  return String(kind);
}

/** The parse errors of `file`, from the parser's own record. */
function parseErrors(file: ts.SourceFile): number | undefined {
  const errors = (file as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  return errors?.length;
}

/**
 * The syntax tree of a JavaScript or TypeScript file as a token list that the
 * comparison counts, or null when the file has a parse error.
 */
export function syntaxTokens(path: string, text: string, kind: ts.ScriptKind): string[] | null {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  if (parseErrors(file) !== 0) return null;
  // The parser reads a shebang as trivia, and no comment range covers it,
  // yet it chooses the interpreter, so it counts word for word.
  const shebang = ts.getShebang(text);
  const out: string[] = shebang === undefined ? [] : [`shebang:${shebang.trimEnd()}`];
  const comments = (pos: number) => {
    for (const range of ts.getLeadingCommentRanges(text, pos) ?? []) {
      out.push(commentToken(text.slice(range.pos, range.end)));
    }
  };
  const visit = (node: ts.Node, parent: ts.Node | undefined, siblings: readonly ts.Node[]) => {
    // A JSDoc comment is trivia, which `comments` counts; skip its parsed form.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
      return;
    }
    const children = node.getChildren(file);
    if (children.length === 0) {
      // JSX text holds no comments, though it can start with `//`.
      if (!ts.isJsxText(node)) comments(node.pos);
      if (parent !== undefined && isLayoutToken(node, parent, siblings)) return;
      const token = leafToken(file, node, parent);
      if (token !== undefined) out.push(token);
      return;
    }
    const unwrap =
      node.kind === ts.SyntaxKind.ParenthesizedExpression &&
      JSX_ROOTS.has((node as ts.ParenthesizedExpression).expression.kind);
    if (!unwrap) out.push(`(${node.kind}`);
    for (const child of children) visit(child, node, children);
    if (!unwrap) out.push(")");
  };
  visit(file, undefined, []);
  return out;
}

/** True when two token lists are the same. */
function sameTokens(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((token, i) => token === b[i]);
}

/** The lines of `text`, without the blank lines at its end. */
function lines(text: string): string[] {
  const all = text.split("\n");
  while (all.length > 0 && (all.at(-1) ?? "").trim() === "") all.pop();
  return all;
}

/**
 * True when `after` differs from `before` only in trailing whitespace on a
 * line and blank lines at the end. Trailing whitespace after a backslash can
 * decide whether the line continues, so a change there counts.
 */
function trailingWhitespaceOnly(before: string, after: string): boolean {
  const a = lines(before);
  const b = lines(after);
  return (
    a.length === b.length &&
    a.every((line, i) => {
      const other = b[i] ?? "";
      if (line === other) return true;
      const trimmed = line.trimEnd();
      return trimmed === other.trimEnd() && !trimmed.endsWith("\\");
    })
  );
}

/**
 * True when `after` differs from `before` only in formatting, as the module
 * comment defines it.
 */
export function formattingOnly(path: string, before: string, after: string): boolean {
  if (before === after) return true;
  const kind = scriptKind(path);
  if (kind !== undefined) {
    const a = syntaxTokens(path, before, kind);
    const b = syntaxTokens(path, after, kind);
    return a !== null && b !== null && sameTokens(a, b);
  }
  if (ANY_CHANGE_COUNTS.test(path)) return false;
  if (MULTI_LINE_STRING.test(before) || MULTI_LINE_STRING.test(after)) return false;
  return trailingWhitespaceOnly(before, after);
}
