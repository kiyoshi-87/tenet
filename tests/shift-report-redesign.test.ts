import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildShiftReport } from "../src/report/shift-report.js";

const BASE_SHA = "d15d84bb044cc0312ecb0ea6b65e5c735ce75f8e";
const PR9_HEAD = "29a15616224a2d6afbe794716ec47c8ebec55dfc";
const PR8_HEAD = "abdede087acf37edc6218bf006a23c4414ff8a40";
const PR7_HEAD = "75f2318a290d895b981fb63ab0b7014e7d72e977";
const PR9_KEY = "9df85180537ba03bbfba6931e139d8eea7baf8469923ce70672cc5366007f630";
const PR8_KEY = "a395f1c8d1be6f8c63ec869bf440746cfbfbde856aa7eac977a87e0e1c674a49";
const PR7_KEY = "c917e14a213ba170c5daf9e8d91591cf2e65f7e1125f65961a007ed958a6c4d8";
const PROPOSAL_SHA = "616fb580dc08d6afa771059db36140b675ce0720";
const PATCH_SHA = "53766a979f6389b129501bfce915bb02e512b7b6ec07fd6f857f244b70391e4e";
const SIG = "240361893e7840ecb579a13d5e669be36b70a57659746189a570fdc3b20297ad";

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function buildOvernightRegressionFixture(): {
  root: string;
  dataDirectory: string;
  repairDir: string;
  proposalDir: string;
} {
  const root = mkdtempSync(join(tmpdir(), "tenet-overnight-regression-"));
  const dataDirectory = join(root, "ticket09-night-shift-v2");
  const monitorDir = join(dataDirectory, "monitor");
  const jobsDir = join(monitorDir, "jobs");
  const pr9Dir = join(jobsDir, PR9_KEY);
  const pr8Dir = join(jobsDir, PR8_KEY);
  const pr7Dir = join(jobsDir, PR7_KEY);
  const repairDir = join(root, "ticket09-pr9-repair", "repair");
  const proposalDir = join(root, "ticket09-pr9-repair", "proposal");

  for (const dir of [join(pr9Dir, "publication"), pr8Dir, pr7Dir, repairDir, proposalDir]) {
    mkdirSync(dir, { recursive: true });
  }

  // Non-job .tenet-guard markers matching the real overnight run layout.
  writeFileSync(join(jobsDir, `${PR9_KEY}.tenet-guard`), "");
  writeFileSync(join(jobsDir, `${PR8_KEY}.tenet-guard`), "");
  writeFileSync(join(jobsDir, `${PR7_KEY}.tenet-guard`), "");

  const startMs = Date.parse("2026-12-22T19:52:00.771Z");
  const events: unknown[] = [];
  events.push({ timestamp: "2026-12-22T19:52:00.771Z", type: "poll" });
  events.push({
    timestamp: "2026-12-22T19:52:00.781Z",
    type: "investigation_started",
    key: PR9_KEY,
    transitions: [{ key: PR9_KEY, from: "queued", to: "running" }],
  });
  events.push({
    timestamp: "2026-12-22T19:54:10.478Z",
    type: "publication_ready",
    key: PR9_KEY,
  });
  events.push({ timestamp: "2026-12-22T19:54:20.976Z", type: "poll_failed", reason: "fetch failed" });
  events.push({ timestamp: "2026-12-22T19:54:21.008Z", type: "investigation_finished", key: PR9_KEY, outcome: "ready_to_publish" });
  events.push({ timestamp: "2026-12-22T19:54:21.015Z", type: "investigation_started", key: PR8_KEY, transitions: [{ key: PR8_KEY, from: "queued", to: "running" }] });
  events.push({ timestamp: "2026-12-22T19:54:34.316Z", type: "investigation_finished", key: PR8_KEY, outcome: "blocked" });
  events.push({ timestamp: "2026-12-22T19:54:34.329Z", type: "investigation_started", key: PR7_KEY, transitions: [{ key: PR7_KEY, from: "queued", to: "running" }] });
  events.push({ timestamp: "2026-12-22T19:54:46.522Z", type: "investigation_finished", key: PR7_KEY, outcome: "blocked" });
  events.push({ timestamp: "2026-12-22T20:00:15.576Z", type: "poll" });
  events.push({ timestamp: "2026-12-22T20:00:16.807Z", type: "publication_started", key: PR9_KEY });
  events.push({ timestamp: "2026-12-22T20:00:20.911Z", type: "investigation_finished", key: PR9_KEY, outcome: "completed" });
  // Interleaved poll failures followed by a trailing unrecovered failure.
  events.push({ timestamp: new Date(startMs + 60 * 60_000).toISOString(), type: "poll_failed", reason: "fetch failed" });
  events.push({ timestamp: new Date(startMs + 62 * 60_000).toISOString(), type: "poll" });
  events.push({ timestamp: "2026-12-23T02:53:29.567Z", type: "poll_failed", reason: "fetch failed" });
  writeFileSync(join(monitorDir, "monitor-events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");

  writeJson(join(monitorDir, "monitor.json"), {
    version: 1,
    repository: "kiyoshi-87/dev-radar",
    events: [],
    jobs: [
      {
        repository: "kiyoshi-87/dev-radar",
        number: 9,
        baseSha: BASE_SHA,
        headSha: PR9_HEAD,
        key: PR9_KEY,
        status: "completed",
        publicationOutcome: "completed",
      },
      {
        repository: "kiyoshi-87/dev-radar",
        number: 8,
        baseSha: BASE_SHA,
        headSha: PR8_HEAD,
        key: PR8_KEY,
        status: "blocked",
        reason: "Investigation worker failed; process and container reconciliation required",
      },
      {
        repository: "kiyoshi-87/dev-radar",
        number: 7,
        baseSha: BASE_SHA,
        headSha: PR7_HEAD,
        key: PR7_KEY,
        status: "blocked",
        reason: "Investigation worker failed; process and container reconciliation required",
      },
    ],
  });

  // PR #9 complete artifacts
  writeJson(join(pr9Dir, "identity.json"), { investigationId: "b9b45d91-6861-4bd8-9787-434e74242252" });
  writeJson(join(pr9Dir, "attempt-8aa0cf08.json"), { attemptId: "8aa0cf08", resumed: false, omegaRunId: "workflow_run_c712a361" });
  writeJson(join(pr9Dir, "collect.json"), {
    repository: "kiyoshi-87/dev-radar",
    number: 9,
    title: "Simplify keyword loop in JobNotificationFilter",
    baseSha: BASE_SHA,
    headSha: PR9_HEAD,
    issues: [{ number: 6, title: "Keep all engineering keywords active", body: "Every keyword must match." }],
    checks: { total_count: 1, check_runs: [{ name: "build", status: "completed", conclusion: "success" }] },
    commitStatus: { state: "pending", statuses: [] },
  });
  writeJson(join(pr9Dir, "prepare.json"), { status: "ready" });
  writeJson(join(pr9Dir, "analyze.json"), { selected: [{ scenario: { id: "final-keyword-skipped" } }], omitted: [] });
  writeJson(join(pr9Dir, "execute.json"), {
    suites: { base: { code: 0, timedOut: false }, candidate: { code: 0, timedOut: false } },
    generated: { outcomes: [{ path: "TenetSdeKeywordTest.java", base: "passed", candidate: "test_failure" }] },
  });
  writeJson(join(pr9Dir, "investigate.json"), {
    status: "complete",
    findings: [
      {
        scenarioId: "final-keyword-skipped",
        path: "src/test/java/org/kiyoshi87/devradar/notification/filter/TenetSdeKeywordTest.java",
        recommendation: "confirmed_regression",
        classification: "confirmed_regression",
        confidence: 0.99,
        rootCause: "The candidate loop uses i < ENGINEERING_KEYWORDS.size() - 1, skipping SDE.",
        minimalInput: "Job titles \"SDE II\", \"Senior SDE\"",
        codeLocations: ["src/main/java/org/kiyoshi87/devradar/notification/filter/JobNotificationFilter.java"],
        action: "Change loop bound to i < ENGINEERING_KEYWORDS.size().",
        supportingEvidence: [
          {
            evidenceRef: "issue:6",
            quote: "Every entry in ENGINEERING_KEYWORDS — including \"SDE\" — must continue to match.",
            relevance: "Mandates matching the final entry.",
          },
        ],
        outcome: {
          base: "passed",
          candidate: "test_failure",
          failureSignature: SIG,
          rerun: { base: "passed", candidate: "test_failure", failureSignature: SIG },
        },
      },
    ],
  });
  writeJson(join(pr9Dir, "publication", "publication-receipt.json"), { id: 7965663547, action: "created", digest: "aecd37dd" });
  writeFileSync(
    join(pr9Dir, "model-usage.jsonl"),
    [
      JSON.stringify({ model: "openrouter:deepseek/deepseek-v4.1-flash-1214", usage: { inputTokens: 869, outputTokens: 211, reasoningTokens: 758, totalTokens: 1838 }, estimatedCostUsd: null, status: "completed" }),
      JSON.stringify({ stage: "investigate", model: "openrouter:deepseek/deepseek-v4.1-flash-1214", usage: { inputTokens: 1692, outputTokens: 425, reasoningTokens: 1200, totalTokens: 3317 }, estimatedCostUsd: null, status: "completed" }),
    ].join("\n") + "\n",
  );

  // Repair + proposal
  const patchPath = join(repairDir, "attempt-1.patch");
  writeFileSync(patchPath, "--- a/JobNotificationFilter.java\n+++ b/JobNotificationFilter.java\n");
  writeJson(join(repairDir, "repair-summary.json"), {
    status: "verified_locally",
    localVerification: "passed",
    remoteChecks: { status: "unavailable", reason: "Remote CI/quality gate checks have not been executed for this local repair proposal" },
    winningAttempt: 1,
    patchPath,
    patchSha256: PATCH_SHA,
    autoMerge: false,
    contributorBranchModified: false,
    attempts: [
      {
        attempt: 1,
        changedFiles: ["src/main/java/org/kiyoshi87/devradar/notification/filter/JobNotificationFilter.java"],
        threeWayProof: { passed: true, base: "passed", originalCandidate: "test_failure", repairedCandidate: "passed", signatureMatched: true },
        existingSuite: { passed: true, reportCount: 3, testCount: 12, failureCount: 0, errorCount: 0, skippedCount: 0 },
        reviewer: { recommendation: "approve", confidence: 0.99 },
      },
    ],
  });
  writeJson(join(proposalDir, "proposal-receipt.json"), {
    proposalBranch: "tenet/repair/pr-9-d15d84b-29a1561-53766a979f63",
    commitSha: PROPOSAL_SHA,
    url: "https://github.com/kiyoshi-87/dev-radar/tree/tenet/repair/pr-9-d15d84b-29a1561-53766a979f63",
    action: "unchanged",
    remoteChecks: {
      status: "pending",
      qualityGateStatus: "unavailable",
      missingChecks: ["build"],
      failedChecks: [],
      pendingChecks: [],
      reasons: ["Required check \"build\" has not reported yet"],
    },
    ready: false,
    commentLinked: true,
    commentId: 7965663547,
    commentAction: "updated",
    autoMerge: false,
    contributorBranchModified: false,
  });

  // PR #8 & PR #7 blocked at collect with nested cause
  for (const [dir, invId] of [[pr8Dir, "inv-8"], [pr7Dir, "inv-7"]] as const) {
    writeJson(join(dir, "identity.json"), { investigationId: invId });
    writeJson(join(dir, "collect.started"), { investigationId: invId, startedAt: "2026-12-22T19:54:22.612Z" });
    writeFileSync(
      join(dir, "errors.jsonl"),
      JSON.stringify({
        timestamp: "2026-12-22T19:54:34.106Z",
        stage: "collect",
        error: {
          name: "TypeError",
          message: "fetch failed",
          cause: {
            name: "ConnectTimeoutError",
            message: "Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms)",
            code: "UND_ERR_CONNECT_TIMEOUT",
          },
        },
      }) + "\n",
    );
  }

  return { root, dataDirectory, repairDir, proposalDir };
}

test("overnight regression fixture produces deterministic, concise, maintainer-focused report without .tenet-guard noise", () => {
  const fx = buildOvernightRegressionFixture();
  try {
    const opts = {
      dataDirectory: fx.dataDirectory,
      repairDirectories: { [PR9_KEY]: fx.repairDir },
      proposalDirectories: { [PR9_KEY]: fx.proposalDir },
    };
    const run1 = buildShiftReport(opts);
    const run2 = buildShiftReport(opts);
    assert.deepEqual(run1.summary, run2.summary);
    assert.equal(run1.markdown, run2.markdown);

    const { summary, markdown } = run1;
    assert.equal(summary.version, 2);
    assert.equal(summary.schema, "tenet.shift_report");
    assert.equal(summary.metadata.schemaVersion, 2);
    assert.equal(summary.metadata.generatedFrom, "persisted_artifacts");

    // Non-job .tenet-guard files excluded cleanly from jobs AND warnings.
    assert.equal(summary.jobs.length, 3);
    assert.equal(summary.skippedEntries.filter((e) => e.reason === "guard_file").length, 3);
    assert.equal(summary.warnings.length, 0);

    // Mutually exclusive investigation counts sum to investigationsTotal.
    const o = summary.overview;
    assert.equal(o.status, "partially_completed");
    assert.equal(o.investigationsTotal, 3);
    assert.equal(o.completed, 1);
    assert.equal(o.blocked, 2);
    assert.equal(o.completed + o.blocked + o.superseded + o.inProgress + o.queued + o.unknown, o.investigationsTotal);
    assert.equal(o.confirmedRegressions, 1);
    assert.equal(o.locallyVerifiedRepairs, 1);
    assert.equal(o.proposalsPublished, 1);
    assert.equal(o.proposalsReady, 0);

    // Recovery metrics strictly distinguish recovered vs trailing unrecovered poll failures.
    assert.equal(summary.recovery.pollFailuresTotal, 3);
    assert.equal(summary.recovery.pollFailuresRecovered, 2);
    assert.equal(summary.recovery.pollFailuresUnrecovered, 1);
    assert.equal(summary.recovery.unclosedStartedStages, 2);

    // Deduplicated action items: PR #9 produces ONE review_proposal item, PR #7 and #8 produce retry_blocked.
    assert.equal(summary.actionsRequired.length, 3);
    assert.deepEqual(
      summary.actionsRequired.map((a) => `${a.subject}:${a.kind}`),
      [
        "kiyoshi-87/dev-radar#9:review_proposal",
        "kiyoshi-87/dev-radar#7:retry_blocked",
        "kiyoshi-87/dev-radar#8:retry_blocked",
      ],
    );

    // Headings use clickable PR links (never 64-char internal job hashes); blocked PRs grouped cleanly.
    assert.match(markdown, /### \[#9\]\(https:\/\/github\.com\/kiyoshi-87\/dev-radar\/pull\/9\) · Simplify keyword loop in JobNotificationFilter/);
    assert.match(markdown, /23 December 2026 · 01:22 – 08:23 IST/);
    assert.match(markdown, /🔴 \*\*GitHub API connectivity timeout\*\* · 2 affected investigations/);
    assert.match(markdown, /\| \[#7\]\(https:\/\/github\.com\/kiyoshi-87\/dev-radar\/pull\/7\) \| `75f2318` \| `collect` \| Reconciliation required \|/);
    assert.match(markdown, /\| \[#8\]\(https:\/\/github\.com\/kiyoshi-87\/dev-radar\/pull\/8\) \| `abdede0` \| `collect` \| Reconciliation required \|/);
    assert.doesNotMatch(markdown, new RegExp(`### \`${PR9_KEY}\``));
    assert.doesNotMatch(markdown, new RegExp(fx.dataDirectory));

    // Centered overview table, 3-way behavioral matrix, merge readiness, and collapsible technical details.
    assert.match(markdown, /\| :---: \| :---: \| :---: \|/);
    assert.match(markdown, /#### Behavioral verification/);
    assert.match(markdown, /\| Existing test suite \| 🟢 Passed \| 🟢 Passed \| 🟢 Passed \|/);
    assert.match(markdown, /\| Generated regression test \| 🟢 Passed \| 🔴 Failed \| 🟢 Passed \|/);
    assert.match(markdown, /#### Merge readiness/);
    assert.match(markdown, /<details>\n<summary><strong>Evidence, implementation details and artifacts<\/strong><\/summary>/);
    assert.match(markdown, /<details>\n<summary>Diagnostic details<\/summary>/);
    assert.match(markdown, /<details>\n<summary>Operational details<\/summary>/);

    // Remote verification strictly associated with revisions and never claims unavailable passed.
    const pr9 = summary.jobs.find((j) => j.number === 9);
    assert.ok(pr9);
    assert.equal(pr9.verification.remoteCi.prHeadAtCollect?.headSha, PR9_HEAD);
    assert.equal(pr9.verification.remoteCi.prHeadAtCollect?.status, "unavailable");
    assert.equal(pr9.verification.remoteCi.prHeadAtCollect?.observedChecks[0]?.name, "build");
    assert.equal(pr9.verification.remoteCi.proposalBranch?.commitSha, PROPOSAL_SHA);
    assert.equal(pr9.verification.remoteCi.proposalBranch?.evaluation.status, "pending");
    assert.equal(pr9.verification.sonarQube.status, "unavailable");
    assert.equal(pr9.verification.local.repairThreeWayProof, "passed");
    assert.equal(pr9.verification.local.reviewerRecommendation, "approve");
    assert.match(markdown, /https:\/\/github\.com\/kiyoshi-87\/dev-radar\/pull\/9/);
    assert.match(markdown, /https:\/\/github\.com\/kiyoshi-87\/dev-radar\/issues\/6/);
    assert.match(markdown, /https:\/\/github\.com\/kiyoshi-87\/dev-radar\/tree\/tenet\/repair\/pr-9-/);
    assert.match(markdown, /UND_ERR_CONNECT_TIMEOUT/);
    assert.equal(summary.jobs.find((j) => j.number === 7)?.blockedDetail?.causeSummary?.includes("UND_ERR_CONNECT_TIMEOUT"), true);
    assert.match(markdown, /\.\.\/\.\.\/ticket09-pr9-repair\/repair\/attempt-1\.patch/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("shiftStatus classifies completed, failed, interrupted, and idle accurately and never infers success from missing evidence", () => {
  const mk = (jobs: unknown[], events: unknown[]) => {
    const dir = mkdtempSync(join(tmpdir(), "tenet-shift-statuses-"));
    const mon = join(dir, "monitor");
    mkdirSync(join(mon, "jobs"), { recursive: true });
    writeJson(join(mon, "monitor.json"), { version: 1, repository: "owner/repo", jobs, events: [] });
    writeFileSync(join(mon, "monitor-events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
    return dir;
  };
  const poll = { timestamp: "2026-12-22T01:00:00.000Z", type: "poll" };
  const completedDir = mk([{ repository: "owner/repo", number: 1, key: "j1", status: "completed" }], [poll]);
  const failedDir = mk([{ repository: "owner/repo", number: 2, key: "j2", status: "blocked" }], [poll]);
  const idleDir = mk([], [poll]);
  const interruptedDir = mk([{ repository: "owner/repo", number: 3, key: "j3", status: "running" }], [poll]);
  try {
    const completed = buildShiftReport({ dataDirectory: completedDir });
    assert.equal(completed.summary.overview.status, "completed");
    const j1 = completed.summary.jobs[0];
    assert.ok(j1);
    assert.equal(j1.verification.local.existingSuitesBase, "unavailable");
    assert.equal(j1.verification.local.existingSuitesCandidate, "unavailable");
    assert.equal(j1.verification.local.repairThreeWayProof, "not_run");
    assert.equal(j1.verification.sonarQube.status, "unavailable");
    assert.equal(completed.summary.overview.locallyVerifiedRepairs, 0);

    assert.equal(buildShiftReport({ dataDirectory: failedDir }).summary.overview.status, "failed");
    assert.equal(buildShiftReport({ dataDirectory: idleDir }).summary.overview.status, "idle");
    assert.equal(buildShiftReport({ dataDirectory: interruptedDir }).summary.overview.status, "interrupted");
  } finally {
    rmSync(completedDir, { recursive: true, force: true });
    rmSync(failedDir, { recursive: true, force: true });
    rmSync(idleDir, { recursive: true, force: true });
    rmSync(interruptedDir, { recursive: true, force: true });
  }
});
