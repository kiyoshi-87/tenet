import { strict as assert } from "node:assert";
import { test } from "node:test";
import { githubApiRequest } from "../src/github/comment-api.js";
import { evaluateRemoteChecks } from "../src/github/remote-checks.js";

test("githubApiRequest exposes response link header on ApiReply", async () => {
  const originalFetch = globalThis.fetch;
  const linkValue =
    '<https://api.github.com/repos/owner/repo/commits/abc/check-runs?per_page=100&page=2>; rel="next"';
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ total_count: 1, check_runs: [] }), {
      status: 200,
      headers: { link: linkValue },
    });
  try {
    const request = githubApiRequest("test-token-value");
    const reply = await request(
      "GET",
      "/repos/owner/repo/commits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/check-runs?per_page=100&page=1",
    );
    assert.equal(reply.status, 200);
    assert.equal(reply.link, linkValue);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("evaluateRemoteChecks returns passed only when all required checks and quality gate succeed", () => {
  const result = evaluateRemoteChecks({
    checkRuns: {
      available: true,
      items: [
        { name: "build", status: "completed", conclusion: "success" },
        { name: "SonarCloud Code Analysis", status: "completed", conclusion: "success" },
      ],
    },
    commitStatus: {
      available: true,
      overallState: "success",
      items: [{ context: "ci/verify", state: "success" }],
    },
    requiredChecks: ["build", "ci/verify"],
    requiredQualityGate: "SonarCloud Code Analysis",
  });
  assert.equal(result.status, "passed");
  assert.equal(result.qualityGateStatus, "passed");
  assert.deepEqual(result.missingChecks, []);
  assert.deepEqual(result.failedChecks, []);
  assert.deepEqual(result.pendingChecks, []);
});

test("evaluateRemoteChecks returns pending when a required check is in progress or not yet reported", () => {
  const inProgress = evaluateRemoteChecks({
    checkRuns: {
      available: true,
      items: [{ name: "build", status: "in_progress", conclusion: null }],
    },
    commitStatus: { available: true, items: [] },
    requiredChecks: ["build"],
    requiredQualityGate: "SonarCloud Code Analysis",
  });
  assert.equal(inProgress.status, "pending");
  assert.equal(inProgress.qualityGateStatus, "pending");
  assert.deepEqual(inProgress.pendingChecks, ["build"]);
  assert.deepEqual(inProgress.missingChecks, ["SonarCloud Code Analysis"]);

  const pendingCommitStatus = evaluateRemoteChecks({
    checkRuns: {
      available: true,
      items: [{ name: "build", status: "completed", conclusion: "success" }],
    },
    commitStatus: {
      available: true,
      overallState: "pending",
      items: [{ context: "SonarCloud Code Analysis", state: "pending" }],
    },
    requiredChecks: ["build"],
    requiredQualityGate: "SonarCloud Code Analysis",
  });
  assert.equal(pendingCommitStatus.status, "pending");
  assert.equal(pendingCommitStatus.qualityGateStatus, "pending");
  assert.deepEqual(pendingCommitStatus.pendingChecks, ["SonarCloud Code Analysis"]);
});

test("evaluateRemoteChecks treats failing, skipped, and neutral required checks or gates as failed", () => {
  for (const conclusion of ["failure", "timed_out", "cancelled", "action_required", "stale", "startup_failure", "skipped", "neutral"]) {
    const result = evaluateRemoteChecks({
      checkRuns: {
        available: true,
        items: [
          { name: "build", status: "completed", conclusion: "success" },
          { name: "SonarCloud Code Analysis", status: "completed", conclusion },
        ],
      },
      commitStatus: { available: true, items: [] },
      requiredChecks: ["build"],
      requiredQualityGate: "SonarCloud Code Analysis",
    });
    assert.equal(result.status, "failed", `expected failed for conclusion=${conclusion}`);
    assert.equal(result.qualityGateStatus, "failed");
    assert.deepEqual(result.failedChecks, ["SonarCloud Code Analysis"]);
  }

  const failedStatus = evaluateRemoteChecks({
    checkRuns: { available: true, items: [] },
    commitStatus: {
      available: true,
      overallState: "error",
      items: [{ context: "ci/lint", state: "error" }],
    },
    requiredChecks: ["ci/lint"],
  });
  assert.equal(failedStatus.status, "failed");
  assert.deepEqual(failedStatus.failedChecks, ["ci/lint"]);
});

test("evaluateRemoteChecks returns unavailable when config is missing or API data is unavailable/truncated", () => {
  const noConfig = evaluateRemoteChecks({
    checkRuns: { available: true, items: [] },
    commitStatus: { available: true, items: [] },
    requiredChecks: [],
  });
  assert.equal(noConfig.status, "unavailable");
  assert.equal(noConfig.qualityGateStatus, "unavailable");

  const apiUnavailable = evaluateRemoteChecks({
    checkRuns: { available: false, reason: "403 forbidden", items: [] },
    commitStatus: {
      available: true,
      items: [{ context: "SonarCloud Code Analysis", state: "success" }],
    },
    requiredChecks: ["build"],
    requiredQualityGate: "SonarCloud Code Analysis",
  });
  assert.equal(apiUnavailable.status, "unavailable");
  assert.equal(apiUnavailable.qualityGateStatus, "passed");

  const truncated = evaluateRemoteChecks({
    checkRuns: { available: false, truncated: true, reason: "exceeds limit", items: [] },
    commitStatus: { available: true, items: [] },
    requiredChecks: ["build"],
  });
  assert.equal(truncated.status, "unavailable");

  const malformed = evaluateRemoteChecks({
    checkRuns: null,
    commitStatus: undefined,
    requiredChecks: ["build"],
  });
  assert.equal(malformed.status, "unavailable");
});

test("evaluateRemoteChecks still surfaces failed required checks even when another check source is unavailable", () => {
  const result = evaluateRemoteChecks({
    checkRuns: {
      available: true,
      items: [{ name: "build", status: "completed", conclusion: "failure" }],
    },
    commitStatus: { available: false, reason: "timeout", items: [] },
    requiredChecks: ["build"],
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.failedChecks, ["build"]);
});
