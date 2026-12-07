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

  it("leaves ordinary review text alone", () => {
    const text =
      'The handler reads `token = req.headers.authorization` and compares it with `password: "string"` at line 40; see https://example.com/docs.';
    expect(redactSecretText(text)).toBe(text);
  });

  it("gives the same text when it runs twice", () => {
    const once = redactSecretText(`key ${github} and password = "hunter2-prod-9"`);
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
