import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildShiftReport, writeShiftReport } from "../src/report/shift-report.js";
import { readShiftReportConfig } from "../scripts/report-shift.js";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

test("empty shift reports null UTC window, zero elapsed runtime, idleOnly warning, and writes 0600 artifacts", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-empty-"));
  try {
    const built = buildShiftReport({ dataDirectory });
    assert.equal(built.summary.shiftStartUtc, null);
    assert.equal(built.summary.shiftEndUtc, null);
    assert.equal(built.summary.elapsedMs, 0);
    assert.equal(built.summary.idleOnly, true);
    assert.equal(built.summary.events.total, 0);
    assert.equal(built.summary.events.polling, 0);
    assert.equal(built.summary.events.activeWork, 0);
    assert.equal(built.summary.events.investigationsStarted, 0);
    assert.equal(built.summary.events.skippedMalformedLines, 0);
    assert.equal(built.summary.jobs.length, 0);
    assert.equal(built.summary.usage.costStatus, "unknown");
    assert.equal(built.summary.usage.knownCostUsd, null);
    assert.equal(built.summary.usage.estimatedCostUsd, null);
    assert.equal(built.summary.usage.dollarCapEnforced, false);
    assert.match(built.markdown, /idle-only/i);
    assert.match(built.markdown, /organizer/i);
    assert.match(built.markdown, /no hard dollar cap/i);

    const reportDirectory = join(dataDirectory, "monitor", "reports");
    const written = writeShiftReport({ dataDirectory, reportDirectory });
    assert.equal(written.summaryPath, join(reportDirectory, "shift-summary.json"));
    assert.equal(written.markdownPath, join(reportDirectory, "morning-report.md"));
    assert.equal(statSync(written.summaryPath).mode & 0o777, 0o600);
    assert.equal(statSync(written.markdownPath).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(written.summaryPath, "utf8"));
    assert.deepEqual(parsed, written.summary);
    assert.equal(readFileSync(written.markdownPath, "utf8"), written.markdown);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("reads all monitor-events.jsonl entries past monitor.json 100-event cap, handles out-of-order timestamps, malformed trailing line, and distinguishes polling from active work", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-events-"));
  const monitorDirectory = join(dataDirectory, "monitor");
  mkdirSync(monitorDirectory, { recursive: true });
  try {
    const baseMs = Date.parse("2026-12-22T01:00:00.000Z");
    const lines: string[] = [];
    // 105 poll events + 1 poll_failed + 1 investigation start (running) + 1 investigation start (ready_to_publish) + 1 publication_started + 1 investigation_finished
    // Place an out-of-order earliest timestamp later in the log and latest earlier.
    for (let i = 0; i < 105; i++) {
      const ts =
        i === 0
          ? "2026-12-22T07:30:00.000Z"
          : i === 50
            ? "2026-12-22T00:30:00.000Z"
            : new Date(baseMs + i * 60_000).toISOString();
      lines.push(JSON.stringify({ timestamp: ts, type: "poll" }));
    }
    lines.push(JSON.stringify({ timestamp: "2026-12-22T02:00:00.000Z", type: "poll_failed", reason: "rate limit" }));
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-22T03:00:00.000Z",
        type: "investigation_started",
        key: "job-1",
        transitions: [{ key: "job-1", from: "queued", to: "running" }],
      }),
    );
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-22T03:10:00.000Z",
        type: "investigation_started",
        key: "job-1",
        transitions: [{ key: "job-1", from: "ready_to_publish", to: "ready_to_publish" }],
      }),
    );
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-22T03:11:00.000Z",
        type: "publication_started",
        key: "job-1",
        transitions: [{ key: "job-1", from: "ready_to_publish", to: "publishing" }],
      }),
    );
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-22T03:12:00.000Z",
        type: "investigation_finished",
        key: "job-1",
        outcome: "completed",
      }),
    );
    lines.push('{"timestamp":"2026-12-22T07:31:00.000Z","type":"poll"'); // truncated trailing line

    writeFileSync(join(monitorDirectory, "monitor-events.jsonl"), lines.join("\n"));
    writeFileSync(
      join(monitorDirectory, "monitor.json"),
      JSON.stringify({
        version: 1,
        repository: "owner/repo",
        jobs: [],
        events: Array.from({ length: 100 }, (_, i) => ({
          timestamp: new Date(baseMs + i * 60_000).toISOString(),
          type: "poll",
        })),
      }),
    );

    const { summary, markdown } = buildShiftReport({ dataDirectory });
    assert.equal(summary.repository, "owner/repo");
    assert.equal(summary.shiftStartUtc, "2026-12-22T00:30:00.000Z");
    assert.equal(summary.shiftEndUtc, "2026-12-22T07:30:00.000Z");
    assert.equal(summary.elapsedMs, 7 * 60 * 60 * 1000);
    assert.equal(summary.idleOnly, false);
    assert.equal(summary.events.total, 110);
    assert.equal(summary.events.polling, 106);
    assert.equal(summary.events.polls, 105);
    assert.equal(summary.events.pollFailures, 1);
    assert.equal(summary.events.activeWork, 4);
    assert.equal(summary.events.investigationsStarted, 1);
    assert.equal(summary.events.investigationPublicationsStarted, 1);
    assert.equal(summary.events.publicationStarted, 1);
    assert.equal(summary.events.investigationsFinished, 1);
    assert.equal(summary.events.skippedMalformedLines, 1);
    assert.equal(summary.events.monitorStateEventCount, 100);
    assert.ok(summary.warnings.some((w) => /malformed/i.test(w)));
    assert.doesNotMatch(markdown, /idle-only monitoring is not claimed/i);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const HASH_D = "d".repeat(64);

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function writeStage(jobDir: string, stage: string, investigationId: string, attemptId: string, payload: unknown): void {
  writeJson(join(jobDir, `${stage}.started`), { investigationId, attemptId, startedAt: "2026-12-22T01:00:00.000Z" });
  writeJson(join(jobDir, `${stage}.json`), payload);
  writeJson(join(jobDir, `${stage}.receipt.json`), { investigationId, attemptId, stage, sha256: HASH_D });
}

test("completed shift surfaces job evidence, human-review items, existing suites separate from CI, repair, and ready vs pending proposals while not treating worker markers as interrupted", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-complete-"));
  const monitorDir = join(dataDirectory, "monitor");
  const jobsDir = join(monitorDir, "jobs");
  const workersDir = join(monitorDir, "workers");
  const job1Key = "pr-1-aaaa";
  const job2Key = "pr-2-bbbb";
  const job1Dir = join(jobsDir, job1Key);
  const job2Dir = join(jobsDir, job2Key);
  const extRepairDir = join(dataDirectory, "external-repair-job1");
  const extProposalDir = join(dataDirectory, "external-proposal-job1");
  mkdirSync(join(job1Dir, "publication"), { recursive: true });
  mkdirSync(join(job2Dir, "proposal"), { recursive: true });
  mkdirSync(workersDir, { recursive: true });
  mkdirSync(extRepairDir, { recursive: true });
  mkdirSync(extProposalDir, { recursive: true });

  try {
    writeFileSync(
      join(monitorDir, "monitor-events.jsonl"),
      [
        JSON.stringify({ timestamp: "2026-12-22T01:00:00.000Z", type: "poll" }),
        JSON.stringify({
          timestamp: "2026-12-22T01:01:00.000Z",
          type: "investigation_started",
          key: job1Key,
          transitions: [{ key: job1Key, from: "queued", to: "running" }],
        }),
        JSON.stringify({
          timestamp: "2026-12-22T01:20:00.000Z",
          type: "investigation_finished",
          key: job1Key,
          outcome: "completed",
        }),
      ].join("\n"),
    );
    writeJson(join(monitorDir, "monitor.json"), {
      version: 1,
      repository: "owner/repo",
      events: [],
      jobs: [
        { repository: "owner/repo", number: 1, baseSha: SHA_A, headSha: SHA_B, key: job1Key, status: "completed" },
        { repository: "owner/repo", number: 2, baseSha: SHA_A, headSha: SHA_C, key: job2Key, status: "completed" },
      ],
    });
    // Completed job retains its worker marker on disk; must NOT mark shift interrupted.
    writeJson(join(workersDir, `${job1Key}.json`), { version: 1, key: job1Key, pid: 12345, start: "99", boot: "boot-id" });

    // Job 1: full pipeline + verified repair + READY proposal
    writeJson(join(job1Dir, "identity.json"), { investigationId: "inv-1", fingerprint: HASH_D });
    writeJson(join(job1Dir, "attempt-1.json"), { investigationId: "inv-1", attemptId: "att-1", startedAt: "2026-12-22T01:01:00.000Z", resumed: false, omegaRunId: "omega-run-1" });
    writeStage(job1Dir, "collect", "inv-1", "att-1", {
      repository: "owner/repo",
      number: 1,
      baseSha: SHA_A,
      headSha: SHA_B,
      checks: { available: true, items: [{ name: "ci", status: "completed", conclusion: "success" }] },
      commitStatus: { available: true, items: [{ context: "sonar", state: "success" }] },
    });
    writeStage(job1Dir, "prepare", "inv-1", "att-1", { status: "ready" });
    writeStage(job1Dir, "analyze", "inv-1", "att-1", { selected: [{ scenario: { id: "s1" } }], omitted: [{ scenario: { id: "s2" } }], coverage: "1 of 2" });
    writeStage(job1Dir, "generate", "inv-1", "att-1", []);
    writeStage(job1Dir, "execute", "inv-1", "att-1", {
      suites: { base: { code: 0, timedOut: false }, candidate: { code: 1, timedOut: false } },
      generated: { outcomes: [{ path: "src/test/java/T.java", base: "passed", candidate: "test_failure" }] },
    });
    writeStage(job1Dir, "investigate", "inv-1", "att-1", {
      status: "complete",
      findings: [
        { scenarioId: "s1", classification: "confirmed_regression", action: "Apply authorized repair" },
        { scenarioId: "s3", classification: "ambiguous", action: "Human decision needed" },
      ],
    });
    writeJson(join(job1Dir, "publication", "publication-receipt.json"), { id: 42, action: "created", digest: HASH_D });
    const patchPath = join(extRepairDir, "attempt-1.patch");
    writeFileSync(patchPath, "--- a/Foo.java\n+++ b/Foo.java\n");
    writeJson(join(extRepairDir, "repair-summary.json"), {
      status: "verified_locally",
      localVerification: "passed",
      remoteChecks: { status: "unavailable", reason: "Not pushed yet" },
      winningAttempt: 1,
      attempts: [{ attempt: 1 }],
      patchPath,
      patchSha256: HASH_D,
      autoMerge: false,
      contributorBranchModified: false,
    });
    writeJson(join(extProposalDir, "proposal-receipt.json"), {
      proposalBranch: "tenet/proposal/pr-1",
      commitSha: SHA_C,
      url: "https://github.com/owner/repo/tree/tenet/proposal/pr-1",
      action: "created",
      remoteChecks: {
        status: "passed",
        qualityGateStatus: "passed",
        missingChecks: [],
        failedChecks: [],
        pendingChecks: [],
        reasons: [],
      },
      ready: true,
      commentLinked: true,
      commentId: 42,
      commentAction: "updated",
      autoMerge: false,
      contributorBranchModified: false,
    });

    // Job 2: proposal exists but remote checks are PENDING -> not verified ready
    writeJson(join(job2Dir, "identity.json"), { investigationId: "inv-2", fingerprint: HASH_D });
    writeJson(join(job2Dir, "proposal", "proposal-receipt.json"), {
      proposalBranch: "tenet/proposal/pr-2",
      commitSha: SHA_C,
      url: "https://github.com/owner/repo/tree/tenet/proposal/pr-2",
      action: "created",
      remoteChecks: {
        status: "pending",
        qualityGateStatus: "pending",
        missingChecks: ["sonar"],
        failedChecks: [],
        pendingChecks: [],
        reasons: ["sonar has not reported yet"],
      },
      ready: false,
      commentLinked: true,
      autoMerge: false,
      contributorBranchModified: false,
    });

    const { summary, markdown } = buildShiftReport({
      dataDirectory,
      repairDirectories: { [job1Key]: extRepairDir },
      proposalDirectories: { [job1Key]: extProposalDir },
      requiredChecks: ["ci"],
      requiredQualityGate: "sonar",
    });

    assert.equal(summary.interrupted, false);
    assert.equal(summary.workers.length, 1);

    const job1 = summary.jobs.find((j) => j.key === job1Key)!;
    assert.equal(job1.investigationId, "inv-1");
    assert.equal(job1.attempts.count, 1);
    assert.equal(job1.attempts.resumedCount, 0);
    assert.deepEqual(job1.attempts.omegaRunIds, ["omega-run-1"]);
    assert.equal(job1.scenarios?.selectedCount, 1);
    assert.equal(job1.scenarios?.omittedCount, 1);
    assert.equal(job1.existingSuites?.base?.code, 0);
    assert.equal(job1.existingSuites?.candidate?.code, 1);
    assert.equal(job1.collectRemoteChecks?.status, "passed");
    assert.equal(job1.findings?.byClassification.confirmed_regression, 1);
    assert.equal(job1.findings?.byClassification.ambiguous, 1);
    assert.equal(job1.findings?.humanReviewItems.length, 2);
    assert.equal(job1.publication.status, "published");
    assert.equal(job1.repair?.localVerification, "passed");
    assert.equal(job1.repair?.remoteChecks?.status, "unavailable");
    assert.equal(job1.repair?.patchPath, patchPath);
    assert.equal(job1.repair?.autoMerge, false);
    assert.equal(job1.proposal?.ready, true);
    assert.equal(job1.ciOrGateState, "passed");
    assert.ok(job1.evidencePaths.includes(patchPath));

    const job2 = summary.jobs.find((j) => j.key === job2Key)!;
    assert.equal(job2.proposal?.ready, false);
    assert.equal(job2.ciOrGateState, "pending");
    assert.notEqual(job2.ciOrGateState, "passed");

    assert.match(markdown, /separate from remote CI\/quality gates/i);
    assert.match(markdown, /Human review required/);
    assert.match(markdown, /not verified ready/);
    assert.match(markdown, /ready \(human review required\)/);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("blocked shift never reports raw, unconfigured, pending, unavailable, or failed remote checks as passed", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-blocked-"));
  const monitorDir = join(dataDirectory, "monitor");
  const jobsDir = join(monitorDir, "jobs");
  const rawJobDir = join(jobsDir, "job-raw");
  const failedJobDir = join(jobsDir, "job-failed");
  mkdirSync(join(rawJobDir, "publication"), { recursive: true });
  mkdirSync(join(failedJobDir, "proposal"), { recursive: true });
  try {
    writeJson(join(monitorDir, "monitor.json"), {
      version: 1,
      repository: "owner/repo",
      events: [],
      jobs: [
        { repository: "owner/repo", number: 1, baseSha: SHA_A, headSha: SHA_B, key: "job-raw", status: "blocked", reason: "offline cache missing" },
        { repository: "owner/repo", number: 2, baseSha: SHA_A, headSha: SHA_C, key: "job-failed", status: "blocked", reason: "gate failed" },
      ],
    });
    // Raw GitHub JSON shape in collect.json must NOT evaluate as "passed"
    writeJson(join(rawJobDir, "collect.json"), {
      repository: "owner/repo",
      number: 1,
      baseSha: SHA_A,
      headSha: SHA_B,
      checks: { total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] },
      commitStatus: { state: "success", statuses: [{ context: "sonar", state: "success" }] },
    });
    writeJson(join(rawJobDir, "prepare.json"), { status: "blocked", reason: "missing Maven dependency" });
    writeJson(join(rawJobDir, "publication", "publication-blocker.json"), { reason: "rate limited" });
    writeJson(join(failedJobDir, "proposal", "proposal-blocker.json"), {
      proposalBranch: "tenet/proposal/pr-2",
      reason: "required gate failed",
    });
    writeJson(join(failedJobDir, "proposal", "proposal-receipt.json"), {
      proposalBranch: "tenet/proposal/pr-2",
      commitSha: SHA_C,
      url: "https://github.com/owner/repo/tree/tenet/proposal/pr-2",
      action: "created",
      remoteChecks: {
        status: "failed",
        qualityGateStatus: "failed",
        missingChecks: [],
        failedChecks: ["sonar"],
        pendingChecks: [],
        reasons: ["sonar concluded failure"],
      },
      ready: false,
      commentLinked: false,
      autoMerge: false,
      contributorBranchModified: false,
    });

    const configured = buildShiftReport({
      dataDirectory,
      requiredChecks: ["ci"],
      requiredQualityGate: "sonar",
    });
    const rawJob = configured.summary.jobs.find((j) => j.key === "job-raw")!;
    assert.equal(rawJob.collectRemoteChecks?.status, "unavailable");
    assert.equal(rawJob.ciOrGateState, "unavailable");
    assert.equal(rawJob.prepare?.status, "blocked");
    assert.equal(rawJob.publication.status, "blocked");
    assert.equal(rawJob.publication.blockerReason, "rate limited");

    const failedJob = configured.summary.jobs.find((j) => j.key === "job-failed")!;
    assert.equal(failedJob.ciOrGateState, "failed");
    assert.equal(failedJob.proposal?.blockerReason, "required gate failed");

    const unconfigured = buildShiftReport({ dataDirectory });
    assert.equal(unconfigured.summary.jobs.find((j) => j.key === "job-raw")!.collectRemoteChecks?.status, "unavailable");
    assert.match(configured.markdown, /Proposal blocker: required gate failed/);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("interrupted and restarted shift detects activeKey, resumed attempts, unclosed started stage, publicationReconciliation, and reconciliationError", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-interrupted-"));
  const monitorDir = join(dataDirectory, "monitor");
  const jobDir = join(monitorDir, "jobs", "job-int");
  mkdirSync(jobDir, { recursive: true });
  try {
    writeJson(join(monitorDir, "monitor.json"), {
      version: 1,
      repository: "owner/repo",
      activeKey: "job-int",
      reconciliationError: "container cleanup timed out",
      events: [],
      jobs: [
        {
          repository: "owner/repo",
          number: 7,
          baseSha: SHA_A,
          headSha: SHA_B,
          key: "job-int",
          status: "running",
          publicationReconciliation: true,
        },
      ],
    });
    writeJson(join(jobDir, "identity.json"), { investigationId: "inv-int", fingerprint: HASH_D });
    writeJson(join(jobDir, "attempt-a.json"), { investigationId: "inv-int", attemptId: "att-a", resumed: false, omegaRunId: "omega-1" });
    writeJson(join(jobDir, "attempt-b.json"), { investigationId: "inv-int", attemptId: "att-b", resumed: true, omegaRunId: "omega-2" });
    writeStage(jobDir, "collect", "inv-int", "att-a", { repository: "owner/repo", number: 7, baseSha: SHA_A, headSha: SHA_B });
    writeJson(join(jobDir, "execute.started"), { investigationId: "inv-int", attemptId: "att-b", startedAt: "2026-12-22T02:00:00.000Z" });

    const { summary, markdown } = buildShiftReport({ dataDirectory });
    assert.equal(summary.interrupted, true);
    assert.equal(summary.activeKey, "job-int");
    assert.equal(summary.reconciliationError, "container cleanup timed out");
    const job = summary.jobs[0]!;
    assert.equal(job.interrupted, true);
    assert.equal(job.attempts.count, 2);
    assert.equal(job.attempts.resumedCount, 1);
    assert.deepEqual(job.attempts.omegaRunIds, ["omega-1", "omega-2"]);
    assert.deepEqual(job.unclosedStartedStages, ["execute"]);
    assert.equal(job.stages.collect?.status, "completed");
    assert.equal(job.stages.execute?.status, "interrupted");
    assert.equal(job.publicationReconciliation, true);
    assert.match(markdown, /Interrupted state detected: \*\*yes\*\*/);
    assert.match(markdown, /Unclosed started stages \(interrupted\): execute/);
    assert.match(markdown, /Publication reconciliation required: \*\*yes\*\*/);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("model usage and cost reporting defaults missing stage to analyze and distinguishes unknown, actual, BYOK partial, and dollarCapEnforced=false", () => {
  const mkCase = (entries: unknown[]) => {
    const dir = mkdtempSync(join(tmpdir(), "tenet-shift-usage-"));
    const jobDir = join(dir, "monitor", "jobs", "job-u");
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, "model-usage.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n"));
    return dir;
  };
  const unknownDir = mkCase([
    { model: "m1", usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 5, totalTokens: 125 }, estimatedCostUsd: null, status: "completed" },
    { model: "m1", stage: "investigate", usage: null, estimatedCostUsd: null, status: "failed" },
  ]);
  const actualDir = mkCase([
    { model: "m1", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.0125 }, estimatedCostUsd: null, status: "completed" },
    { model: "m1", stage: "investigate", usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, providerReportedCost: 0.025 }, estimatedCostUsd: null, status: "completed" },
  ]);
  const byokDir = mkCase([
    { model: "m1", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, providerReportedCost: 0.002, providerReportedByok: true }, estimatedCostUsd: null, status: "completed" },
  ]);
  const partialDir = mkCase([
    { model: "m1", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.01 }, estimatedCostUsd: null, status: "completed" },
    { model: "m1", stage: "investigate", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, estimatedCostUsd: null, status: "completed" },
  ]);
  try {
    const u1 = buildShiftReport({ dataDirectory: unknownDir }).summary.usage;
    assert.equal(u1.calls, 2);
    assert.equal(u1.failedCalls, 1);
    assert.equal(u1.callsWithoutUsage, 1);
    assert.equal(u1.byStage.analyze?.calls, 1);
    assert.equal(u1.byStage.investigate?.failedCalls, 1);
    assert.equal(u1.totalTokens, 125);
    assert.equal(u1.costStatus, "unknown");
    assert.equal(u1.knownCostUsd, null);
    assert.equal(u1.estimatedCostUsd, null);
    assert.equal(u1.dollarCapEnforced, false);

    const u2 = buildShiftReport({ dataDirectory: actualDir }).summary.usage;
    assert.equal(u2.costStatus, "actual");
    assert.equal(u2.knownCostUsd, 0.0375);
    assert.equal(u2.dollarCapEnforced, false);

    const u3 = buildShiftReport({ dataDirectory: byokDir }).summary.usage;
    assert.equal(u3.costStatus, "partial");
    assert.equal(u3.hasPartialByokCost, true);
    assert.equal(u3.knownCostUsd, 0.002);
    assert.equal(u3.dollarCapEnforced, false);

    const u4 = buildShiftReport({ dataDirectory: partialDir }).summary.usage;
    assert.equal(u4.costStatus, "partial");
    assert.equal(u4.knownCostUsd, 0.01);
    assert.equal(u4.dollarCapEnforced, false);
  } finally {
    rmSync(unknownDir, { recursive: true, force: true });
    rmSync(actualDir, { recursive: true, force: true });
    rmSync(byokDir, { recursive: true, force: true });
    rmSync(partialDir, { recursive: true, force: true });
  }
});

test("rejects symlinks safely, redacts secrets in both JSON and Markdown, and escapes untrusted Markdown/HTML", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-security-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "tenet-shift-outside-"));
  const monitorDir = join(dataDirectory, "monitor");
  const jobDir = join(monitorDir, "jobs", "job-sec");
  mkdirSync(jobDir, { recursive: true });
  const envSecret = "super-secret-value-987654321";
  const tokenPattern = "ghp_1234567890abcdefghijklmnop";
  try {
    const outsideFile = join(outsideDir, "secret.json");
    writeFileSync(outsideFile, JSON.stringify({ reason: "SHOULD_NOT_BE_READ" }));
    symlinkSync(outsideFile, join(jobDir, "prepare.json"));

    writeJson(join(monitorDir, "monitor.json"), {
      version: 1,
      repository: "owner/repo",
      events: [],
      jobs: [
        {
          repository: "owner/repo",
          number: 9,
          baseSha: SHA_A,
          headSha: SHA_B,
          key: "job-sec",
          status: "blocked",
          reason: `<script>alert(1)</script> [click](https://evil.example) ${envSecret} ${tokenPattern}\n# injected`,
        },
      ],
    });
    writeFileSync(
      join(jobDir, "errors.jsonl"),
      JSON.stringify({
        timestamp: "2026-12-22T01:00:00.000Z",
        stage: "analyze",
        error: { name: "Error", message: `Bearer ${envSecret} leaked` },
      }),
    );

    const { summary, markdown } = buildShiftReport({
      dataDirectory,
      env: { MY_CUSTOM_SECRET: envSecret },
    });
    const jsonText = JSON.stringify(summary);
    assert.ok(!jsonText.includes("SHOULD_NOT_BE_READ"));
    assert.ok(!jsonText.includes(envSecret));
    assert.ok(!jsonText.includes(tokenPattern));
    assert.ok(!markdown.includes(envSecret));
    assert.ok(!markdown.includes(tokenPattern));
    assert.ok(!markdown.includes("<script>"));
    assert.match(markdown, /&lt;script&gt;/);
    assert.ok(!markdown.includes("\n# injected"));
    assert.ok(summary.warnings.some((w) => /symlink/i.test(w)));
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("inconsistent proposal receipt claiming passed with missing checks or non-passing gate is downgraded to unavailable", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-inconsistent-"));
  const jobDir = join(dataDirectory, "monitor", "jobs", "job-bad");
  mkdirSync(join(jobDir, "proposal"), { recursive: true });
  try {
    writeJson(join(jobDir, "proposal", "proposal-receipt.json"), {
      proposalBranch: "tenet/proposal/pr-1",
      commitSha: SHA_C,
      url: "https://github.com/owner/repo/tree/tenet/proposal/pr-1",
      action: "created",
      remoteChecks: {
        status: "passed",
        qualityGateStatus: "pending",
        missingChecks: ["sonar"],
        failedChecks: [],
        pendingChecks: [],
        reasons: [],
      },
      ready: true,
      commentLinked: false,
      autoMerge: false,
      contributorBranchModified: false,
    });
    const { summary } = buildShiftReport({ dataDirectory });
    assert.equal(summary.jobs[0]?.ciOrGateState, "unavailable");
    assert.equal(summary.jobs[0]?.proposal?.remoteChecks?.status, "unavailable");
    assert.equal(summary.jobs[0]?.proposal?.ready, false);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("CLI report-shift parses env config, rejects invalid input, and writes report files", () => {
  assert.throws(() => readShiftReportConfig({}), /TENET_DATA_DIRECTORY is required/);
  assert.throws(
    () => readShiftReportConfig({ TENET_DATA_DIRECTORY: "/tmp/x", TENET_REPAIR_DIRECTORIES: "not-json" }),
    /TENET_REPAIR_DIRECTORIES/,
  );

  const dataDirectory = mkdtempSync(join(tmpdir(), "tenet-shift-cli-"));
  const reportDirectory = join(dataDirectory, "custom-reports");
  const scriptPath = resolve("dist/scripts/report-shift.js");
  try {
    const parsed = readShiftReportConfig({
      TENET_DATA_DIRECTORY: dataDirectory,
      TENET_REPORT_DIRECTORY: reportDirectory,
      TENET_REQUIRED_CHECKS: "ci, lint",
      TENET_REQUIRED_QUALITY_GATE: "sonar",
      TENET_REPAIR_DIRECTORIES: JSON.stringify({ "job-1": join(dataDirectory, "r1") }),
      TENET_PROPOSAL_DIRECTORIES: JSON.stringify({ "job-1": join(dataDirectory, "p1") }),
    });
    assert.deepEqual(parsed.requiredChecks, ["ci", "lint"]);
    assert.equal(parsed.requiredQualityGate, "sonar");
    assert.equal(parsed.reportDirectory, reportDirectory);

    const output = execFileSync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        TENET_DATA_DIRECTORY: dataDirectory,
        TENET_REPORT_DIRECTORY: reportDirectory,
      },
      encoding: "utf8",
    });
    assert.match(output, /Shift report written:/);
    assert.equal(statSync(join(reportDirectory, "shift-summary.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(reportDirectory, "morning-report.md")).mode & 0o777, 0o600);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});
