// The replay suite: runs every fixture in the folder that `AIO_REPLAY_FIXTURES`
// names through the build engine with no model call, and fails a fixture
// whose build ends in another state than the fixture expects, or that makes
// a call the fixture doesn't hold. Without the variable, or with no fixture
// in the folder, the suite skips. Fixtures hold private project code, so
// they live outside this repository; see `tools/replay/README.md`.
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURES_ENV, UPDATE_ENV, describeReplay, fixtureDirs, replayFixture } from "./replay.js";

const root = process.env[FIXTURES_ENV];
const dirs = root ? fixtureDirs(root) : [];

/** How long one fixture may take. */
const FIXTURE_TIMEOUT_MS = 30 * 60_000;

describe("replay fixtures", () => {
  if (dirs.length === 0) {
    const why = root
      ? `${FIXTURES_ENV} names ${root}, which holds no fixture`
      : `${FIXTURES_ENV} isn't set`;
    it.skip(`skips: ${why}. Set it to a folder of replay fixtures to run them.`, () => {});
    return;
  }
  for (const dir of dirs) {
    it(
      basename(dir),
      async () => {
        const result = await replayFixture(dir, {
          timeoutMs: FIXTURE_TIMEOUT_MS - 60_000,
          update: process.env[UPDATE_ENV] === "1",
        });
        const report = describeReplay(result);
        console.info(report);
        expect(result.failures, report).toEqual([]);
        expect(result.mismatches, report).toEqual([]);
      },
      FIXTURE_TIMEOUT_MS,
    );
  }
});
