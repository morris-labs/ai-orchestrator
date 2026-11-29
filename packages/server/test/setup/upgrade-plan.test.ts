import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ImageVersions, imageUpgradeFacts } from "../../src/docker/image.js";
import { MemoryDocker } from "../../src/docker/memory.js";
import {
  CLI_MAX_AGE_MS,
  UPGRADE_REQUEST_FILE,
  clearUpgradeRequest,
  planUpgrade,
  readUpgradeRequest,
  upgradeBuildArgs,
  type ImageUpgradeFacts,
} from "../../src/setup/upgrade-plan.js";

const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const EXPECTED = "3.4.3+0123456789ab";
const CLI = { claude: "2.1.328", codex: "0.170.0", copilot: "1.0.114" };

function facts(over: Partial<ImageUpgradeFacts> = {}): ImageUpgradeFacts {
  return { engineLabel: "3.4.2+0123456789ab", cli: CLI, cliBuiltAt: NOW - DAY, ...over };
}

function plan(image: ImageUpgradeFacts | null, updateCliRequested = false) {
  return planUpgrade({ image, expectedEngine: EXPECTED, updateCliRequested, now: NOW });
}

describe("planUpgrade", () => {
  it("keeps the image when only the release number changed and the CLIs are fresh", () => {
    expect(plan(facts())).toEqual({ action: "keep" });
  });

  it("rebuilds with the image's CLIs when the engine content differs", () => {
    expect(plan(facts({ engineLabel: "3.4.2+ba9876543210" }))).toEqual({
      action: "reuse-cli",
      cli: CLI,
      cliBuiltAt: NOW - DAY,
    });
  });

  it("treats an image without the engine label as differing", () => {
    expect(plan(facts({ engineLabel: null }))).toMatchObject({ action: "reuse-cli" });
  });

  it("treats an engine label without a content hash as differing", () => {
    expect(plan(facts({ engineLabel: "3.4.3" }))).toMatchObject({ action: "reuse-cli" });
  });

  it("updates the CLIs when the owner asked, even when the engine matches", () => {
    expect(plan(facts(), true)).toEqual({ action: "update-cli", reason: "requested" });
  });

  it("updates the CLIs once they are older than seven days", () => {
    expect(plan(facts({ cliBuiltAt: NOW - CLI_MAX_AGE_MS - 1 }))).toEqual({
      action: "update-cli",
      reason: "stale",
    });
    expect(plan(facts({ engineLabel: "3.4.2+ba9876543210", cliBuiltAt: NOW - 8 * DAY }))).toEqual({
      action: "update-cli",
      reason: "stale",
    });
    expect(plan(facts({ cliBuiltAt: NOW - CLI_MAX_AGE_MS + 1000 }))).toEqual({ action: "keep" });
  });

  it("updates the CLIs when their age is unknown", () => {
    expect(plan(facts({ cliBuiltAt: null }))).toEqual({ action: "update-cli", reason: "stale" });
  });

  it("builds with the latest CLIs when there is no image", () => {
    expect(plan(null)).toEqual({ action: "update-cli", reason: "no-image" });
  });
});

describe("upgradeBuildArgs", () => {
  it("passes nothing extra for a CLI update, which the upgrade build does by default", () => {
    expect(upgradeBuildArgs({ action: "update-cli", reason: "requested" })).toEqual([]);
  });

  it("pins the image's CLI versions and carries their build time", () => {
    expect(
      upgradeBuildArgs({
        action: "reuse-cli",
        cli: { claude: "2.1.328", codex: null, copilot: "1.0.114" },
        cliBuiltAt: Date.parse("2026-11-28T12:00:00.000Z"),
      }),
    ).toEqual([
      "--reuse-cli",
      "--pin",
      "CLAUDE_CODE_VERSION=2.1.328",
      "--pin",
      "COPILOT_VERSION=1.0.114",
      "--cli-built-at",
      String(Date.parse("2026-11-28T12:00:00.000Z") / 1000),
    ]);
  });
});

describe("the CLI update request file", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  function file(text?: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-request-"));
    dirs.push(dir);
    const f = path.join(dir, UPGRADE_REQUEST_FILE);
    if (text !== undefined) fs.writeFileSync(f, text);
    return f;
  }

  it("asks for nothing when the file is missing or unreadable", () => {
    expect(readUpgradeRequest(file())).toEqual({ updateCli: false });
    expect(readUpgradeRequest(file("not json"))).toEqual({ updateCli: false });
    expect(readUpgradeRequest(file('{"updateCli":"yes"}'))).toEqual({ updateCli: false });
  });

  it("asks for a CLI update, and clears it", () => {
    const f = file('{"updateCli":true}\n');
    expect(readUpgradeRequest(f)).toEqual({ updateCli: true });
    clearUpgradeRequest(f);
    expect(fs.existsSync(f)).toBe(false);
    clearUpgradeRequest(f);
  });
});

describe("imageUpgradeFacts", () => {
  it("reads the engine label, the CLI versions, and their build time from the labels", async () => {
    const docker = new MemoryDocker();
    docker.addImage("aio-agent", {
      "aio.engine-version": "3.4.2+0123456789ab",
      "aio.cli.claude": "2.1.328",
      "aio.cli.codex": "0.170.0",
      "aio.cli.copilot": "1.0.114",
      "aio.cli.built-at": "1795000000",
    });
    expect(await imageUpgradeFacts(docker, new ImageVersions(docker), "aio-agent")).toEqual({
      engineLabel: "3.4.2+0123456789ab",
      cli: CLI,
      cliBuiltAt: 1795000000 * 1000,
    });
  });

  it("falls back to the image's creation time for an image from before the labels", async () => {
    const docker = new MemoryDocker();
    docker.addImage("aio-agent", {});
    const result = await imageUpgradeFacts(docker, new ImageVersions(docker), "aio-agent");
    expect(result).toMatchObject({
      engineLabel: null,
      cliBuiltAt: Date.parse("2026-10-01T00:00:00.000Z"),
    });
  });

  it("is null without an image", async () => {
    const docker = new MemoryDocker();
    expect(await imageUpgradeFacts(docker, new ImageVersions(docker), "aio-agent")).toBeNull();
  });
});
