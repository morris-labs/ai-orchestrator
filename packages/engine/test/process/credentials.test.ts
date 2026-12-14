import { afterEach, describe, expect, it } from "vitest";
import { runProcess } from "../../src/adapters/process.js";
import {
  credentialNamed,
  credentialsFor,
  setCredentialSource,
} from "../../src/process/credentials.js";
import { childEnv, isWithheld, wantsCredential } from "../../src/process/env.js";
import { BrokerClient } from "../../src/secrets/broker-client.js";
import { startFakeBroker, type FakeBroker } from "../secrets/fake-broker.js";

const VALUES = {
  ANTHROPIC_API_KEY: "SYNTHETIC_anthropic",
  OPENAI_API_KEY: "SYNTHETIC_openai",
  GH_TOKEN: "SYNTHETIC_gh",
  DATABASE_URL: "SYNTHETIC_db",
};

const brokers: FakeBroker[] = [];
afterEach(async () => {
  setCredentialSource(null);
  for (const b of brokers.splice(0)) await b.close();
});

async function useBroker(fail?: Parameters<typeof startFakeBroker>[1]) {
  const b = await startFakeBroker(VALUES, fail);
  brokers.push(b);
  const warnings: string[] = [];
  setCredentialSource(new BrokerClient({ socketPath: b.socketPath }), (m, f) =>
    warnings.push(`${m} ${JSON.stringify(f)}`),
  );
  return { b, warnings };
}

describe("wantsCredential", () => {
  it("matches each profile's sign-in names only", () => {
    expect(wantsCredential("ANTHROPIC_API_KEY", "vendor:claude")).toBe(true);
    expect(wantsCredential("OPENAI_API_KEY", "vendor:claude")).toBe(false);
    expect(wantsCredential("GH_TOKEN", "github")).toBe(true);
    expect(wantsCredential("GH_TOKEN", "vendor:copilot")).toBe(true);
    expect(wantsCredential("DATABASE_URL", "github")).toBe(false);
    expect(wantsCredential("GH_TOKEN", "untrusted")).toBe(false);
  });

  it("keeps every account's setup token from every child", () => {
    expect(wantsCredential("CLAUDE_CODE_OAUTH_TOKEN", "vendor:claude")).toBe(true);
    expect(wantsCredential("CLAUDE_CODE_OAUTH_TOKEN_PERSONAL", "vendor:claude")).toBe(false);
    expect(isWithheld("CLAUDE_CODE_OAUTH_TOKEN_WORK", "vendor:claude")).toBe(true);
    expect(isWithheld("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "vendor:claude")).toBe(false);
    // An account named file-descriptor maps to that name, but the launcher,
    // not the broker, sets the variable a child reads.
    expect(wantsCredential("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "vendor:claude")).toBe(false);
    const env = childEnv("vendor:claude", {}, { CLAUDE_CODE_OAUTH_TOKEN_WORK: "SYNTHETIC_setup" });
    expect(env.CLAUDE_CODE_OAUTH_TOKEN_WORK).toBeUndefined();
  });
});

describe("credentialNamed", () => {
  const sources = (values: Record<string, string>, reads: string[][]) => ({
    names: async () => Object.keys(values),
    read: async (names: readonly string[]) => {
      reads.push([...names]);
      return Object.fromEntries(names.map((n) => [n, values[n] ?? ""]));
    },
  });

  it("reads only the one name, and none that the broker doesn't list", async () => {
    const reads: string[][] = [];
    setCredentialSource(
      sources(
        {
          CLAUDE_CODE_OAUTH_TOKEN_PERSONAL: "SYNTHETIC_personal",
          CLAUDE_CODE_OAUTH_TOKEN_WORK: "SYNTHETIC_work",
        },
        reads,
      ),
    );
    expect(await credentialNamed("CLAUDE_CODE_OAUTH_TOKEN_PERSONAL", "claude")).toBe(
      "SYNTHETIC_personal",
    );
    expect(await credentialNamed("CLAUDE_CODE_OAUTH_TOKEN_OTHER", "claude")).toBeUndefined();
    expect(reads).toEqual([["CLAUDE_CODE_OAUTH_TOKEN_PERSONAL"]]);
  });

  it("leaves setup tokens out of a Claude child's credentials", async () => {
    const reads: string[][] = [];
    setCredentialSource(
      sources(
        { ANTHROPIC_API_KEY: "SYNTHETIC_key", CLAUDE_CODE_OAUTH_TOKEN_WORK: "SYNTHETIC_work" },
        reads,
      ),
    );
    expect(await credentialsFor("vendor:claude", "claude")).toEqual({
      ANTHROPIC_API_KEY: "SYNTHETIC_key",
    });
    expect(reads).toEqual([["ANTHROPIC_API_KEY"]]);
  });

  it("returns nothing without a broker or when the broker fails", async () => {
    expect(await credentialNamed("CLAUDE_CODE_OAUTH_TOKEN_PERSONAL", "claude")).toBeUndefined();
    const warnings: string[] = [];
    setCredentialSource(
      {
        names: async () => {
          throw new Error("socket closed");
        },
        read: async () => ({}),
      },
      (m) => warnings.push(m),
    );
    expect(await credentialNamed("CLAUDE_CODE_OAUTH_TOKEN_PERSONAL", "claude")).toBeUndefined();
    expect(warnings).toEqual([
      "The secrets broker didn't give the engine CLAUDE_CODE_OAUTH_TOKEN_PERSONAL; it goes on without it",
    ]);
  });

  it("warns about the setup token after a child's warning for the same failure", async () => {
    const warnings: string[] = [];
    setCredentialSource(
      {
        names: async () => {
          throw new Error("socket closed");
        },
        read: async () => ({}),
      },
      (m) => warnings.push(m),
    );
    expect(await credentialsFor("vendor:codex", "codex")).toEqual({});
    expect(await credentialNamed("CLAUDE_CODE_OAUTH_TOKEN_PERSONAL", "claude")).toBeUndefined();
    expect(await credentialsFor("vendor:codex", "codex")).toEqual({});
    expect(await credentialNamed("CLAUDE_CODE_OAUTH_TOKEN_PERSONAL", "claude")).toBeUndefined();
    expect(warnings).toEqual([
      "The secrets broker didn't give a child its credentials; it starts without them",
      "The secrets broker didn't give the engine CLAUDE_CODE_OAUTH_TOKEN_PERSONAL; it goes on without it",
    ]);
  });
});

describe("credentialsFor", () => {
  it("returns nothing without a broker", async () => {
    expect(await credentialsFor("vendor:claude", "claude")).toEqual({});
  });

  it("asks only for the names the profile takes", async () => {
    const { b } = await useBroker();
    expect(await credentialsFor("vendor:claude", "claude")).toEqual({
      ANTHROPIC_API_KEY: "SYNTHETIC_anthropic",
    });
    expect(await credentialsFor("github", "git")).toEqual({ GH_TOKEN: "SYNTHETIC_gh" });
    expect(await credentialsFor("untrusted", "sh")).toEqual({});
    expect(b.reads.map((r) => r.names)).toEqual([["ANTHROPIC_API_KEY"], ["GH_TOKEN"]]);
    expect(b.reads[1]?.caller).toBe("engine github: git");
    // The untrusted profile doesn't even list names.
    expect(b.listCalls).toBe(2);
  });

  it("warns once and starts the child without credentials when the broker fails", async () => {
    const { warnings } = await useBroker({
      status: 503,
      code: "secrets_locked",
      message: "The 1Password CLI is not signed in.",
    });
    expect(await credentialsFor("vendor:codex", "codex")).toEqual({});
    expect(await credentialsFor("vendor:codex", "codex")).toEqual({});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("not signed in");
  });

  it("puts a profile's credentials in its child's environment, and nothing in others", async () => {
    await useBroker();
    const script =
      "process.stdout.write([process.env.GH_TOKEN, process.env.DATABASE_URL, process.env.ANTHROPIC_API_KEY].join(','))";
    const github = await runProcess({
      command: process.execPath,
      args: ["-e", script],
      cwd: process.cwd(),
      envProfile: "github",
      timeoutMs: 10_000,
    });
    expect(github.stdout).toBe("SYNTHETIC_gh,,");
    const untrusted = await runProcess({
      command: process.execPath,
      args: ["-e", script],
      cwd: process.cwd(),
      timeoutMs: 10_000,
    });
    expect(untrusted.stdout).toBe(",,");
    // An explicit variable wins over a brokered one.
    const explicit = await runProcess({
      command: process.execPath,
      args: ["-e", script],
      cwd: process.cwd(),
      envProfile: "github",
      env: { GH_TOKEN: "SYNTHETIC_explicit" },
      timeoutMs: 10_000,
    });
    expect(explicit.stdout).toBe("SYNTHETIC_explicit,,");
  });
});
