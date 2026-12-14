// The formatting-only check that lets a Developer reformat a locked test.
import { describe, expect, it } from "vitest";
import { formattingOnly, jsxText } from "../../src/build/format-only.js";

const LOCKED = [
  "it('reports balances', () => {",
  "  expect(balances).toEqual([",
  "    { memberId: ana, name: 'Ana', paid: 5000, sent: 0, net: 2500 },",
  "  ]);",
  "});",
  "",
].join("\n");

/** `LOCKED` as Prettier lays it out: wrapped, double quotes, and trailing commas. */
const PRETTIER = [
  'it("reports balances", () => {',
  "  expect(balances).toEqual([",
  "    {",
  "      memberId: ana,",
  '      name: "Ana",',
  "      paid: 5000,",
  "      sent: 0,",
  "      net: 2500,",
  "    },",
  "  ]);",
  "});",
  "",
].join("\n");

describe("formattingOnly", () => {
  it("accepts a change of whitespace, line breaks, trailing commas, and quote style", () => {
    expect(formattingOnly("test/a.test.ts", LOCKED, PRETTIER)).toBe(true);
    expect(formattingOnly("test/a.test.ts", LOCKED, LOCKED)).toBe(true);
  });

  it("accepts Prettier wrapping a long object literal in an array", () => {
    const long = [
      "x = {",
      "      balances: [",
      '        { memberId: ana, name: "Ana", paid: 5000, owed: 2500, sent: 0, received: 0, net: 2500 },',
      "      ],",
      "}",
    ].join("\n");
    const wrapped = [
      "x = {",
      "      balances: [",
      "        {",
      "          memberId: ana,",
      '          name: "Ana",',
      "          paid: 5000,",
      "          owed: 2500,",
      "          sent: 0,",
      "          received: 0,",
      "          net: 2500,",
      "        },",
      "      ],",
      "};",
    ].join("\n");
    expect(formattingOnly("packages/api/test/server.test.ts", long, wrapped)).toBe(true);
  });

  it("accepts the other changes Prettier makes to JavaScript and TypeScript", () => {
    // Semicolons, arrow parameter parentheses, and quoted property names.
    expect(
      formattingOnly(
        "a.ts",
        "const f = x => ({ 'a': x })\nf(1)\n",
        "const f = (x) => ({ a: x });\nf(1);\n",
      ),
    ).toBe(true);
    // Type member separators and a leading `|`.
    expect(
      formattingOnly(
        "a.ts",
        "type T = { a: 1, b: 2 }\ntype U = 'a' | 'b'\n",
        'type T = { a: 1; b: 2 };\ntype U =\n  | "a"\n  | "b";\n',
      ),
    ).toBe(true);
    // Number forms, escapes that a quote swap removes, and a reindented comment.
    expect(
      formattingOnly(
        "a.ts",
        "x = [.5, 0XAB, 'it\\'s']\n  /* one\n     two */\n",
        'x = [0.5, 0xab, "it\'s"];\n/* one\n   two */\n',
      ),
    ).toBe(true);
  });

  it("accepts JSX rewrapped in parentheses and across lines", () => {
    const before = "const a = <p className='x'>Hello there <b>you</b></p>\n";
    const after = [
      "const a = (",
      '  <p className="x">',
      "    Hello there <b>you</b>",
      "  </p>",
      ");",
      "",
    ].join("\n");
    expect(formattingOnly("a.tsx", before, after)).toBe(true);
  });

  it("refuses a change to a value, a field, or the text of a string", () => {
    expect(formattingOnly("test/a.test.ts", LOCKED, PRETTIER.replace("2500", "2501"))).toBe(false);
    expect(formattingOnly("test/a.test.ts", LOCKED, PRETTIER.replace("      sent: 0,\n", ""))).toBe(
      false,
    );
    expect(formattingOnly("test/a.test.ts", LOCKED, PRETTIER.replace('"Ana"', '"A na"'))).toBe(
      false,
    );
  });

  it("keeps whitespace that separates words or operators", () => {
    expect(formattingOnly("a.ts", "return x;", "returnx;")).toBe(false);
    expect(formattingOnly("a.ts", "a - -b;", "a--b;")).toBe(false);
    expect(formattingOnly("a.ts", "f(a,b)", "f(\n  a,\n  b,\n)")).toBe(true);
  });

  it("keeps a comma that isn't trailing, the text of a template literal, and a directive", () => {
    expect(formattingOnly("a.ts", "f(a, b)", "f(a b)")).toBe(false);
    expect(formattingOnly("a.ts", "x = [a,,]", "x = [a,]")).toBe(false);
    expect(formattingOnly("a.ts", "`a b`", "`a  b`")).toBe(false);
    expect(formattingOnly("a.ts", "'use strict'", '"use\\x20strict"')).toBe(false);
  });

  it("refuses an assertion moved into a comment", () => {
    const before = "expect(a).toBe(1);\nexpect(b).toBe(2);\n";
    expect(formattingOnly("a.test.ts", before, "expect(a).toBe(1);\n// expect(b).toBe(2);\n")).toBe(
      false,
    );
    expect(formattingOnly("a.test.ts", before, "expect(a).toBe(1); // expect(b).toBe(2);\n")).toBe(
      false,
    );
    expect(formattingOnly("a.test.ts", "// note\nx();\n", "// note x();\n")).toBe(false);
    expect(formattingOnly("a.test.ts", "// note\nx();\n", "// notes\nx();\n")).toBe(false);
  });

  it("refuses a line break that changes how a statement ends", () => {
    expect(formattingOnly("a.ts", "function f() { return x }", "function f() { return\nx }")).toBe(
      false,
    );
    expect(formattingOnly("a.ts", "a;\n(b)", "a\n(b)")).toBe(false);
  });

  it("refuses a change inside a regular expression", () => {
    expect(formattingOnly("a.ts", "x = /a b/;", "x = /a  b/;")).toBe(false);
    expect(formattingOnly("a.ts", "x = /[,]/;", "x = /[]/;")).toBe(false);
    expect(formattingOnly("a.ts", "x = /'a'/;", 'x = /"a"/;')).toBe(false);
  });

  it("refuses a change to a string after a quote in a regular expression or a comment", () => {
    expect(formattingOnly("a.ts", "/'/.test(s); x = ' a';", "/'/.test(s); x = '  a';")).toBe(false);
    expect(formattingOnly("a.ts", "// don't\nx = 'a';", "// don't\nx = 'b';")).toBe(false);
    expect(formattingOnly("a.ts", "// a `b\nx = 'a';", "// a `b\nx = 'b';")).toBe(false);
  });

  it("refuses a change to the whitespace in a string that continues onto the next line", () => {
    expect(formattingOnly("a.ts", "x = 'a\\\n  b';", "x = 'a\\\n b';")).toBe(false);
  });

  it("refuses a change to JSX text as JSX reads it", () => {
    expect(formattingOnly("a.tsx", "x = <p>a  b</p>;", "x = <p>a b</p>;")).toBe(false);
    expect(formattingOnly("a.tsx", "x = <p>'a'</p>;", 'x = <p>"a"</p>;')).toBe(false);
  });

  it("refuses a change to a shebang line, and keeps one through a format", () => {
    const node = "#!/usr/bin/env node\nconst a = 1;\n";
    const bun = "#!/usr/bin/env bun\nconst a = 1;\n";
    const formatted = "#!/usr/bin/env node\n\nconst a = 1\n";
    const dropped = "const a = 1;\n";

    expect(formattingOnly("test/run.test.mjs", node, bun)).toBe(false);
    expect(formattingOnly("test/run.test.mjs", node, dropped)).toBe(false);
    expect(formattingOnly("test/run.test.mjs", node, formatted)).toBe(true);
  });

  it("refuses a file that doesn't parse", () => {
    expect(formattingOnly("a.ts", "f(", "f( ")).toBe(false);
  });

  it("accepts only trailing whitespace changes in another language", () => {
    expect(formattingOnly("a_test.go", "x := 1  \ny := 2\n", "x := 1\ny := 2\n\n")).toBe(true);
    expect(formattingOnly("a_test.go", "x := 1\n", "x  := 1\n")).toBe(false);
    expect(formattingOnly("a_test.go", "x := `a  \n`\n", "x := `a\n`\n")).toBe(false);
    expect(formattingOnly("a_test.c", "#define A 1 \\ \n", "#define A 1 \\\n")).toBe(false);
  });

  it("refuses a quote swap where quotes change meaning", () => {
    expect(formattingOnly("a_test.php", "$a = '$x';\n", '$a = "$x";\n')).toBe(false);
    expect(formattingOnly("a_test.sh", "echo '$x'\n", 'echo "$x"\n')).toBe(false);
  });

  it("refuses any change to a file whose indentation or trailing spaces carry meaning", () => {
    expect(formattingOnly("test/test_a.py", "x = [1, 2]\n", "x = [\n    1,\n    2,\n]\n")).toBe(
      false,
    );
    expect(formattingOnly("test/test_a.py", "x = (1,)\n", "x = (1)\n")).toBe(false);
    expect(formattingOnly("test/test_a.py", 'x = """a  \n"""\n', 'x = """a\n"""\n')).toBe(false);
    expect(formattingOnly("test/a.yaml", "a: 1\n", "a:  1\n")).toBe(false);
    expect(formattingOnly("test/expected.md", "a  \nb\n", "a\nb\n")).toBe(false);
  });
});

describe("jsxText", () => {
  it("reads JSX text as a JSX compiler does", () => {
    expect(jsxText("\n    Hello there\n    ")).toBe("Hello there");
    expect(jsxText("Hello\n   there ")).toBe("Hello there ");
    expect(jsxText(" a  b ")).toBe(" a  b ");
    expect(jsxText("\n  \n")).toBe("");
  });
});
