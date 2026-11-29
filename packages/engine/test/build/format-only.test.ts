// The formatting-only check that lets a Developer reformat a locked test.
import { describe, expect, it } from "vitest";
import { formattingOnly } from "../../src/build/format-only.js";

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
      "      balances: [",
      '        { memberId: ana, name: "Ana", paid: 5000, owed: 2500, sent: 0, received: 0, net: 2500 },',
      "      ],",
    ].join("\n");
    const wrapped = [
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
    ].join("\n");
    expect(formattingOnly("packages/api/test/server.test.ts", long, wrapped)).toBe(true);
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

  it("keeps a comma that isn't trailing, and the text of a template literal", () => {
    expect(formattingOnly("a.ts", "f(a, b)", "f(a b)")).toBe(false);
    expect(formattingOnly("a.ts", "`a b`", "`a  b`")).toBe(false);
    expect(formattingOnly("a.ts", "'it\\'s'", '"it\'s"')).toBe(false);
  });

  it("refuses any change to a file whose indentation carries meaning", () => {
    expect(formattingOnly("test/test_a.py", "x = [1, 2]\n", "x = [\n    1,\n    2,\n]\n")).toBe(
      false,
    );
    expect(formattingOnly("test/a.yaml", "a: 1\n", "a:  1\n")).toBe(false);
  });
});
