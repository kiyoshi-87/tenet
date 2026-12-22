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

test("continuous monitoring discovers work after an initially empty poll and stops cleanly", async () => {
  const { runMonitor } = await import("../src/monitor/monitor.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  const controller = new AbortController();
  let polls = 0, worked = 0;
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => ++polls === 1 ? [] : [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: async () => { worked++; controller.abort(); return { status: "completed" }; } });
    await runMonitor(monitor, { intervalMs: 5, signal: controller.signal });
    assert.equal(worked, 1);
    assert.ok(polls >= 2);
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("an uncertain publication is retried through the publisher after restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let attempts = 0, investigations = 0;
  try {
    const options = { directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: async () => { investigations++; return { status: "completed" as const }; },
      publish: async () => { if (++attempts === 1) throw new Error("response lost"); } };
    let monitor = createMonitor(options);
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "publishing");
    monitor.close();
    monitor = createMonitor(options);
    await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
    assert.equal(investigations, 1);
    assert.equal(attempts, 2);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("restart stops new work until interrupted processes are reconciled", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./helpers/monitor-crash-child.js", import.meta.url)), directory]);
    assert.equal(child.status, 77);
    let investigated = 0;
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 2, baseSha: a, headSha: b, draft: false }],
      reconcile: async () => { throw new Error("orphan state unknown"); },
      investigate: async () => { investigated++; return { status: "completed" }; } });
    await monitor.poll(); await monitor.work(); await monitor.work();
    assert.equal(investigated, 0);
    assert.match(monitor.snapshot().reconciliationError!, /orphan state unknown/);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a timed-out investigation must settle before the next investigation starts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let release!: () => void;
  let started = 0, aborted = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", timeoutMs: 5, list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: false }],
      investigate: async (_job, _resume, signal) => { started++; signal.addEventListener("abort", () => { aborted = true; }); await pending; return { status: "completed" }; } });
    await monitor.poll();
    const work = monitor.work();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(aborted, true);
    await assert.rejects(monitor.work(), /busy/);
    assert.equal(started, 1);
    release(); await work;
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    assert.match(monitor.snapshot().jobs[0]?.reason ?? "", /timeout/i);
    monitor.close();
  } finally { release?.(); rmSync(directory, { recursive: true, force: true }); }
});

test("restart reconciles an interrupted publication without rerunning investigation", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./helpers/monitor-publish-crash-child.js", import.meta.url)), directory]);
    assert.equal(child.status, 78);
    let investigated = 0, reconciled = 0;
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: async () => { investigated++; return { status: "completed" }; }, publish: async () => { reconciled++; } });
    await monitor.work();
    assert.equal(investigated, 0);
    assert.equal(reconciled, 1);
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("corrupt durable state fails closed instead of silently discarding queued work", async () => {
  const { writeFileSync } = await import("node:fs");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    writeFileSync(join(directory, "monitor.json"), JSON.stringify({ version: 1, repository: "owner/repo", jobs: [{ key: "bad", status: "queued" }], events: [] }));
    assert.throws(() => createMonitor({ directory, repository: "owner/repo", list: async () => [], investigate: async () => ({ status: "completed" }) }), /state/i);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("uncertain child termination blocks further investigations until reconciliation", async () => {
  const { UncertainWorkError } = await import("../src/monitor/monitor.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    let started = 0;
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: false }],
      investigate: async () => { started++; throw new UncertainWorkError("container cleanup uncertain"); } });
    await monitor.poll(); await monitor.work(); await monitor.work();
    assert.equal(started, 1);
    assert.match(monitor.snapshot().reconciliationError!, /cleanup uncertain/);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a real timed-out worker is terminated and leaves work blocked for reconciliation", async () => {
  const { runInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", timeoutMs: 100, list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: false }],
      investigate: async (_job, _resume, signal) => runInvestigationProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.env, signal) });
    await monitor.poll(); await monitor.work();
    assert.match(monitor.snapshot().reconciliationError!, /timeout/i);
    assert.equal(monitor.hasWork(), false);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a successfully exited worker allows the next queued job to run", async () => {
  const { runInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", timeoutMs: 5000, list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: false }],
      investigate: async (_job, _resume, signal) => runInvestigationProcess(process.execPath, ["-e", "process.exit(0)"], process.env, signal) });
    await monitor.poll(); await monitor.work(); await monitor.work();
    assert.deepEqual(monitor.snapshot().jobs.map(j => j.status), ["completed", "completed"]);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a stale revision with an uncertain publication remains explicitly blocked", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => revisions,
      investigate: async () => ({ status: "completed" }), publish: async () => { throw new Error("response lost"); } });
    await monitor.poll(); await monitor.work();
    revisions = [{ number: 1, baseSha: b, headSha: a, draft: false }];
    await monitor.poll();
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    assert.match(monitor.snapshot().jobs[0]?.reason ?? "", /publication.*reconcil/i);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("monitors sharing a data directory cannot investigate concurrently", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const options = { directory: join(directory, "first"), coordinationDirectory: directory, repository: "owner/repo", list: async () => [], investigate: async () => ({ status: "completed" as const }) };
    const first = createMonitor(options);
    assert.throws(() => createMonitor({ ...options, directory: join(directory, "second") }), /locked/);
    first.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
