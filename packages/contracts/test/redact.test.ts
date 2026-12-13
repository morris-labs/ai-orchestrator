// The code-side guard that keeps a credential that a reviewer or a disprover
// copied into a finding out of the run folder, the exports, and pull request
// comments. The sample values are synthetic and built at run time, so that no
// secret scanner flags this file.
import { describe, expect, it } from "vitest";
import { redactSecretText, redactSecrets } from "../src/redact.js";

const github = `ghp_${"A1b2C3d4E5".repeat(4)}`;
const fineGrained = `github_pat_${"11ABCDEFG0".repeat(3)}_${"x".repeat(40)}`;
const aws = `AKIA${"ABCDEFGHIJKLMNOP"}`;
const slack = `xoxb-${"1234567890"}-${"abcdefghijABCDEFGHIJ"}`;
const stripe = `sk_live_${"a1B2c3D4e5F6g7H8"}`;
const google = `AIza${"Sy".repeat(17)}A`;
const anthropic = `sk-ant-${"api03-"}${"Zz9".repeat(10)}`;
const jwt = `eyJ${"hbGciOiJIUzI1NiJ9"}.eyJ${"zdWIiOiIxMjM0NTY3ODkwIn0"}.${"SflKxwRJSMeKKF2QT4fwpM"}`;
const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
const pem = `-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n${pemBody}\n-----END RSA PRIVATE KEY-----`;

describe("redactSecretText", () => {
  it.each([
    ["a GitHub token", github, "[redacted GitHub token]"],
    ["a fine-grained GitHub token", fineGrained, "[redacted GitHub token]"],
    ["an AWS access key ID", aws, "[redacted AWS access key]"],
    ["a Slack token", slack, "[redacted Slack token]"],
    ["a Stripe key", stripe, "[redacted Stripe key]"],
    ["a Google API key", google, "[redacted Google API key]"],
    ["an API key with an sk- prefix", anthropic, "[redacted API key]"],
    ["a JSON web token", jwt, "[redacted JSON web token]"],
    ["a private key", pem, "[redacted private key]"],
  ])("replaces %s with the kind of value", (_name, value, marker) => {
    const text = `The file src/config.ts line 3 holds ${value} in plain text.`;
    expect(redactSecretText(text)).toBe(
      `The file src/config.ts line 3 holds ${marker} in plain text.`,
    );
  });

  it("keeps the name of an assigned secret and drops its quoted value", () => {
    expect(redactSecretText('const DB_PASSWORD = "hunter2-prod-9";')).toBe(
      'const DB_PASSWORD = "[redacted]";',
    );
    expect(redactSecretText("api_key: 'Q7rT9vX2pL5m'")).toBe("api_key: '[redacted]'");
  });

  it("keeps the user of a URL and drops its password", () => {
    expect(redactSecretText("postgres://app:s3cr3tpass@db.example.com/app")).toBe(
      "postgres://app:[redacted]@db.example.com/app",
    );
  });

  it.each([
    [
      "no user",
      "redis://:s3cr3tpass@cache.example.com:6379",
      "redis://:[redacted]@cache.example.com:6379",
    ],
    [
      "a raw @",
      "postgres://app:p@ssw0rd@db.example.com/app",
      "postgres://app:[redacted]@db.example.com/app",
    ],
    [
      "a /",
      "postgres://app:pa/ss/w0rd@db.example.com/app",
      "postgres://app:[redacted]@db.example.com/app",
    ],
  ])("drops a URL password with %s", (_name, text, expected) => {
    expect(redactSecretText(`Connects with ${text} at startup.`)).toBe(
      `Connects with ${expected} at startup.`,
    );
  });

  it("keeps a URL port and a path that holds an @", () => {
    const text =
      "Fetches https://registry.example.com:443/@scope/name and https://example.com:8080?q=a@b.";
    expect(redactSecretText(text)).toBe(text);
  });

  it.each([
    [
      "a PGP private key block",
      `-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: Example 1\n\n${pemBody}\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----`,
    ],
    [
      "a cut-off key with escaped line breaks",
      `-----BEGIN PRIVATE KEY-----\\n${pemBody}\\n${pemBody}`,
    ],
    [
      "a cut-off encrypted key with header lines",
      `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${pemBody}\n${pemBody}`,
    ],
    [
      "a cut-off encrypted key flattened onto one line",
      `-----BEGIN RSA PRIVATE KEY----- Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,0123456789ABCDEF ${pemBody} ${pemBody}`,
    ],
    [
      "a cut-off PGP key with a header that holds spaces",
      `-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: Example v2 build 7\n\n${pemBody}\n${pemBody}`,
    ],
  ])("replaces %s", (_name, value) => {
    expect(redactSecretText(`Found ${value}`)).toBe("Found [redacted private key]");
  });

  it.each([
    ["a space", 'password = "correct horse battery"', 'password = "[redacted]"'],
    ["the other quote", `secret: "it's-a-secret-value"`, 'secret: "[redacted]"'],
    ["an escaped quote", 'token = "abc\\"defghij"', 'token = "[redacted]"'],
    ["a trailing backslash", 'password = "C:\\keys\\"', 'password = "[redacted]"'],
  ])("drops an assigned value that holds %s", (_name, text, expected) => {
    expect(redactSecretText(text)).toBe(expected);
  });

  it.each([
    ["Go's :=", 'apiToken := "Q7rT9vX2pL5m"', 'apiToken := "[redacted]"'],
    ["a hash arrow", '"client_secret" => "Q7rT9vX2pL5m"', '"client_secret" => "[redacted]"'],
    ["a type annotation", 'db_password: str = "Q7rT9vX2pL5m"', 'db_password: str = "[redacted]"'],
    [
      "escaped JSON quotes",
      '{\\"password\\": \\"Q7rT9vX2pL5m\\"}',
      '{\\"password\\": \\"[redacted]\\"}',
    ],
  ])("drops a value assigned with %s", (_name, text, expected) => {
    expect(redactSecretText(text)).toBe(expected);
  });

  it.each(['"', "`", ",", ".", "}"])("ends a cut-off key at a trailing %s", (mark) => {
    expect(redactSecretText(`key: "-----BEGIN PRIVATE KEY-----\\n${pemBody}${mark} next`)).toBe(
      `key: "[redacted private key]${mark} next`,
    );
  });

  it("reads a cut-off key's long header value", () => {
    const header = `Comment: ${"a long note ".repeat(20)}`;
    expect(redactSecretText(`-----BEGIN PGP PRIVATE KEY BLOCK-----\n${header}\n\n${pemBody}`)).toBe(
      "[redacted private key]",
    );
  });

  it("reads a header word that starts with base64 and ends in punctuation", () => {
    const header = "Comment: abcdefghijklmnopqrstuvwx, kept with the key";
    expect(
      redactSecretText(`-----BEGIN PGP PRIVATE KEY BLOCK----- ${header} ${pemBody} ${pemBody}`),
    ).toBe("[redacted private key]");
  });

  it("redacts a flattened key whose only body word ends in a quote", () => {
    expect(
      redactSecretText(
        `"-----BEGIN RSA PRIVATE KEY----- Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,0123 ${pemBody}" next`,
      ),
    ).toBe('"[redacted private key]" next');
  });

  it("keeps the text after a cut-off key and a BEGIN line with no key", () => {
    expect(redactSecretText(`-----BEGIN PRIVATE KEY-----\n${pemBody} ends here.`)).toBe(
      "[redacted private key] ends here.",
    );
    const bare = "The parser looks for -----BEGIN PRIVATE KEY----- and stops.";
    expect(redactSecretText(bare)).toBe(bare);
  });

  it.each([
    ["many BEGIN lines", "-----BEGIN PRIVATE KEY----- a: ".repeat(5000)],
    ["a long run of capitals", `-----BEGIN ${"A ".repeat(10000)}`],
    ["header-like text", `-----BEGIN PRIVATE KEY-----\n${"a: ".repeat(5000)}!`],
    ["short base64 runs", `-----BEGIN PRIVATE KEY-----\n${"AAAAAAAAAAAAAAA ".repeat(5000)}!`],
    ["long base64 runs", `-----BEGIN PRIVATE KEY-----\n${"A".repeat(20000)}!`],
    ["an unclosed assignment", `password = "${"\\a".repeat(5000)}`],
    ["a URL with many colons", `redis://:${":@".repeat(5000)}`],
  ])("finishes quickly on %s", (_name, text) => {
    const start = performance.now();
    redactSecretText(text);
    // Catastrophic backtracking takes minutes on these inputs; a slow
    // runner takes well under a second.
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("leaves ordinary review text alone", () => {
    const text =
      'The handler reads `token = req.headers.authorization` and compares it with `password: "string"` at line 40; see https://example.com/docs.';
    expect(redactSecretText(text)).toBe(text);
  });

  it("gives the same text when it runs twice", () => {
    const once = redactSecretText(
      `key ${github}, password = "hunter2 prod 9", {\\"token\\": \\"Q7rT9vX2pL5m\\"} and redis://:p@ss/w@cache.example.com`,
    );
    expect(redactSecretText(once)).toBe(once);
  });
});

describe("redactSecrets", () => {
  it("redacts every string of a nested value and keeps its shape", () => {
    const finding = {
      id: "F-0001",
      title: `Token ${github} in config`,
      lines: [1, 2],
      history: [{ evidence: `The script printed ${aws}.`, round: 1 }],
      verdict: "confirmed",
    };
    expect(redactSecrets(finding)).toEqual({
      id: "F-0001",
      title: "Token [redacted GitHub token] in config",
      lines: [1, 2],
      history: [{ evidence: "The script printed [redacted AWS access key].", round: 1 }],
      verdict: "confirmed",
    });
  });

  it("returns the same object when nothing needs redacting", () => {
    const finding = { title: "Empty cart totals NaN", history: [] };
    expect(redactSecrets(finding)).toBe(finding);
  });
});
