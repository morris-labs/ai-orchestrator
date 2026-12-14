// `replay cut`: a fixture cut short at an escalation or before a call, such
// as at the point where a past engine defect stopped the build. The cut
// fixture ends at the call the engine must make next: a replay on an engine
// with the defect fixed reaches that call, and one with the defect doesn't.
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FIXTURE_FILE, loadFixture, type Fixture } from "./fixture.js";

/** Where `cutFixture` cuts: at an escalation of the source build, or before a call. */
export type CutPoint = { escalation: string } | { call: string };

/** What `cutFixture` wrote. */
export interface CutReport {
  outDir: string;
  /** The call the cut fixture ends at. */
  end: string;
  calls: number;
  resolutions: number;
}

/**
 * Writes the fixture in `fixtureDir`, cut at `at`, to `outDir`. The cut
 * fixture keeps the calls that ended before the cut, the command results
 * recorded after them, and the resolutions of the escalations raised before
 * the cut. Its expected state checks the escalation kinds and that the build
 * runs; a replay with `AIO_REPLAY_UPDATE` set fills in the rest.
 */
export async function cutFixture(
  fixtureDir: string,
  at: CutPoint,
  outDir: string,
): Promise<CutReport> {
  const source = await loadFixture(resolve(fixtureDir));
  const out = resolve(outDir);
  if (existsSync(out) && readdirSync(out).length > 0) {
    throw new Error(`The fixture folder ${out} isn't empty. Remove it or pick another.`);
  }
  let keep: number;
  let before: number;
  if ("escalation" in at) {
    const escalation = source.resolutions.find((r) => r.id === at.escalation);
    if (!escalation?.createdAt) {
      throw new Error(
        `The fixture has no resolved escalation ${at.escalation} with a time to cut at. Its escalations: ${source.resolutions.map((r) => r.id).join(", ") || "none"}.`,
      );
    }
    before = Date.parse(escalation.createdAt);
    keep = source.calls.findIndex((c) => c.at !== undefined && Date.parse(c.at) >= before);
  } else {
    keep = source.calls.findIndex((c) => c.key === at.call);
    if (keep < 0) throw new Error(`The fixture has no call ${at.call}.`);
    const end = source.calls[keep]!;
    before = end.at ? Date.parse(end.at) : Number.POSITIVE_INFINITY;
  }
  if (keep < 0) throw new Error("The cut falls after the fixture's last call, so it cuts nothing.");
  const calls = source.calls.slice(0, keep);
  const end = source.calls[keep]!.key;
  const kept = new Set(calls.map((c) => c.key));
  const resolutions = source.resolutions.filter(
    (r) => r.createdAt !== undefined && Date.parse(r.createdAt) < before,
  );
  const reviews = source.reviews.filter(
    (r) => typeof r.state.createdAt === "string" && Date.parse(r.state.createdAt) < before,
  );
  const gates = source.gates.filter((p) => p.after === null || kept.has(p.after));
  const fixture: Fixture = {
    ...source.fixture,
    end: { call: end },
    expected: {
      status: "running",
      step: null,
      tasks: null,
      escalations: resolutions.map((r) => r.kind),
      lockedTests: null,
    },
    notes: [
      ...source.fixture.notes,
      `Cut ${"escalation" in at ? `at escalation ${at.escalation}` : `before call ${at.call}`}: the replay ends when the engine makes call ${end}.`,
    ],
  };
  mkdirSync(join(out, "patches"), { recursive: true });
  for (const patch of [...calls, ...reviews].flatMap((c) => c.patches)) {
    mkdirSync(dirname(join(out, patch.file)), { recursive: true });
    cpSync(join(source.dir, patch.file), join(out, patch.file));
  }
  if ("bundle" in fixture.base) {
    cpSync(join(source.dir, fixture.base.bundle), join(out, fixture.base.bundle));
  } else {
    cpSync(join(source.dir, fixture.base.files), join(out, fixture.base.files), {
      recursive: true,
    });
  }
  cpSync(join(source.dir, fixture.plan), join(out, fixture.plan));
  const write = (name: string, value: unknown) =>
    writeFileSync(join(out, name), `${JSON.stringify(value, null, 2)}\n`);
  write(fixture.calls, calls);
  if (fixture.gateResults) write(fixture.gateResults, gates);
  write(fixture.resolutions, resolutions);
  if (fixture.reviews) write(fixture.reviews, reviews);
  write(FIXTURE_FILE, fixture);
  return { outDir: out, end, calls: calls.length, resolutions: resolutions.length };
}
