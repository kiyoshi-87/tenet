import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMonitor } from "../src/monitor/monitor.js";

const a = "a".repeat(40), b = "b".repeat(40);

test("startup discovers eligible revisions and records polling separately from work", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const seen: number[] = [];
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [
      { number: 1, baseSha: a, headSha: b, draft: false },
      { number: 2, baseSha: a, headSha: b, draft: true },
    ], investigate: async (job) => { seen.push(job.number); return { status: "completed" }; } });
    await monitor.poll();
    await monitor.work();
    assert.deepEqual(seen, [1]);
    assert.deepEqual(monitor.snapshot().jobs.map(j => j.status), ["completed"]);
    assert.deepEqual(monitor.snapshot().events.map(e => e.type), ["poll", "investigation_started", "investigation_finished"]);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("updated revisions supersede in-flight work and survive restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  try {
    const options = { directory, repository: "owner/repo", list: async () => revisions,
      investigate: async () => { await pending; return { status: "completed" as const }; } };
    const monitor = createMonitor(options);
    await monitor.poll();
    const work = monitor.work();
    revisions = [{ number: 1, baseSha: b, headSha: a, draft: false }];
    await monitor.poll();
    finish(); await work;
    assert.deepEqual(monitor.snapshot().jobs.map(j => j.status), ["superseded", "queued"]);
    monitor.close();
    const restarted = createMonitor(options);
    await restarted.work();
    assert.deepEqual(restarted.snapshot().jobs.map(j => j.status), ["superseded", "completed"]);
    restarted.close();
  } finally { finish?.(); rmSync(directory, { recursive: true, force: true }); }
});

test("reopened queued revisions are investigated and concurrent workers are rejected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
  try {
    const options = { directory, repository: "owner/repo", list: async () => revisions, investigate: async () => ({ status: "completed" as const }) };
    const monitor = createMonitor(options);
    assert.throws(() => createMonitor(options), /locked/);
    await monitor.poll();
    revisions = [];
    await monitor.poll();
    revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("GitHub listing follows pages and rejects incomplete responses", async () => {
  const { listOpenPullRequests } = await import("../src/monitor/github.js");
  const rows = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, state: "open", draft: i === 0, base: { sha: a }, head: { sha: b } }));
  const calls: string[] = [];
  const listed = await listOpenPullRequests("owner/repo", async path => {
    calls.push(path);
    return { status: 200, body: JSON.stringify(calls.length === 1 ? rows : [{ number: 101, state: "open", draft: false, base: { sha: a }, head: { sha: b } }]) };
  });
  assert.equal(listed.length, 101);
  assert.equal(calls.length, 2);
  await assert.rejects(() => listOpenPullRequests("owner/repo", async () => ({ status: 403, body: "[]" })), /GitHub/);
});

test("a queued revision cannot advance when collection returns a different head", async () => {
  const { runPrWorkflow } = await import("../src/workflow/pr-workflow.js");
  const { input, actions } = await import("./helpers/spec04-workflow-child.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 5, baseSha: a, headSha: a, draft: false }],
      investigate: async job => {
        const run = await runPrWorkflow(join(directory, "job"), { ...input, expectedRevision: { baseSha: job.baseSha, headSha: job.headSha } }, actions(join(directory, "job")));
        return { status: run.result.status === "succeeded" ? "completed" : "blocked" };
      } });
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("an investigation that becomes stale is never handed to publication", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
  let published = 0;
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => revisions,
      investigate: async () => { revisions = [{ number: 1, baseSha: b, headSha: b, draft: false }]; return { status: "completed" }; },
      publish: async () => { published++; },
    });
    await monitor.poll(); await monitor.work();
    assert.equal(published, 0);
    assert.equal(monitor.snapshot().jobs[0]?.status, "superseded");
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("failed polling retains queued work and a failed investigation does not stop later jobs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let failPoll = false;
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => {
      if (failPoll) throw new Error("GitHub unavailable");
      return [{ number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: false }];
    }, investigate: async job => {
      if (job.number === 1) throw new Error("model call limit reached");
      return { status: "completed" };
    } });
    await monitor.poll(); failPoll = true;
    await assert.rejects(monitor.poll(), /unavailable/);
    await monitor.work(); await monitor.work();
    assert.deepEqual(monitor.snapshot().jobs.map(j => j.status), ["blocked", "completed"]);
    assert.match(monitor.snapshot().jobs[0]!.reason!, /limit/);
    assert.ok(monitor.snapshot().events.some(e => e.type === "poll_failed"));
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
