import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PROPOSAL_BRANCH_PREFIX,
  githubProposalApi,
  isTenetProposalBranch,
  type ProposalApi,
  type ProposalCommit,
  type ProposalPrState,
} from "../src/github/proposal-api.js";
import {
  buildProposalCommitMessage,
  hasTenetProvenance,
  proposalBranchName,
  publishRepairProposal,
  type ProposalPublicationPolicy,
} from "../src/github/publish-proposal.js";
import { renderReport, type CommentApi, type ReportInput } from "../src/github/report.js";
import { listOpenPullRequests } from "../src/monitor/github.js";
import type { RepairResult } from "../src/repair/repair.js";

const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const TREE_SHA = "c".repeat(40);
const BLOB_SHA = "d".repeat(40);
const COMMIT_SHA = "e".repeat(40);
const BRANCH = `${PROPOSAL_BRANCH_PREFIX}pr-5-aaaaaaa-bbbbbbb-111111111111`;

test("isTenetProposalBranch validates dedicated prefix and rejects unsafe refs", () => {
  assert.equal(isTenetProposalBranch(BRANCH), true);
  assert.equal(isTenetProposalBranch(`refs/heads/${BRANCH}`), true);
  assert.equal(isTenetProposalBranch("tenet/repair/"), false);
  assert.equal(isTenetProposalBranch("feature/tenet/repair/foo"), false);
  assert.equal(isTenetProposalBranch("tenet/repair/../main"), false);
  assert.equal(isTenetProposalBranch("tenet/repair/a//b"), false);
  assert.equal(isTenetProposalBranch("tenet/repair/foo.lock"), false);
  assert.equal(isTenetProposalBranch("tenet/repair/foo bar"), false);
  assert.equal(isTenetProposalBranch("tenet/repair/foo\nbar"), false);
  assert.equal(isTenetProposalBranch("tenet/repair/@{1}"), false);
  assert.equal(isTenetProposalBranch("main"), false);
});

test("githubProposalApi validates repository, PR number, branch refs, and paths", async () => {
  const api = githubProposalApi("owner/repo", 5, async () => ({
    status: 200,
    body: "{}",
  }));
  assert.throws(() => githubProposalApi("../evil", 5, async () => ({ status: 200, body: "{}" })), /Invalid/);
  assert.throws(() => githubProposalApi("owner/repo", 0, async () => ({ status: 200, body: "{}" })), /Invalid/);
  await assert.rejects(() => api.getRef("main"), /Invalid proposal branch/);
  await assert.rejects(() => api.getRef("tenet/repair/../main"), /Invalid proposal branch/);
  await assert.rejects(() => api.createRef("feature/foo", COMMIT_SHA), /Invalid proposal branch/);
  await assert.rejects(() => api.getCommit("not-a-sha"), /Invalid commit SHA/);
  await assert.rejects(() => api.readCheckRuns("bad"), /Invalid commit SHA/);
  await assert.rejects(() => api.readCommitStatus("bad"), /Invalid commit SHA/);
});

test("githubProposalApi parses PR fork metadata, handles 404 refs, and creates commits via Git Data API", async () => {
  const calls: Array<{ method: string; path: string; body?: string }> = [];
  const api = githubProposalApi("owner/repo", 5, async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path === "/repos/owner/repo/pulls/5") {
      return {
        status: 200,
        body: JSON.stringify({
          number: 5,
          state: "open",
          draft: false,
          base: { sha: BASE_SHA, ref: "main" },
          head: {
            sha: HEAD_SHA,
            ref: "feature/fix",
            repo: { full_name: "owner/repo", fork: false },
          },
        }),
      };
    }
    if (method === "GET" && path === `/repos/owner/repo/git/ref/heads/${BRANCH}`) {
      return { status: 404, body: '{"message":"Not Found"}' };
    }
    if (method === "GET" && path === `/repos/owner/repo/git/commits/${HEAD_SHA}`) {
      return {
        status: 200,
        body: JSON.stringify({
          sha: HEAD_SHA,
          tree: { sha: TREE_SHA },
          parents: [{ sha: BASE_SHA }],
          message: "head commit",
        }),
      };
    }
    if (method === "POST" && path === "/repos/owner/repo/git/blobs") {
      return { status: 201, body: JSON.stringify({ sha: BLOB_SHA }) };
    }
    if (method === "POST" && path === "/repos/owner/repo/git/trees") {
      return { status: 201, body: JSON.stringify({ sha: TREE_SHA }) };
    }
    if (method === "POST" && path === "/repos/owner/repo/git/commits") {
      return {
        status: 201,
        body: JSON.stringify({ sha: COMMIT_SHA, tree: { sha: TREE_SHA } }),
      };
    }
    if (method === "POST" && path === "/repos/owner/repo/git/refs") {
      return {
        status: 201,
        body: JSON.stringify({
          ref: `refs/heads/${BRANCH}`,
          object: { type: "commit", sha: COMMIT_SHA },
        }),
      };
    }
    throw new Error(`Unexpected call: ${method} ${path}`);
  });

  const pr = await api.currentPr();
  assert.deepEqual(pr, {
    state: "open",
    draft: false,
    baseSha: BASE_SHA,
    baseRef: "main",
    headSha: HEAD_SHA,
    headRef: "feature/fix",
    headRepoFullName: "owner/repo",
    isFork: false,
  });
  assert.equal(await api.getRef(BRANCH), null);
  const headCommit = await api.getCommit(HEAD_SHA);
  assert.equal(headCommit.treeSha, TREE_SHA);
  const blob = await api.createBlob(Buffer.from("class A {}").toString("base64"));
  assert.equal(blob.sha, BLOB_SHA);
  const tree = await api.createTree(TREE_SHA, [
    { path: "src/main/java/A.java", mode: "100644", type: "blob", sha: BLOB_SHA },
  ]);
  assert.equal(tree.sha, TREE_SHA);
  const commit = await api.createCommit({
    message: "Tenet repair",
    treeSha: TREE_SHA,
    parents: [HEAD_SHA],
  });
  assert.equal(commit.sha, COMMIT_SHA);
  const ref = await api.createRef(BRANCH, COMMIT_SHA);
  assert.equal(ref.sha, COMMIT_SHA);
  // Ensure no PATCH/force-update/merge was ever exposed or called
  assert.equal("updateRef" in api, false);
  assert.equal("merge" in api, false);
  assert.ok(calls.every((call) => call.path.startsWith("/repos/owner/repo/")));
  assert.ok(calls.every((call) => call.method !== "PATCH"));
});

test("githubProposalApi treats missing or mismatched head.repo as a fork", async () => {
  const makeApi = (repo: unknown) =>
    githubProposalApi("owner/repo", 5, async () => ({
      status: 200,
      body: JSON.stringify({
        number: 5,
        state: "open",
        draft: false,
        base: { sha: BASE_SHA, ref: "main" },
        head: { sha: HEAD_SHA, ref: "feature/fix", repo },
      }),
    }));

  const deletedFork = await makeApi(null).currentPr();
  assert.equal(deletedFork.isFork, true);
  assert.equal(deletedFork.headRepoFullName, null);

  const otherRepo = await makeApi({ full_name: "attacker/repo", fork: false }).currentPr();
  assert.equal(otherRepo.isFork, true);
  assert.equal(otherRepo.headRepoFullName, "attacker/repo");

  const explicitFork = await makeApi({ full_name: "owner/repo", fork: true }).currentPr();
  assert.equal(explicitFork.isFork, true);
});

test("githubProposalApi paginates check-runs and commit status strictly and fails closed on bad links or truncation", async () => {
  let runCalls = 0;
  const api = githubProposalApi("owner/repo", 5, async (_method, path) => {
    if (path.includes("/check-runs")) {
      runCalls++;
      if (runCalls === 1) {
        return {
          status: 200,
          link: `<https://api.github.com/repos/owner/repo/commits/${COMMIT_SHA}/check-runs?per_page=100&page=2>; rel="next"`,
          body: JSON.stringify({
            total_count: 2,
            check_runs: [
              { name: "build", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
            ],
          }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({
          total_count: 2,
          check_runs: [
            { name: "SonarCloud Code Analysis", status: "completed", conclusion: "success" },
          ],
        }),
      };
    }
    return {
      status: 200,
      body: JSON.stringify({
        state: "success",
        total_count: 1,
        statuses: [{ context: "ci/verify", state: "success", description: "ok" }],
      }),
    };
  });

  const runs = await api.readCheckRuns(COMMIT_SHA);
  assert.equal(runs.available, true);
  assert.equal(runs.items.length, 2);
  const statuses = await api.readCommitStatus(COMMIT_SHA);
  assert.equal(statuses.available, true);
  assert.equal(statuses.items.length, 1);

  const badLinkApi = githubProposalApi("owner/repo", 5, async () => ({
    status: 200,
    link: '<https://evil.example/check-runs?page=2>; rel="next"',
    body: JSON.stringify({ total_count: 2, check_runs: [] }),
  }));
  const badLink = await badLinkApi.readCheckRuns(COMMIT_SHA);
  assert.equal(badLink.available, false);
  assert.equal(badLink.truncated, true);

  const truncatedCountApi = githubProposalApi("owner/repo", 5, async () => ({
    status: 200,
    body: JSON.stringify({ total_count: 5, check_runs: [{ name: "build", status: "completed", conclusion: "success" }] }),
  }));
  const truncatedCount = await truncatedCountApi.readCheckRuns(COMMIT_SHA);
  assert.equal(truncatedCount.available, false);
  assert.equal(truncatedCount.truncated, true);
});

test("renderReport preserves exact output without repairProposal and renders escaped honest proposal status when present", () => {
  const baseReport: ReportInput = {
    repository: "owner/repo",
    number: 5,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    investigationId: "inv-7",
    issueNumbers: [4],
    issueReferencesTruncated: false,
    image: `maven@sha256:${"c".repeat(64)}`,
    suiteBase: { code: 0, timedOut: false },
    suiteCandidate: { code: 1, timedOut: false },
    outcomes: [
      {
        path: "src/test/java/OrderTest.java",
        sha256: "d".repeat(64),
        base: "passed",
        candidate: "test_failure",
      },
    ],
  };
  const withoutProposal = renderReport(baseReport);
  assert.equal(withoutProposal.includes("### Repair proposal"), false);
  const markerLine = withoutProposal.split("\n", 1)[0];

  const patchSha256 = "1".repeat(64);
  const proposalUrl = `https://github.com/owner/repo/tree/${BRANCH}`;
  const pending = renderReport({
    ...baseReport,
    repairProposal: {
      proposalBranch: BRANCH,
      commitSha: COMMIT_SHA,
      patchSha256,
      url: proposalUrl,
      localVerification: "passed",
      remoteChecks: {
        status: "pending",
        qualityGateStatus: "pending",
        missingChecks: ["SonarCloud Code Analysis"],
        failedChecks: [],
        pendingChecks: ["build"],
        reasons: ["waiting on <script>ghp_1234567890abcdef</script>"],
      },
      autoMerge: false,
      contributorBranchModified: false,
    },
  });
  assert.equal(pending.split("\n", 1)[0], markerLine);
  assert.match(pending, /### Repair proposal/);
  assert.match(pending, /pending remote checks \/ not verified ready/);
  assert.match(pending, new RegExp(proposalUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(pending.includes("<script>"), false);
  assert.equal(pending.includes("ghp_1234567890abcdef"), false);
  assert.match(pending, /auto-merge is disabled/i);

  const passed = renderReport({
    ...baseReport,
    repairProposal: {
      proposalBranch: BRANCH,
      commitSha: COMMIT_SHA,
      patchSha256,
      url: proposalUrl,
      localVerification: "passed",
      remoteChecks: {
        status: "passed",
        qualityGateStatus: "passed",
        missingChecks: [],
        failedChecks: [],
        pendingChecks: [],
        reasons: [],
      },
      autoMerge: false,
      contributorBranchModified: false,
    },
  });
  assert.match(passed, /Remote checks: \*\*passed\*\*/);
  assert.equal(passed.includes("not verified ready"), false);

  const failed = renderReport({
    ...baseReport,
    repairProposal: {
      proposalBranch: BRANCH,
      commitSha: COMMIT_SHA,
      patchSha256,
      url: proposalUrl,
      localVerification: "passed",
      remoteChecks: {
        status: "failed",
        qualityGateStatus: "failed",
        missingChecks: [],
        failedChecks: ["SonarCloud Code Analysis"],
        pendingChecks: [],
        reasons: ["Quality gate failed"],
      },
      autoMerge: false,
      contributorBranchModified: false,
    },
  });
  assert.match(failed, /Remote checks: \*\*failed\*\*/);
  assert.match(failed, /not verified ready/);

  const unavailable = renderReport({
    ...baseReport,
    repairProposal: {
      proposalBranch: BRANCH,
      commitSha: COMMIT_SHA,
      patchSha256,
      url: proposalUrl,
      localVerification: "passed",
      remoteChecks: {
        status: "unavailable",
        qualityGateStatus: "unavailable",
        missingChecks: [],
        failedChecks: [],
        pendingChecks: [],
        reasons: ["403 forbidden"],
      },
      autoMerge: false,
      contributorBranchModified: false,
    },
  });
  assert.match(unavailable, /Remote checks: \*\*unavailable\*\*/);
  assert.match(unavailable, /not verified ready/);

  // Reject arbitrary URLs, invalid branch names, or unverified local status
  assert.throws(
    () =>
      renderReport({
        ...baseReport,
        repairProposal: {
          proposalBranch: BRANCH,
          commitSha: COMMIT_SHA,
          patchSha256,
          url: "https://evil.example/owner/repo/tree/" + BRANCH,
          localVerification: "passed",
          remoteChecks: {
            status: "passed",
            qualityGateStatus: "passed",
            missingChecks: [],
            failedChecks: [],
            pendingChecks: [],
            reasons: [],
          },
          autoMerge: false,
          contributorBranchModified: false,
        },
      }),
    /Invalid repair proposal/,
  );

  assert.throws(
    () =>
      renderReport({
        ...baseReport,
        repairProposal: {
          proposalBranch: "feature/not-tenet",
          commitSha: COMMIT_SHA,
          patchSha256,
          url: "https://github.com/owner/repo/tree/feature/not-tenet",
          localVerification: "passed",
          remoteChecks: {
            status: "pending",
            qualityGateStatus: "pending",
            missingChecks: [],
            failedChecks: [],
            pendingChecks: [],
            reasons: [],
          },
          autoMerge: false,
          contributorBranchModified: false,
        },
      }),
    /Invalid repair proposal/,
  );
});

test("listOpenPullRequests skips tenet/repair proposal branches while supporting legacy fixtures without head.ref", async () => {
  const rows = await listOpenPullRequests("owner/repo", async () => ({
    status: 200,
    body: JSON.stringify([
      { number: 1, state: "open", draft: false, base: { sha: BASE_SHA }, head: { sha: HEAD_SHA } },
      {
        number: 2,
        state: "open",
        draft: false,
        base: { sha: BASE_SHA },
        head: { sha: HEAD_SHA, ref: BRANCH },
      },
      {
        number: 3,
        state: "open",
        draft: false,
        base: { sha: BASE_SHA },
        head: { sha: HEAD_SHA, ref: "feature/user-branch" },
      },
    ]),
  }));
  assert.deepEqual(
    rows.map((row) => row.number),
    [1, 3],
  );
});

const SAMPLE_FILE_PATH = "src/main/java/com/example/Shipping.java";
const SAMPLE_FILE_CONTENT = "public class Shipping { boolean free(int total) { return total >= 500; } }\n";
const SAMPLE_PATCH = [
  `diff --git a/${SAMPLE_FILE_PATH} b/${SAMPLE_FILE_PATH}`,
  "index 1111111..2222222 100644",
  `--- a/${SAMPLE_FILE_PATH}`,
  `+++ b/${SAMPLE_FILE_PATH}`,
  "@@ -1 +1 @@",
  "-public class Shipping { boolean free(int total) { return total > 500; } }",
  "+public class Shipping { boolean free(int total) { return total >= 500; } }",
  "",
].join("\n");

function makeProposalFixture(options?: {
  pr?: Partial<ProposalPrState>;
  checkRuns?: Array<{ name: string; status: string; conclusion: string | null }>;
  statuses?: Array<{ context: string; state: string }>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "tenet-spec07-"));
  const patchPath = join(dir, "attempt-1.patch");
  writeFileSync(patchPath, SAMPLE_PATCH, { mode: 0o600 });
  const patchSha256 = createHash("sha256").update(SAMPLE_PATCH, "utf8").digest("hex");

  const prState: ProposalPrState = {
    state: "open",
    draft: false,
    baseSha: BASE_SHA,
    baseRef: "main",
    headSha: HEAD_SHA,
    headRef: "feature/shipping",
    headRepoFullName: "owner/repo",
    isFork: false,
    ...options?.pr,
  };

  const refs = new Map<string, string>();
  const commits = new Map<string, ProposalCommit>([
    [
      HEAD_SHA,
      {
        sha: HEAD_SHA,
        treeSha: TREE_SHA,
        parents: [BASE_SHA],
        message: "contributor head commit",
      },
    ],
  ]);
  const counts = { blobs: 0, trees: 0, commits: 0, refs: 0, comments: 0 };
  const checkedShas: string[] = [];
  let checkRunError: Error | undefined;
  let onCreateRef: ((branch: string, sha: string) => Promise<{ sha: string }>) | undefined;
  let onGetRef: ((branch: string) => Promise<{ sha: string } | null>) | undefined;
  let currentPrHook: (() => Promise<ProposalPrState>) | undefined;

  const proposalApi: ProposalApi = {
    async currentPr() {
      return currentPrHook ? currentPrHook() : { ...prState };
    },
    async getRef(branch) {
      if (onGetRef) return onGetRef(branch);
      const sha = refs.get(branch);
      return sha ? { sha } : null;
    },
    async getCommit(sha) {
      const commit = commits.get(sha);
      if (!commit) throw new Error(`Commit not found: ${sha}`);
      return commit;
    },
    async createBlob() {
      counts.blobs++;
      return { sha: BLOB_SHA };
    },
    async createTree() {
      counts.trees++;
      return { sha: TREE_SHA };
    },
    async createCommit({ message, treeSha, parents }) {
      counts.commits++;
      const sha = COMMIT_SHA;
      const commit: ProposalCommit = { sha, treeSha, parents: [...parents], message };
      commits.set(sha, commit);
      return commit;
    },
    async createRef(branch, sha) {
      counts.refs++;
      if (onCreateRef) return onCreateRef(branch, sha);
      if (refs.has(branch)) throw new Error("Reference already exists");
      refs.set(branch, sha);
      return { sha };
    },
    async readCheckRuns(commitSha) {
      checkedShas.push(commitSha);
      if (checkRunError) throw checkRunError;
      return {
        available: true,
        items:
          options?.checkRuns ?? [
            { name: "build", status: "completed", conclusion: "success" },
            { name: "SonarCloud Code Analysis", status: "completed", conclusion: "success" },
          ],
      };
    },
    async readCommitStatus(commitSha) {
      checkedShas.push(commitSha);
      return {
        available: true,
        items: options?.statuses ?? [],
      };
    },
  };

  const comments: Array<{ id: number; authorId: number; body: string }> = [];
  const commentApi: CommentApi = {
    async actor() {
      return 99;
    },
    async current() {
      const pr = await proposalApi.currentPr();
      return { state: pr.state, draft: pr.draft, baseSha: pr.baseSha, headSha: pr.headSha };
    },
    async comments() {
      return comments;
    },
    async create(body) {
      counts.comments++;
      comments.push({ id: 501, authorId: 99, body });
      return { id: 501 };
    },
    async update(id, body) {
      counts.comments++;
      const found = comments.find((entry) => entry.id === id);
      if (!found) throw new Error("comment missing");
      found.body = body;
      return { id };
    },
  };

  const policy: ProposalPublicationPolicy = {
    repairAuthorization: {
      enabled: true,
      repository: "owner/repo",
      allowedFiles: [SAMPLE_FILE_PATH],
      authorizedAt: "2026-12-22T00:00:00Z",
      shiftStartedAt: "2026-12-22T01:00:00Z",
    },
    publishEnabled: true,
    repository: "owner/repo",
    allowForkWrites: false,
    requiredChecks: ["build"],
    requiredQualityGate: "SonarCloud Code Analysis",
  };

  const repairResult: RepairResult = {
    status: "verified_locally",
    localVerification: "passed",
    remoteChecks: { status: "unavailable", reason: "not yet published" },
    autoMerge: false,
    contributorBranchModified: false,
    investigationId: "inv-7",
    attempts: [],
    winningAttempt: 1,
    patchPath,
    patchSha256,
  };

  const reportInput: Omit<ReportInput, "repairProposal"> = {
    repository: "owner/repo",
    number: 5,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    investigationId: "inv-7",
    issueNumbers: [4],
    issueReferencesTruncated: false,
    image: `maven@sha256:${"c".repeat(64)}`,
    suiteBase: { code: 0, timedOut: false },
    suiteCandidate: { code: 1, timedOut: false },
    outcomes: [
      {
        path: "src/test/java/OrderTest.java",
        sha256: "d".repeat(64),
        base: "passed",
        candidate: "test_failure",
      },
    ],
  };

  return {
    dir,
    patchPath,
    patchSha256,
    refs,
    commits,
    counts,
    checkedShas,
    comments,
    prState,
    proposalApi,
    commentApi,
    policy,
    repairResult,
    reportInput,
    setCheckRunError(err: Error | undefined) {
      checkRunError = err;
    },
    setOnCreateRef(fn: typeof onCreateRef) {
      onCreateRef = fn;
    },
    setOnGetRef(fn: typeof onGetRef) {
      onGetRef = fn;
    },
    setCurrentPrHook(fn: typeof currentPrHook) {
      currentPrHook = fn;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("proposalBranchName and commit provenance helpers are deterministic", () => {
  const patchSha256 = "f".repeat(64);
  const branch = proposalBranchName({
    number: 5,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    patchSha256,
  });
  assert.equal(isTenetProposalBranch(branch), true);
  assert.equal(
    branch,
    `${PROPOSAL_BRANCH_PREFIX}pr-5-${BASE_SHA.slice(0, 7)}-${HEAD_SHA.slice(0, 7)}-${patchSha256.slice(0, 12)}`,
  );
  const message = buildProposalCommitMessage({
    repository: "owner/repo",
    number: 5,
    investigationId: "inv-7",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    patchSha256,
    proposalBranch: branch,
  });
  assert.equal(
    hasTenetProvenance(message, {
      investigationId: "inv-7",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      patchSha256,
      proposalBranch: branch,
    }),
    true,
  );
  assert.equal(hasTenetProvenance(message, { headSha: BASE_SHA }), false);
  assert.equal(hasTenetProvenance("plain commit message"), false);
});

test("publishRepairProposal publishes a verified proposal with passing remote checks and links comment", async () => {
  const f = makeProposalFixture();
  try {
    const result = await publishRepairProposal({
      directory: f.dir,
      repository: "owner/repo",
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      investigationId: "inv-7",
      repairResult: f.repairResult,
      repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
      policy: f.policy,
      proposalApi: f.proposalApi,
      commentApi: f.commentApi,
      authorId: 99,
      reportInput: f.reportInput,
      lineage: { attemptId: "att-1", omegaRunId: "omega-1" },
    });
    assert.equal(result.action, "created");
    assert.equal(result.ready, true);
    assert.equal(result.remoteChecks.status, "passed");
    assert.equal(result.autoMerge, false);
    assert.equal(result.contributorBranchModified, false);
    assert.equal(isTenetProposalBranch(result.proposalBranch), true);
    assert.equal(result.comment?.action, "created");
    assert.equal(f.counts.refs, 1);
    assert.equal(f.counts.comments, 1);
    assert.deepEqual(f.checkedShas, [COMMIT_SHA, COMMIT_SHA]);
    const commit = f.commits.get(COMMIT_SHA);
    assert.ok(commit);
    assert.deepEqual(commit.parents, [HEAD_SHA]);
    assert.equal(hasTenetProvenance(commit.message), true);
    const intent = JSON.parse(readFileSync(join(f.dir, "proposal-intent.json"), "utf8"));
    const receipt = JSON.parse(readFileSync(join(f.dir, "proposal-receipt.json"), "utf8"));
    assert.equal(intent.phase, "ready");
    assert.equal(intent.attemptId, "att-1");
    assert.equal(receipt.ready, true);
    assert.equal(receipt.autoMerge, false);
    assert.equal(existsSync(join(f.dir, "proposal-blocker.json")), false);
    assert.match(f.comments[0]!.body, /Remote checks: \*\*passed\*\*/);
  } finally {
    f.cleanup();
  }
});

test("publishRepairProposal marks pending, failed, and unavailable remote checks as not ready", async () => {
  for (const mode of ["pending", "failed", "unavailable"] as const) {
    const f = makeProposalFixture({
      checkRuns:
        mode === "pending"
          ? [{ name: "build", status: "in_progress", conclusion: null }]
          : mode === "failed"
            ? [{ name: "build", status: "completed", conclusion: "failure" }]
            : [],
    });
    if (mode === "unavailable") {
      f.setCheckRunError(new Error("403 forbidden ghp_secret1234567890"));
    }
    try {
      const result = await publishRepairProposal({
        directory: f.dir,
        repository: "owner/repo",
        number: 5,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        investigationId: "inv-7",
        repairResult: f.repairResult,
        repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
        policy: f.policy,
        proposalApi: f.proposalApi,
        commentApi: f.commentApi,
        authorId: 99,
        reportInput: f.reportInput,
      });
      assert.equal(result.action, "created");
      assert.equal(result.ready, false);
      assert.equal(result.remoteChecks.status, mode);
      assert.match(f.comments[0]!.body, /not verified ready/);
      const receiptRaw = readFileSync(join(f.dir, "proposal-receipt.json"), "utf8");
      assert.equal(receiptRaw.includes("ghp_secret1234567890"), false);
    } finally {
      f.cleanup();
    }
  }
});

test("publishRepairProposal refuses unauthorized, tampered, out-of-scope, secret-bearing, fork, and colliding publishes", async () => {
  const f = makeProposalFixture();
  try {
    const baseInput = {
      directory: f.dir,
      repository: "owner/repo",
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      investigationId: "inv-7",
      repairResult: f.repairResult,
      repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
      policy: f.policy,
      proposalApi: f.proposalApi,
    };

    // Missing repair opt-in
    await assert.rejects(
      publishRepairProposal({
        ...baseInput,
        policy: { ...f.policy, repairAuthorization: { ...f.policy.repairAuthorization, enabled: false } },
      }),
      /authorization/i,
    );
    // Missing publish opt-in
    await assert.rejects(
      publishRepairProposal({ ...baseInput, policy: { ...f.policy, publishEnabled: false } }),
      /publication/i,
    );
    // Repo mismatch
    await assert.rejects(
      publishRepairProposal({ ...baseInput, policy: { ...f.policy, repository: "other/repo" } }),
      /repository/i,
    );
    // Post-shift authorization timestamp
    await assert.rejects(
      publishRepairProposal({
        ...baseInput,
        policy: {
          ...f.policy,
          repairAuthorization: {
            ...f.policy.repairAuthorization,
            authorizedAt: "2026-12-22T02:00:00Z",
            shiftStartedAt: "2026-12-22T01:00:00Z",
          },
        },
      }),
      /before the shift/i,
    );
    // Non-verified repair
    await assert.rejects(
      publishRepairProposal({
        ...baseInput,
        repairResult: { ...f.repairResult, status: "failed", localVerification: "failed" },
      }),
      /verified_locally/i,
    );
    // Tampered patch SHA-256
    await assert.rejects(
      publishRepairProposal({
        ...baseInput,
        repairResult: { ...f.repairResult, patchSha256: "9".repeat(64) },
      }),
      /SHA-256/i,
    );
    // Secret in repaired file content
    await assert.rejects(
      publishRepairProposal({
        ...baseInput,
        repairedFiles: [{ path: SAMPLE_FILE_PATH, content: "String k = \"ghp_1234567890abcdef\";\n" }],
      }),
      /secret/i,
    );
    // Fork PR
    f.prState.isFork = true;
    await assert.rejects(publishRepairProposal(baseInput), /fork/i);
    // Branch collision
    f.prState.isFork = false;
    f.prState.headRef = proposalBranchName({
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      patchSha256: f.patchSha256,
    });
    await assert.rejects(publishRepairProposal(baseInput), /collide/i);

    assert.equal(f.counts.blobs, 0);
    assert.equal(f.counts.commits, 0);
    assert.equal(f.counts.refs, 0);
  } finally {
    f.cleanup();
  }
});

test("publishRepairProposal refuses stale PR revisions before push and before claiming readiness", async () => {
  const f1 = makeProposalFixture({ pr: { headSha: "9".repeat(40) } });
  try {
    await assert.rejects(
      publishRepairProposal({
        directory: f1.dir,
        repository: "owner/repo",
        number: 5,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        investigationId: "inv-7",
        repairResult: f1.repairResult,
        repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
        policy: f1.policy,
        proposalApi: f1.proposalApi,
      }),
      /no longer current/i,
    );
    assert.equal(f1.counts.refs, 0);
  } finally {
    f1.cleanup();
  }

  // PR goes stale immediately after createRef succeeds
  const f2 = makeProposalFixture();
  try {
    let calls = 0;
    f2.setCurrentPrHook(async () => {
      calls++;
      return calls >= 3 ? { ...f2.prState, headSha: "8".repeat(40) } : { ...f2.prState };
    });
    await assert.rejects(
      publishRepairProposal({
        directory: f2.dir,
        repository: "owner/repo",
        number: 5,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        investigationId: "inv-7",
        repairResult: f2.repairResult,
        repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
        policy: f2.policy,
        proposalApi: f2.proposalApi,
        commentApi: f2.commentApi,
        authorId: 99,
        reportInput: f2.reportInput,
      }),
      /no longer current|changed/i,
    );
    const receipt = JSON.parse(readFileSync(join(f2.dir, "proposal-receipt.json"), "utf8"));
    assert.equal(receipt.ready, false);
    assert.equal(f2.counts.comments, 0);
    assert.equal(existsSync(join(f2.dir, "proposal-blocker.json")), true);
  } finally {
    f2.cleanup();
  }
});

test("publishRepairProposal reconciles interrupted branch write without duplicate commits or refs", async () => {
  const f = makeProposalFixture();
  try {
    f.setOnCreateRef(async (branch, sha) => {
      f.refs.set(branch, sha);
      throw new Error("network dropped after ref create");
    });
    const input = {
      directory: f.dir,
      repository: "owner/repo",
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      investigationId: "inv-7",
      repairResult: f.repairResult,
      repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
      policy: f.policy,
      proposalApi: f.proposalApi,
    };
    await assert.rejects(publishRepairProposal(input), /network dropped/);
    assert.equal(JSON.parse(readFileSync(join(f.dir, "proposal-intent.json"), "utf8")).phase, "pending");
    assert.equal(f.counts.refs, 1);

    // Clear fault and retry -> reconciles without creating blobs/trees/commits/refs again
    f.setOnCreateRef(undefined);
    const recovered = await publishRepairProposal(input);
    assert.equal(recovered.action, "reconciled");
    assert.equal(recovered.ready, true);
    assert.equal(f.counts.blobs, 1);
    assert.equal(f.counts.trees, 1);
    assert.equal(f.counts.commits, 1);
    assert.equal(f.counts.refs, 1);
    assert.equal(JSON.parse(readFileSync(join(f.dir, "proposal-intent.json"), "utf8")).phase, "ready");
  } finally {
    f.cleanup();
  }
});

test("publishRepairProposal blocks when remote ref points to a different commit and handles uncreated pending ref honestly", async () => {
  const f1 = makeProposalFixture();
  try {
    f1.setOnCreateRef(async (branch) => {
      f1.refs.set(branch, "7".repeat(40));
      throw new Error("timeout");
    });
    const input = {
      directory: f1.dir,
      repository: "owner/repo",
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      investigationId: "inv-7",
      repairResult: f1.repairResult,
      repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
      policy: f1.policy,
      proposalApi: f1.proposalApi,
    };
    await assert.rejects(publishRepairProposal(input), /timeout/);
    await assert.rejects(publishRepairProposal(input), /different commit/i);
    assert.equal(f1.counts.refs, 1);
    assert.equal(existsSync(join(f1.dir, "proposal-blocker.json")), true);
  } finally {
    f1.cleanup();
  }

  const f2 = makeProposalFixture();
  try {
    f2.setOnCreateRef(async () => {
      throw new Error("connection reset before ref created");
    });
    const input = {
      directory: f2.dir,
      repository: "owner/repo",
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      investigationId: "inv-7",
      repairResult: f2.repairResult,
      repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
      policy: f2.policy,
      proposalApi: f2.proposalApi,
    };
    await assert.rejects(publishRepairProposal(input), /connection reset/);
    await assert.rejects(publishRepairProposal({ ...input, reconcileOnly: true }), /not created/i);
    assert.equal(f2.counts.refs, 1);

    // Normal retry re-verifies PR freshness and creates ref once using the saved targetCommitSha
    f2.setOnCreateRef(undefined);
    const created = await publishRepairProposal(input);
    assert.equal(created.action, "created");
    assert.equal(f2.counts.commits, 1);
    assert.equal(f2.counts.refs, 2);
  } finally {
    f2.cleanup();
  }
});

test("publishRepairProposal reconciles interrupted comment write without duplicating branch or comment", async () => {
  const f = makeProposalFixture();
  try {
    const origCreate = f.commentApi.create.bind(f.commentApi);
    f.commentApi.create = async (body) => {
      await origCreate(body);
      throw new Error("comment response lost");
    };
    const input = {
      directory: f.dir,
      repository: "owner/repo",
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      investigationId: "inv-7",
      repairResult: f.repairResult,
      repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
      policy: f.policy,
      proposalApi: f.proposalApi,
      commentApi: f.commentApi,
      authorId: 99,
      reportInput: f.reportInput,
    };
    await assert.rejects(publishRepairProposal(input), /comment response lost/);
    assert.equal(f.counts.refs, 1);
    assert.equal(f.counts.comments, 1);
    assert.deepEqual(f.checkedShas, [COMMIT_SHA, COMMIT_SHA]);

    f.commentApi.create = origCreate;
    const recovered = await publishRepairProposal(input);
    assert.equal(recovered.action, "unchanged");
    assert.equal(recovered.comment?.action, "unchanged");
    assert.equal(f.counts.refs, 1);
    assert.equal(f.counts.comments, 1);
    assert.deepEqual(f.checkedShas, [COMMIT_SHA, COMMIT_SHA, COMMIT_SHA, COMMIT_SHA]);
  } finally {
    f.cleanup();
  }
});

test("publishRepairProposal does not overwrite proposal-blocker.json on lock contention", async () => {
  const f = makeProposalFixture();
  try {
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.setOnGetRef(async () => {
      entered();
      await gate;
      return null;
    });
    const input = {
      directory: f.dir,
      repository: "owner/repo",
      number: 5,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      investigationId: "inv-7",
      repairResult: f.repairResult,
      repairedFiles: [{ path: SAMPLE_FILE_PATH, content: SAMPLE_FILE_CONTENT }],
      policy: f.policy,
      proposalApi: f.proposalApi,
    };
    const first = publishRepairProposal(input);
    await waiting;
    try {
      await assert.rejects(publishRepairProposal(input), /locked/i);
      assert.equal(existsSync(join(f.dir, "proposal-blocker.json")), false);
    } finally {
      release();
    }
    const result = await first;
    assert.equal(result.action, "created");
  } finally {
    f.cleanup();
  }
});
