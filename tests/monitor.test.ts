import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMonitor } from "../src/monitor/monitor.js";

const a = "a".repeat(40), b = "b".repeat(40);

test("a safely reconciled failed worker publishes a verified blocked status", async () => {
  const { createHash, randomUUID } = await import("node:crypto");
  const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
  const { runInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const { canPublishBlockedPrWorkflow, publishPrWorkflow } = await import("../src/workflow/publish-pr.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-")), jobDir = join(directory, "job");
  const id = "11111111-1111-4111-8111-111111111111", attemptId = randomUUID();
  const config = { repository: "owner/repo", number: 1, image: `maven@sha256:${"c".repeat(64)}`, expectedRevision: { baseSha: a, headSha: b } };
  const evidence = { repository: "owner/repo", number: 1, baseSha: a, headSha: b, issues: [], issueReferencesTruncated: false };
  const json = JSON.stringify(evidence);
  let body = "", cleaned = false, posts = 0;
  const api = { actor: async () => 7, current: async () => ({ state: "open", draft: false, baseSha: a, headSha: b }), comments: async () => body ? [{ id: 9, authorId: 7, body }] : [],
    create: async (value: string): Promise<{ id: number }> => { assert.equal(cleaned, true); posts++; body = value; throw new Error("response lost"); }, update: async (id: number) => ({ id }) };
  try {
    mkdirSync(jobDir);
    const write = (name: string, value: unknown) => writeFileSync(join(jobDir, name), JSON.stringify(value));
    write("configuration.json", config); write("identity.json", { investigationId: id, fingerprint: createHash("sha256").update(JSON.stringify(config)).digest("hex") });
    write(`attempt-${attemptId}.json`, { investigationId: id, attemptId, startedAt: new Date().toISOString(), resumed: false });
    writeFileSync(join(jobDir, "collect.json"), json); write("collect.started", { investigationId: id, attemptId });
    write("collect.receipt.json", { investigationId: id, attemptId, stage: "collect", sha256: createHash("sha256").update(json).digest("hex") });
    const revision = { repository: "owner/repo", number: 1, baseSha: a, headSha: b };
    assert.equal(canPublishBlockedPrWorkflow(jobDir, revision), true);
    writeFileSync(join(jobDir, "collect.json"), `${json} `);
    assert.equal(canPublishBlockedPrWorkflow(jobDir, revision), false);
    writeFileSync(join(jobDir, "collect.json"), json);
    assert.equal(canPublishBlockedPrWorkflow(jobDir, { ...revision, headSha: a }), false);
    const options = { directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: (job, _resume, signal) => runInvestigationProcess(process.execPath, ["-e", "process.exit(1)"], process.env, signal, { recordPath: join(directory, "worker.json"), key: job.key, stageDirectory: jobDir }),
      reconcile: async () => { cleaned = true; },
      canPublishBlocked: async job => canPublishBlockedPrWorkflow(jobDir, job),
      publish: async job => { await publishPrWorkflow(jobDir, api, 7, { blockedReason: job.blockedReport, expectedJob: job }); } } satisfies import("../src/monitor/monitor.js").MonitorOptions;
    let monitor = createMonitor(options);
    await monitor.poll(); await monitor.work(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "publishing");
    monitor.close(); monitor = createMonitor(options); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    assert.equal(posts, 1);
    assert.match(body, /worker.*failed/i);
    const events = readFileSync(join(directory, "monitor-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(events.some(event => event.transitions?.some((transition: { from: string; to: string }) => transition.from === "running" && transition.to === "ready_to_publish")));
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("failed worker reports stay local when collection evidence or cleanup is uncertain", async () => {
  const { UncertainWorkError } = await import("../src/monitor/monitor.js");
  const { canPublishBlockedPrWorkflow } = await import("../src/workflow/publish-pr.js");
  for (const cleanupFails of [false, true]) {
    const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
    let published = 0;
    try {
      const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
        investigate: async () => { throw new UncertainWorkError("worker failed", "worker_failure"); },
        reconcile: async () => { if (cleanupFails) throw new Error("container state unknown"); },
        canPublishBlocked: async job => canPublishBlockedPrWorkflow(join(directory, "missing"), job),
        publish: async () => { published++; } });
      await monitor.poll(); await monitor.work();
      assert.equal(published, 0);
      assert.equal(monitor.hasWork(), false);
      if (cleanupFails) assert.match(monitor.snapshot().reconciliationError ?? "", /container state unknown/);
      else assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
      monitor.close();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test("restart after a failed worker resumes cleanup and reporting without repeating investigation", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let investigations = 0, publications = 0;
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./helpers/monitor-failure-crash-child.js", import.meta.url)), directory]);
    assert.equal(child.status, 79);
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: async () => { investigations++; return { status: "completed" }; }, reconcile: async () => {}, canPublishBlocked: async () => true,
      publish: async job => { assert.equal(job.blockedReport, "worker_failure"); publications++; } });
    await monitor.poll(); await monitor.work(); await monitor.work();
    assert.equal(investigations, 0); assert.equal(publications, 1);
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a stage timeout is reported only after cleanup and a fresh revision check", async () => {
  const { mkdirSync } = await import("node:fs");
  const { runInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }], cleaned = false, published = 0;
  try {
    const stageDirectory = join(directory, "job"); mkdirSync(stageDirectory);
    const monitor = createMonitor({ directory, repository: "owner/repo", timeoutMs: 5000, list: async () => revisions,
      investigate: (job, _resume, signal) => runInvestigationProcess(process.execPath, ["-e", `require('fs').writeFileSync(${JSON.stringify(join(stageDirectory, "analyze.started"))}, JSON.stringify({startedAt:new Date().toISOString()})); setInterval(()=>{},1000)`], process.env, signal, { recordPath: join(directory, "worker.json"), key: job.key, stageDirectory, stageTimeoutMs: 100 }),
      reconcile: async () => { cleaned = true; }, canPublishBlocked: async () => true,
      publish: async job => { assert.equal(cleaned, true); assert.equal(job.blockedReport, "stage_timeout"); published++; } });
    await monitor.poll(); await monitor.work();
    revisions = [{ number: 1, baseSha: b, headSha: a, draft: false }];
    await monitor.work();
    assert.equal(published, 0);
    assert.equal(monitor.snapshot().jobs[0]?.status, "superseded");
    assert.match(monitor.snapshot().jobs[0]?.reason ?? "", /analyze.*timeout/);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a transient freshness polling failure retries publication after restart without reinvestigation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let polls = 0, investigations = 0, publications = 0;
  try {
    const options = { directory, repository: "owner/repo", list: async () => {
      if (++polls === 2) throw new Error("temporary outage");
      return [{ number: 1, baseSha: a, headSha: b, draft: false }];
    }, investigate: async () => { investigations++; return { status: "completed" as const }; }, publish: async () => { publications++; } };
    let monitor = createMonitor(options);
    await monitor.poll(); await monitor.work();
    assert.equal(publications, 0);
    assert.equal(monitor.hasWork(), false);
    monitor.close();
    monitor = createMonitor(options);
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
    assert.equal(investigations, 1);
    assert.equal(publications, 1);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("missing or malformed worker records with investigation evidence remain ambiguous", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { reconcileInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const jobDir = join(directory, "job"), record = join(directory, "worker.json");
    mkdirSync(jobDir); writeFileSync(join(jobDir, "evidence"), "existing");
    await assert.rejects(reconcileInvestigationProcess(record, "key", jobDir), /identity missing or invalid/);
    writeFileSync(record, "{");
    await assert.rejects(reconcileInvestigationProcess(record, "key", jobDir), /identity missing or invalid/);
    writeFileSync(record, JSON.stringify({ version: 2, key: "different", phase: "prestart" }));
    await assert.rejects(reconcileInvestigationProcess(record, "key", jobDir), /invalid worker identity/i);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("restart recovers an explicitly prepared pre-start crash with earlier investigation evidence", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { reconcileInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./helpers/monitor-prestart-crash-child.js", import.meta.url)), directory]);
    assert.equal(child.status, 77);
    let investigations = 0;
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      reconcile: job => reconcileInvestigationProcess(join(directory, `${job.key}.worker.json`), job.key, join(directory, "job")),
      investigate: async () => { investigations++; return { status: "completed" }; } });
    await monitor.poll(); await monitor.work();
    assert.equal(investigations, 1);
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a running revision that returns after supersession is investigated again", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let runs = 0;
  try {
    const options = { directory, repository: "owner/repo", list: async () => revisions,
      investigate: async () => { if (++runs === 1) await pending; return { status: "completed" as const }; } };
    let monitor = createMonitor(options);
    await monitor.poll(); const work = monitor.work();
    revisions = []; await monitor.poll(); finish(); await work;
    monitor.close();
    monitor = createMonitor(options);
    revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
    assert.equal(runs, 2);
    monitor.close();
  } finally { finish?.(); rmSync(directory, { recursive: true, force: true }); }
});

test("a worker with a durable blocked preparation publishes a blocked outcome", async () => {
  const { runInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { createHash, randomUUID } = await import("node:crypto");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const jobDir = join(directory, "job"); mkdirSync(jobDir);
    const id = "11111111-1111-4111-8111-111111111111", attemptId = randomUUID();
    const config = { repository: "owner/repo", number: 1, expectedRevision: { baseSha: a, headSha: b } };
    const artifact = JSON.stringify({ status: "blocked", reason: "missing dependencies" });
    const write = (name: string, value: unknown) => writeFileSync(join(jobDir, name), JSON.stringify(value));
    write("configuration.json", config);
    write("identity.json", { investigationId: id, fingerprint: createHash("sha256").update(JSON.stringify(config)).digest("hex") });
    write(`attempt-${attemptId}.json`, { investigationId: id, attemptId, startedAt: new Date().toISOString(), resumed: false });
    write("prepare.started", { investigationId: id, attemptId });
    writeFileSync(join(jobDir, "prepare.json"), artifact);
    write("prepare.receipt.json", { investigationId: id, attemptId, stage: "prepare", sha256: createHash("sha256").update(artifact).digest("hex") });
    let published = 0;
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: (job, _resume, signal) => runInvestigationProcess(process.execPath, ["-e", "process.exit(2)"], process.env, signal, { recordPath: join(directory, "worker.json"), key: job.key, stageDirectory: jobDir }),
      publish: async () => { published++; } });
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    assert.equal(published, 1);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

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

test("polling and investigation events record actual revisions, transitions and outcomes", async () => {
  const { readFileSync } = await import("node:fs");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [
      { number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: true },
    ], investigate: async () => ({ status: "blocked", reason: "offline cache unavailable" }) });
    await monitor.poll(); await monitor.work(); monitor.close();
    const events = readFileSync(join(directory, "monitor-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events[0].counts.discovered, 2);
    assert.equal(events[0].counts.eligible, 1);
    assert.deepEqual(events[0].revisions.map((r: { number: number }) => r.number), [1, 2]);
    assert.equal(events[0].transitions[0].to, "queued");
    assert.equal(events.at(-1).outcome, "blocked");
    assert.match(events.at(-1).reason, /offline cache/);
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

test("safe cleanup after a bounded failure allows independent queued work", async () => {
  const { UncertainWorkError } = await import("../src/monitor/monitor.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const started: number[] = [];
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: false }],
      reconcile: async () => {}, investigate: async job => { started.push(job.number); if (job.number === 1) throw new UncertainWorkError("timeout"); return { status: "completed" }; } });
    await monitor.poll(); await monitor.work(); await monitor.work();
    assert.deepEqual(started, [1, 2]);
    assert.deepEqual(monitor.snapshot().jobs.map(j => j.status), ["blocked", "completed"]);
    assert.match(monitor.snapshot().jobs[0]?.reason ?? "", /timeout/);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("dependency preparation receives the durable investigation identity for cleanup", async () => {
  const { runPrWorkflow } = await import("../src/workflow/pr-workflow.js");
  const { input, actions } = await import("./helpers/spec04-workflow-child.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    let preparedId = "", workflowId = "";
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 5, baseSha: a, headSha: b, draft: false }],
      investigate: async job => {
        const jobDir = join(directory, "job");
        const workflowActions = actions(jobDir);
        const run = await runPrWorkflow(jobDir, { ...input, expectedRevision: { baseSha: job.baseSha, headSha: job.headSha } }, { ...workflowActions, prepare: async (_input, _evidence, id) => { preparedId = id ?? ""; return { status: "blocked", reason: "fixture" }; } });
        workflowId = run.investigationId;
        return { status: "blocked" };
      } });
    await monitor.poll(); await monitor.work();
    assert.equal(preparedId, workflowId);
    assert.match(preparedId, /^[0-9a-f-]{36}$/);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a recorded orphan worker is stopped before queued work resumes", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { reconcileInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./helpers/monitor-owned-child.js", import.meta.url)), directory]);
    assert.equal(child.status, 79);
    let ran = 0;
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 2, baseSha: a, headSha: b, draft: false }],
      reconcile: async job => reconcileInvestigationProcess(join(directory, `${job.key}.worker.json`), job.key, join(directory, "missing-job")),
      investigate: async () => { ran++; return { status: "completed" }; } });
    await monitor.poll(); await monitor.work();
    assert.equal(ran, 1);
    assert.equal(monitor.snapshot().reconciliationError, undefined);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("reconciliation targets only the recorded investigation containers", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { reconcileInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const { UncertainWorkError } = await import("../src/monitor/monitor.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  const seen: string[] = [];
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: async job => {
        const jobDir = join(directory, "job"); mkdirSync(jobDir);
        const config = { repository: "owner/repo", number: 1, expectedRevision: { baseSha: a, headSha: b } };
        writeFileSync(join(jobDir, "configuration.json"), JSON.stringify(config));
        writeFileSync(join(jobDir, "identity.json"), JSON.stringify({ investigationId: "11111111-1111-4111-8111-111111111111", fingerprint: createHash("sha256").update(JSON.stringify(config)).digest("hex") }));
        writeFileSync(join(directory, "worker.json"), JSON.stringify({ version: 1, key: job.key, pid: 12345, start: "1", boot: "00000000-0000-4000-8000-000000000000" }));
        throw new UncertainWorkError("timeout");
      },
      reconcile: async job => reconcileInvestigationProcess(join(directory, "worker.json"), job.key, join(directory, "job"), async (_program, args) => { seen.push(args.join(" ")); return { code: 0, stdout: "", stderr: "", timedOut: false }; }),
    });
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    assert.equal(seen.length, 2);
    assert.ok(seen.every(line => line.includes("io.tenet.investigation=11111111-1111-4111-8111-111111111111")));
    assert.ok(seen[0]!.includes("io.tenet.role=base") && seen[1]!.includes("io.tenet.role=candidate"));
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("an overdue stage terminates its worker and records the stage limit", async () => {
  const { runInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const { mkdirSync } = await import("node:fs");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    const stageDirectory = join(directory, "job"); mkdirSync(stageDirectory);
    const monitor = createMonitor({ directory, repository: "owner/repo", timeoutMs: 5000, list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: async (job, _resume, signal) => runInvestigationProcess(process.execPath, ["-e", `require('fs').writeFileSync(${JSON.stringify(join(stageDirectory, "analyze.started"))}, JSON.stringify({startedAt:new Date().toISOString()})); setInterval(()=>{},1000)`], process.env, signal, { recordPath: join(directory, "worker.json"), key: job.key, stageDirectory, stageTimeoutMs: 100 }),
      reconcile: async () => {},
    });
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    assert.match(monitor.snapshot().jobs[0]?.reason ?? "", /analyze.*timeout/i);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("reused worker identity blocks cleanup and leaves other jobs queued", async () => {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { reconcileInvestigationProcess } = await import("../src/monitor/subprocess.js");
  const { UncertainWorkError } = await import("../src/monitor/monitor.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  try {
    let started = 0;
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }, { number: 2, baseSha: a, headSha: b, draft: false }],
      investigate: async job => { started++; writeFileSync(join(directory, "worker.json"), JSON.stringify({ version: 1, key: job.key, pid: process.pid, start: "1", boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() })); throw new UncertainWorkError("worker failed"); },
      reconcile: async job => reconcileInvestigationProcess(join(directory, "worker.json"), job.key, join(directory, "missing")),
    });
    await monitor.poll(); await monitor.work(); await monitor.work();
    assert.equal(started, 1);
    assert.match(monitor.snapshot().reconciliationError ?? "", /ambiguous/);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("watcher reconciles a lost report response without a duplicate comment", async () => {
  const { createHash, randomUUID } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { publishPrWorkflow } = await import("../src/workflow/publish-pr.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  const jobDir = join(directory, "job");
  let body = "", posts = 0, investigations = 0;
  const api = { actor: async () => 7, current: async () => ({ state: "open", draft: false, baseSha: a, headSha: b }),
    comments: async () => body ? [{ id: 9, authorId: 7, body }] : [],
    create: async (value: string): Promise<{ id: number }> => { posts++; body = value; throw new Error("response lost"); },
    update: async (id: number) => ({ id }) };
  try {
    const options = { directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: a, headSha: b, draft: false }],
      investigate: async () => {
        investigations++; mkdirSync(jobDir);
        const config = { repository: "owner/repo", number: 1, image: `maven@sha256:${"c".repeat(64)}`, expectedRevision: { baseSha: a, headSha: b } };
        const investigationId = "11111111-1111-4111-8111-111111111111";
        const attemptId = randomUUID();
        const write = (name: string, value: unknown) => writeFileSync(join(jobDir, name), JSON.stringify(value));
        const writeStage = (stage: string, value: unknown) => {
          const json = JSON.stringify(value);
          writeFileSync(join(jobDir, `${stage}.json`), json);
          write(`${stage}.started`, { investigationId, attemptId, startedAt: new Date().toISOString() });
          write(`${stage}.receipt.json`, { investigationId, attemptId, stage, sha256: createHash("sha256").update(json).digest("hex") });
        };
        write("configuration.json", config);
        write("identity.json", { investigationId, fingerprint: createHash("sha256").update(JSON.stringify(config)).digest("hex") });
        write(`attempt-${attemptId}.json`, { investigationId, attemptId, startedAt: new Date().toISOString(), resumed: false });
        writeStage("collect", { repository: "owner/repo", number: 1, baseSha: a, headSha: b, issues: [], issueReferencesTruncated: false });
        writeStage("prepare", { status: "blocked", reason: "offline" });
        return { status: "completed" as const };
      },
      publish: async () => { await publishPrWorkflow(jobDir, api, 7); },
    };
    let monitor = createMonitor(options);
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "publishing");
    monitor.close();
    monitor = createMonitor(options);
    await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
    assert.equal(posts, 1); assert.equal(investigations, 1);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("watcher reconciles a lost report after the PR changes without writing a stale comment", async () => {
  const { upsertReport } = await import("../src/github/report.js");
  const { readFileSync } = await import("node:fs");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  let current = { state: "open", draft: false, baseSha: a, headSha: b };
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
  let body = "", posts = 0;
  const report = { repository: "owner/repo", number: 1, baseSha: a, headSha: b, investigationId: "11111111-1111-4111-8111-111111111111", issueNumbers: [], issueReferencesTruncated: false, image: `maven@sha256:${"c".repeat(64)}`, status: "blocked" as const, reason: "missing_dependency" as const };
  const api = { actor: async () => 7, current: async () => current, comments: async () => body ? [{ id: 9, authorId: 7, body }] : [],
    create: async (value: string): Promise<{ id: number }> => { posts++; body = value; throw new Error("response lost"); }, update: async (id: number) => ({ id }) };
  try {
    const options = { directory, repository: "owner/repo", list: async () => revisions,
      investigate: async () => ({ status: "completed" as const }),
      publish: async () => { await upsertReport(join(directory, "publication"), report, api, 7); },
      reconcilePublication: async () => { await upsertReport(join(directory, "publication"), report, api, 7, undefined, { reconcileOnly: true }); } };
    let monitor = createMonitor(options);
    await monitor.poll(); await monitor.work(); monitor.close();
    revisions = [{ number: 1, baseSha: b, headSha: a, draft: false }];
    current = { ...current, baseSha: b, headSha: a };
    monitor = createMonitor(options);
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "superseded");
    assert.equal(posts, 1);
    const events = readFileSync(join(directory, "monitor-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(events.some(event => event.type === "publication_reconciled" && event.transitions?.some((transition: { from: string; to: string }) => transition.from === "blocked" && transition.to === "superseded")));
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

for (const returnsBeforeReconciliation of [true, false]) {
  test(`returning revision resumes a reconciled publication ${returnsBeforeReconciliation ? "before" : "after"} reconciliation`, async () => {
    const { upsertReport } = await import("../src/github/report.js");
    const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
    let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }];
    let body = "", posts = 0, investigations = 0;
    const report = { repository: "owner/repo", number: 1, baseSha: a, headSha: b, investigationId: "11111111-1111-4111-8111-111111111111", issueNumbers: [], issueReferencesTruncated: false, image: `maven@sha256:${"c".repeat(64)}`, status: "blocked" as const, reason: "missing_dependency" as const };
    const api = { actor: async () => 7, current: async () => ({ state: "open", draft: false, baseSha: revisions[0]!.baseSha, headSha: revisions[0]!.headSha }),
      comments: async () => body ? [{ id: 9, authorId: 7, body }] : [],
      create: async (value: string): Promise<{ id: number }> => { posts++; body = value; throw new Error("response lost"); }, update: async (id: number) => ({ id }) };
    try {
      const options = { directory, repository: "owner/repo", list: async () => revisions,
        investigate: async () => { investigations++; return { status: "completed" as const }; },
        publish: async () => { await upsertReport(join(directory, "publication"), report, api, 7); },
        reconcilePublication: async () => { await upsertReport(join(directory, "publication"), report, api, 7, undefined, { reconcileOnly: true }); } };
      let monitor = createMonitor(options);
      await monitor.poll(); await monitor.work();
      revisions = [{ number: 1, baseSha: b, headSha: a, draft: false }]; await monitor.poll();
      if (returnsBeforeReconciliation) { revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }]; await monitor.poll(); }
      await monitor.work(); monitor.close();
      monitor = createMonitor(options);
      revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }]; await monitor.poll(); await monitor.work();
      assert.equal(monitor.snapshot().jobs[0]?.status, "completed");
      assert.equal(investigations, 1); assert.equal(posts, 1);
      monitor.close();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}

test("stale uncertain publication with no matching remote comment remains blocked", async () => {
  const { upsertReport } = await import("../src/github/report.js");
  const directory = mkdtempSync(join(tmpdir(), "tenet-monitor-"));
  const report = { repository: "owner/repo", number: 1, baseSha: a, headSha: b, investigationId: "11111111-1111-4111-8111-111111111111", issueNumbers: [], issueReferencesTruncated: false, image: `maven@sha256:${"c".repeat(64)}`, status: "blocked" as const, reason: "missing_dependency" as const };
  let revisions = [{ number: 1, baseSha: a, headSha: b, draft: false }], posts = 0;
  const api = { actor: async () => 7, current: async () => ({ state: "open", draft: false, baseSha: a, headSha: b }), comments: async () => [],
    create: async (): Promise<{ id: number }> => { posts++; throw new Error("response lost"); }, update: async (id: number) => ({ id }) };
  try {
    const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => revisions,
      investigate: async () => ({ status: "completed" }),
      publish: async () => { await upsertReport(join(directory, "publication"), report, api, 7); },
      reconcilePublication: async () => { await upsertReport(join(directory, "publication"), report, api, 7, undefined, { reconcileOnly: true }); } });
    await monitor.poll(); await monitor.work();
    revisions = [{ number: 1, baseSha: b, headSha: a, draft: false }];
    await monitor.poll(); await monitor.work();
    assert.equal(monitor.snapshot().jobs[0]?.status, "blocked");
    assert.match(monitor.snapshot().jobs[0]?.reason ?? "", /uncertain/i);
    assert.equal(posts, 1);
    monitor.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a short GitHub page with a next link does not truncate discovery", async () => {
  const { listOpenPullRequests } = await import("../src/monitor/github.js");
  let calls = 0;
  const rows = await listOpenPullRequests("owner/repo", async () => {
    calls++;
    const number = calls;
    return { status: 200, body: JSON.stringify([{ number, state: "open", draft: false, base: { sha: a }, head: { sha: b } }]),
      ...(calls === 1 ? { link: '<https://api.github.com/repos/owner/repo/pulls?state=open&per_page=100&page=2>; rel="next"' } : {}) };
  });
  assert.deepEqual(rows.map(row => row.number), [1, 2]);
});
