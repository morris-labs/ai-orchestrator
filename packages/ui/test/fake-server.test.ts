import { describe, expect, it } from "vitest";
import { ApiClient } from "../src/core";
import { FakeServer, makeBoxView, makeBuild, makeInboxItem } from "../src/testing";

describe("FakeServer", () => {
  it("answers every default route within the contract", async () => {
    const server = new FakeServer({
      boxes: [
        makeBoxView({
          box: {
            id: "aio-agent-a",
            targetDir: "/w/a",
            sessionUuid: "11111111-1111-4111-8111-111111111111",
          },
        }),
        makeBoxView({ box: { id: "aio-agent-b", targetDir: "/w/a" }, status: "running" }),
      ],
    });
    const c = new ApiClient({ fetch: server.fetch });
    await c.call("projects.list", {});
    await c.call("settings.get", {});
    await c.call("prompts.get", {});
    await c.call("setup.get", {});
    await c.call("image.status", {});
    await c.call("updates.check", {});
    await c.call("models.list", { query: { dir: "/w/a" } });
    await c.call("sshRemotes.list", {});
    const job = await c.call("boxes.create", {
      body: { targetDir: "/w/a", layout: "root", conversationName: "Fix it" },
    });
    await Promise.resolve();
    const done = await c.call("jobs.get", { params: { jobId: job.id } });
    expect(done.status).toBe("finished");
    await expect(
      c.call("boxes.create", {
        body: {
          targetDir: "/w/a",
          layout: "root",
          conversation: { mode: "adopt", sessionUuid: "11111111-1111-4111-8111-111111111111" },
        },
      }),
    ).rejects.toMatchObject({ code: "session_tracked", details: { holders: ["aio-agent-a"] } });
    await expect(c.call("boxes.purge", { params: { boxId: "aio-agent-a" } })).rejects.toMatchObject(
      { code: "box_running" },
    );
    expect(server.contractViolations).toEqual([]);
  });

  it("answers the C2 routes within the contract", async () => {
    const view = makeBoxView({
      box: { id: "aio-agent-a", targetDir: "/w/a", workspace: "Mail" },
    });
    const server = new FakeServer({ boxes: [view] });
    const c = new ApiClient({ fetch: server.fetch });
    const preview = await c.call("boxes.purge", {
      params: { boxId: "aio-agent-a" },
      body: { dryRun: true },
    });
    expect(preview).toMatchObject({ dryRun: true, removedRecords: ["aio-agent-a"] });
    expect(server.state.boxes).toHaveLength(1);
    const plan = await c.call("boxes.convertToWorktree.plan", {
      params: { boxId: "aio-agent-a" },
    });
    expect(plan.report).toContain("/w/a/.worktrees/Mail");
    server.state.staleProjects.push(view.box.projectId);
    await expect(c.call("boxes.start", { params: { boxId: "aio-agent-a" } })).rejects.toMatchObject(
      { code: "stale_mounts" },
    );
    const started = await c.call("boxes.start", {
      params: { boxId: "aio-agent-a" },
      body: { force: true },
    });
    expect(started.status).toBe("running");
    const home = await c.call("fs.dirs");
    expect(home).toMatchObject({ path: "/home/user", parent: "/home" });
    expect(home.entries.map((e) => e.path)).toEqual(["/home/user/src", "/home/user/work"]);
    await expect(c.call("fs.dirs", { query: { path: "/nope" } })).rejects.toMatchObject({
      code: "not_found",
    });
    const remote = { name: "db", host: "u@db" };
    expect((await c.call("sshRemotes.test", { body: remote })).ok).toBe(true);
    await expect(c.call("sshRemotes.testSaved", { params: { name: "db" } })).rejects.toMatchObject({
      code: "not_found",
    });
    const repos = await c.call("projects.repos.list", {
      params: { projectId: view.box.projectId },
    });
    expect(repos.repos[0]?.path).toBe("/w/a");
    await c.call("projects.repos.refs", {
      params: { projectId: view.box.projectId },
      query: { repo: "/w/a" },
    });
    await c.call("runs.list");
    await c.call("usage.samples");
    const patched = await c.call("settings.patch", {
      body: {
        vendorDefaults: { codex: { model: "gpt-6" } },
        notifications: { readyToPush: false },
      },
    });
    expect(patched.vendorDefaults.copilot.model).toBe("auto");
    expect(patched.notifications).toMatchObject({ readyToPush: false, runFinished: true });
    const cleared = await c.call("settings.patch", {
      body: { vendorDefaults: { codex: { model: null } } },
    });
    expect(cleared.vendorDefaults.codex).toEqual({});
    expect(server.contractViolations).toEqual([]);
  });

  it("lists builds, reads one, and keeps a build that putBuild reports", async () => {
    const first = makeBuild({
      id: "01JB8Z5K3W6Q2V9X4T7R0M1N2Q",
      projectId: "a-1",
      slug: "add-export",
    });
    const server = new FakeServer({ builds: [first] });
    const c = new ApiClient({ fetch: server.fetch });
    const second = makeBuild({
      id: "01JB8Z5K3W6Q2V9X4T7R0M1N2R",
      projectId: "b-2",
      createdAt: "2026-10-28T10:00:00Z",
    });
    const event = server.putBuild(second);
    expect(event).toMatchObject({ type: "build.changed", build: second });
    expect((await c.call("builds.list")).builds.map((b) => b.id)).toEqual([second.id, first.id]);
    expect((await c.call("builds.list", { query: { projectId: "a-1" } })).builds).toEqual([first]);
    server.putBuild({ ...first, status: "paused" });
    expect(await c.call("builds.get", { params: { buildId: first.id } })).toMatchObject({
      status: "paused",
    });
    await expect(
      c.call("builds.get", { params: { buildId: "01JB8Z5K3W6Q2V9X4T7R0M1N2S" } }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(server.contractViolations).toEqual([]);
  });

  it("takes an owner post, adds it to the conversation, and answers with its decision", async () => {
    const build = makeBuild({ id: "01JB8Z5K3W6Q2V9X4T7R0M1N2Q" });
    const server = new FakeServer({ builds: [build] });
    const c = new ApiClient({ fetch: server.fetch });
    const answer = await c.call("builds.post", {
      params: { buildId: build.id },
      body: { to: "developer", toTask: "T1", body: "Keep whole dollars." },
    });
    if (answer.route !== "agent") throw new Error(`Expected the agent route, got ${answer.route}.`);
    expect(answer.message).toMatchObject({
      id: "M1",
      from: { kind: "owner" },
      to: { kind: "seat", seat: "developer", taskId: "T1" },
      type: "note",
    });
    expect(answer.decision).toMatchObject({ id: "D1", messageId: "M1", taskId: "T1" });
    const { messages } = await c.call("builds.messages", { params: { buildId: build.id } });
    expect(messages).toEqual([answer.message]);
    expect(server.contractViolations).toEqual([]);
  });

  describe("build requests, as the engine answers them", () => {
    const ID = "01JB8Z5K3W6Q2V9X4T7R0M1N2Q";
    const setup = (status: ReturnType<typeof makeBuild>["status"]) => {
      const server = new FakeServer({ builds: [makeBuild({ id: ID, status })] });
      return { server, c: new ApiClient({ fetch: server.fetch }) };
    };
    const params = { buildId: ID };

    it("deletes a build that ended, and refuses every later request on it", async () => {
      const { server, c } = setup("cancelled");
      const deleted = await c.call("builds.delete", { params });
      expect(deleted).toMatchObject({ status: "cancelled", deletedAt: expect.any(String) });
      expect((await c.call("builds.get", { params })).deletedAt).toBe(deleted.deletedAt);
      for (const key of ["builds.delete", "builds.resume", "builds.pause"] as const) {
        await expect(c.call(key, { params }), key).rejects.toMatchObject({
          code: "invalid_state",
        });
      }
      expect(server.contractViolations).toEqual([]);
    });

    it("pauses a build that waits for an escalation, and its resume waits again", async () => {
      const { server, c } = setup("waiting_escalation");
      server.putInboxItem(ID, makeInboxItem({ id: "I1", ref: "E1" }));
      expect(await c.call("builds.pause", { params })).toMatchObject({ status: "paused" });
      expect(await c.call("builds.resume", { params })).toMatchObject({
        status: "waiting_escalation",
      });
      expect(await c.call("builds.pause", { params })).toMatchObject({ status: "paused" });
      // An escalation resolved during the pause leaves the build paused.
      expect(
        await c.call("builds.resolve", { params, body: { escalation: "E1", action: "retry" } }),
      ).toMatchObject({ status: "paused" });
      expect(await c.call("builds.resume", { params })).toMatchObject({ status: "running" });
      expect(server.contractViolations).toEqual([]);
    });

    it("holds a build in a timed pause until a resume, and refuses an owner's paused build", async () => {
      const { server, c } = setup("paused");
      await expect(c.call("builds.pause", { params })).rejects.toMatchObject({
        code: "invalid_state",
      });
      server.state.buildTimedPauses.push(ID);
      expect(await c.call("builds.pause", { params })).toMatchObject({ status: "paused" });
      await expect(c.call("builds.pause", { params })).rejects.toMatchObject({
        code: "invalid_state",
      });
    });

    it("refuses an owner post to a build that ended", async () => {
      for (const status of ["finished", "failed", "cancelled"] as const) {
        const { server, c } = setup(status);
        await expect(
          c.call("builds.post", {
            params,
            body: { to: "developer", toTask: "T1", body: "Keep whole dollars." },
          }),
          status,
        ).rejects.toMatchObject({ code: "invalid_state" });
        expect(server.state.buildMessages[ID] ?? []).toEqual([]);
      }
    });

    it("leaves an escalation the Project manager hands to the owner open, and the build waiting", async () => {
      const { server, c } = setup("waiting_escalation");
      server.putInboxItem(ID, makeInboxItem({ id: "I1", ref: "E1" }));
      server.putInboxItem(ID, makeInboxItem({ id: "I2", ref: "E2" }));
      const handed = await c.call("builds.resolve", {
        params,
        body: { escalation: "E1", action: "escalate", note: "The owner picks the format." },
      });
      expect(handed.status).toBe("waiting_escalation");
      expect(server.state.buildInbox[ID]![0]!.answeredAt).toBeNull();
      // Only the owner's decision answers it from now on.
      const retry = { escalation: "E1", action: "retry" } as const;
      await expect(c.call("builds.resolve", { params, body: retry })).rejects.toMatchObject({
        code: "validation",
      });
      await expect(
        c.call("builds.resolve", {
          params,
          body: { escalation: "E1", action: "escalate", by: "owner" },
        }),
      ).rejects.toMatchObject({ code: "validation" });
      expect(
        await c.call("builds.resolve", { params, body: { ...retry, by: "owner" } }),
      ).toMatchObject({ status: "running" });
      await expect(
        c.call("builds.resolve", { params, body: { ...retry, by: "owner" } }),
      ).rejects.toMatchObject({ code: "invalid_state" });
      // A decision that changes the scope goes to the owner too.
      await c.call("builds.resolve", {
        params,
        body: { escalation: "E2", action: "clarify", note: "Drop the CSV.", changes: ["scope"] },
      });
      expect(server.state.buildInbox[ID]!.find((i) => i.ref === "E2")!.answeredAt).toBeNull();
      await expect(
        c.call("builds.resolve", { params, body: { escalation: "E9", action: "retry" } }),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(server.contractViolations).toEqual([]);
    });
  });

  it("answers 400 to a body the schema rejects", async () => {
    const server = new FakeServer();
    const res = await server.fetch("http://x/api/v1/boxes", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});
