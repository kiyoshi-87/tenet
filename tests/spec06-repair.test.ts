import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { functionModel } from "@future-agi/omega-core/testing";
import type { MavenExecutor, MavenRun, ProcessResult } from "../src/contracts/index.js";
import type { Finding } from "../src/investigation/investigator.js";
import { generatedFailureEvidence } from "../src/runner/maven-outcome.js";
import { freezeTest } from "../src/sandbox/frozen-test.js";
import type { WorkerExecutor } from "../src/sandbox/tirion-worker.js";
import {
  runAuthorizedRepair,
  verifyExistingSuiteReports,
  type AuthorizedRepairInput,
} from "../src/repair/repair.js";

const IMAGE = `maven@sha256:${"a".repeat(64)}`;
const SERVICE_PATH = "src/main/java/com/example/ShippingService.java";
const EXISTING_TEST_PATH = "src/test/java/com/example/ShippingTest.java";
const FROZEN_TEST_PATH = "src/test/java/com/example/ShippingRegressionTest.java";
const FROZEN_CLASS = "com.example.ShippingRegressionTest";
const EXISTING_CLASS = "com.example.ShippingTest";

const BASE_SERVICE = "class ShippingService {\n  boolean free(int total) { return total >= 500; }\n}\n";
const CAND_SERVICE = "class ShippingService {\n  boolean free(int total) { return total > 500; }\n}\n";
const FIXED_SERVICE = "class ShippingService {\n  boolean free(int total) { return total >= 500; }\n}\n";
const EXISTING_TEST = "class ShippingTest {}\n";
const FROZEN_TEST_SOURCE = "class ShippingRegressionTest {}\n";

function passXml(className: string, count = 1): string {
  const cases = Array.from(
    { length: count },
    (_, i) => `<testcase classname="${className}" name="test${i}" time="0.01"/>`,
  ).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${className}" tests="${count}" failures="0" errors="0" skipped="0">${cases}</testsuite>\n`;
}

function failXml(className: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${className}" tests="1" failures="1" errors="0" skipped="0"><testcase classname="${className}" name="freeAt500" time="0.01"><failure type="org.opentest4j.AssertionFailedError" message="${message}">stack</failure></testcase></testsuite>\n`;
}

function writeReport(workspace: string, className: string, xml: string): void {
  const dir = join(workspace, "target", "surefire-reports");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `TEST-${className}.xml`), xml, "utf8");
}

function createFixtureRepo(): {
  root: string;
  repo: string;
  dataDir: string;
  artifactDir: string;
  cacheDir: string;
  binary: string;
  accountFile: string;
  baseSha: string;
  headSha: string;
  expectedSignature: string;
} {
  const root = mkdtempSync(join(tmpdir(), "tenet-spec06-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  const artifactDir = join(root, "artifacts");
  const cacheDir = join(root, "cache");
  mkdirSync(repo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const env = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (args: string[]) =>
    execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Test", "-c", "user.email=test@invalid", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

  git(["init", "-b", "main"]);
  mkdirSync(join(repo, "src/main/java/com/example"), { recursive: true });
  mkdirSync(join(repo, "src/test/java/com/example"), { recursive: true });
  writeFileSync(join(repo, SERVICE_PATH), BASE_SERVICE, "utf8");
  writeFileSync(join(repo, EXISTING_TEST_PATH), EXISTING_TEST, "utf8");
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  git(["checkout", "-b", "pr"]);
  writeFileSync(join(repo, SERVICE_PATH), CAND_SERVICE, "utf8");
  git(["add", "."]);
  git(["commit", "-m", "candidate regression"]);
  const headSha = git(["rev-parse", "HEAD"]);
  git(["checkout", "main"]);

  const binary = join(root, "tirion");
  const accountFile = join(root, "TIRION_CREDENTIAL_0123456789ABCDEF0123456789ABCDEF.json");
  writeFileSync(binary, "mock tirion", "utf8");
  writeFileSync(accountFile, "mock oauth", "utf8");

  // Compute real signature using the repo's own generatedFailureEvidence helper.
  const sigWorkspace = join(root, "sig");
  writeReport(sigWorkspace, FROZEN_CLASS, failXml(FROZEN_CLASS, "expected free shipping at 500"));
  const ev = generatedFailureEvidence(sigWorkspace, FROZEN_TEST_PATH, {
    code: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
  });
  assert.ok(ev);

  return {
    root,
    repo,
    dataDir,
    artifactDir,
    cacheDir,
    binary,
    accountFile,
    baseSha,
    headSha,
    expectedSignature: ev.signature,
  };
}

const PRE_SHIFT = {
  authorizedAt: "2026-01-10T08:00:00Z",
  shiftStartedAt: "2026-01-10T09:00:00Z",
};

function makeInput(
  fx: ReturnType<typeof createFixtureRepo>,
  overrides: Partial<AuthorizedRepairInput> = {},
): AuthorizedRepairInput {
  const frozenTest = freezeTest(FROZEN_TEST_PATH, Buffer.from(FROZEN_TEST_SOURCE, "utf8"));
  const finding: Finding = {
    scenarioId: "free-shipping",
    path: FROZEN_TEST_PATH,
    recommendation: "confirmed_regression",
    classification: "confirmed_regression",
    rootCause: "Changed >= 500 to > 500",
    codeLocations: [`${SERVICE_PATH}:2`],
    minimalInput: "500",
    confidence: 0.9,
    action: "Restore >= 500",
    supportingEvidence: [
      {
        evidenceRef: "pr:body",
        quote: "Orders of exactly 500 qualify for free shipping.",
        relevance: "Requires free shipping at 500",
      },
    ],
    contradictingEvidence: [],
    outcome: {
      path: FROZEN_TEST_PATH,
      base: "passed",
      candidate: "test_failure",
      failureSignature: fx.expectedSignature,
      failureSummary: "freeAt500 failed",
      rerun: {
        base: "passed",
        candidate: "test_failure",
        failureSignature: fx.expectedSignature,
        failureSummary: "freeAt500 failed",
      },
    },
  };
  return {
    repository: "acme/orders",
    prTitle: "Refactor shipping",
    prBody: "Orders of exactly 500 qualify for free shipping.",
    finding,
    frozenTest,
    authorization: {
      enabled: true,
      repository: "acme/orders",
      allowedFiles: [SERVICE_PATH],
      maxAttempts: 2,
      ...PRE_SHIFT,
    },
    revisions: {
      repository: fx.repo,
      baseSha: fx.baseSha,
      headSha: fx.headSha,
      dataDirectory: fx.dataDir,
    },
    maven: {
      image: IMAGE,
      cache: fx.cacheDir,
      timeoutMs: 10_000,
    },
    worker: {
      binary: fx.binary,
      accountFile: fx.accountFile,
      profile: "chatgpt",
      model: "gpt-6.1-terra",
      evidenceRoot: fx.root,
      timeoutMs: 30_000,
    },
    artifactDirectory: fx.artifactDir,
    reviewerProvider: functionModel({
      id: "reviewer-approve",
      respond: () =>
        JSON.stringify({
          recommendation: "approve",
          rationale: "Minimal fix matching stated intent.",
          scopeConcerns: [],
          evidenceAssessment: "Three-way proof and existing suite pass.",
          confidence: 0.95,
        }),
    }),
    ...overrides,
  };
}

function mockWorkerReturning(
  edits: Array<{ path: string; content: string }>,
  summary = "Restore >= 500",
  onPrompt?: (prompt: string) => void,
): WorkerExecutor {
  return async (args) => {
    const work = args[args.indexOf("/work") - 1]!;
    onPrompt?.(readFileSync(join(work, "prompt.txt"), "utf8"));
    writeFileSync(join(work, "result.json"), JSON.stringify({ summary, edits }));
    return { stdout: "", stderr: "ok" };
  };
}

function standardMavenMock(options: {
  candidateMessage?: string;
  repairedFrozenPasses?: boolean;
  existingSuiteResult?: (workspace: string) => ProcessResult;
  mutateFrozenInRepaired?: boolean;
  mutateExistingInSuite?: boolean;
  rolesSeen?: string[];
} = {}): MavenExecutor {
  return async (run: MavenRun) => {
    options.rolesSeen?.push(run.identity?.role ?? "none");
    const service = readFileSync(join(run.workspace, SERVICE_PATH), "utf8");
    const hasFrozen = (() => {
      try {
        readFileSync(join(run.workspace, FROZEN_TEST_PATH), "utf8");
        return true;
      } catch {
        return false;
      }
    })();
    if (run.identity?.role === "base") {
      assert.ok(hasFrozen);
      writeReport(run.workspace, FROZEN_CLASS, passXml(FROZEN_CLASS));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    if (run.identity?.role === "candidate") {
      assert.ok(hasFrozen);
      writeReport(
        run.workspace,
        FROZEN_CLASS,
        failXml(FROZEN_CLASS, options.candidateMessage ?? "expected free shipping at 500"),
      );
      return { code: 1, stdout: "", stderr: "", timedOut: false };
    }
    if (run.identity?.role === "repaired" && hasFrozen) {
      if (options.mutateFrozenInRepaired) {
        writeFileSync(join(run.workspace, FROZEN_TEST_PATH), "tampered\n", "utf8");
      }
      const passes = options.repairedFrozenPasses ?? service.includes(">= 500");
      writeReport(
        run.workspace,
        FROZEN_CLASS,
        passes ? passXml(FROZEN_CLASS) : failXml(FROZEN_CLASS, "still broken"),
      );
      return { code: passes ? 0 : 1, stdout: "", stderr: "", timedOut: false };
    }
    // Existing suite workspace (repaired, no frozen test)
    if (options.mutateExistingInSuite) {
      writeFileSync(join(run.workspace, EXISTING_TEST_PATH), "weakened\n", "utf8");
    }
    if (options.existingSuiteResult) {
      return options.existingSuiteResult(run.workspace);
    }
    writeReport(run.workspace, EXISTING_CLASS, passXml(EXISTING_CLASS, 2));
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
}

test("successful authorized repair passes three-way proof, existing suite, reviewer, and persists 0600 artifacts", async () => {
  const fx = createFixtureRepo();
  try {
    const rolesSeen: string[] = [];
    const input = makeInput(fx, {
      remoteChecks: { status: "pending", reason: "Draft proposal branch awaiting CI" },
    });
    const result = await runAuthorizedRepair(input, {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: standardMavenMock({ rolesSeen }),
    });

    assert.equal(result.status, "verified_locally");
    assert.equal(result.localVerification, "passed");
    assert.deepEqual(result.remoteChecks, {
      status: "pending",
      reason: "Draft proposal branch awaiting CI",
    });
    assert.equal(result.autoMerge, false);
    assert.equal(result.contributorBranchModified, false);
    assert.equal(result.attempts.length, 1);
    assert.deepEqual(rolesSeen, ["base", "candidate", "repaired", "repaired"]);

    const attempt = result.attempts[0]!;
    assert.equal(attempt.threeWayProof?.passed, true);
    assert.equal(attempt.existingSuite?.passed, true);
    assert.equal(attempt.existingSuite?.testCount, 2);
    assert.equal(attempt.reviewer?.recommendation, "approve");
    assert.ok(attempt.patchSha256);
    assert.ok(attempt.patchPath);
    assert.equal(statSync(attempt.patchPath).mode & 0o777, 0o600);
    assert.ok(readFileSync(attempt.patchPath, "utf8").includes("+  boolean free(int total) { return total >= 500; }"));

    assert.ok(result.summaryPath);
    assert.equal(statSync(result.summaryPath).mode & 0o777, 0o600);
    const persisted = JSON.parse(readFileSync(result.summaryPath, "utf8"));
    assert.equal(persisted.localVerification, "passed");
    assert.equal(persisted.remoteChecks.status, "pending");

    // Verify original fixture repo is completely untouched.
    const repoService = readFileSync(join(fx.repo, SERVICE_PATH), "utf8");
    assert.equal(repoService, BASE_SERVICE);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("unauthorized or report-only repair stops before invoking Tirion or Maven", async () => {
  const fx = createFixtureRepo();
  try {
    let workerCalls = 0;
    let mavenCalls = 0;
    const result = await runAuthorizedRepair(
      makeInput(fx, {
        authorization: { enabled: false, repository: "acme/orders", allowedFiles: [SERVICE_PATH] },
      }),
      {
        executeWorker: async () => {
          workerCalls++;
          return { stdout: "", stderr: "" };
        },
        executeMaven: async () => {
          mavenCalls++;
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
    );
    assert.equal(result.status, "unauthorized");
    assert.equal(result.localVerification, "failed");
    assert.equal(result.remoteChecks.status, "unavailable");
    assert.equal(result.autoMerge, false);
    assert.equal(result.contributorBranchModified, false);
    assert.equal(workerCalls, 0);
    assert.equal(mavenCalls, 0);
    assert.ok(result.summaryPath);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("out-of-scope edits are blocked and retained across at most 2 attempts", async () => {
  const fx = createFixtureRepo();
  try {
    let workerCalls = 0;
    const seenPrompts: string[] = [];
    const result = await runAuthorizedRepair(
      makeInput(fx, {
        authorization: {
          enabled: true,
          repository: "acme/orders",
          allowedFiles: [SERVICE_PATH],
          maxAttempts: 5, // must be capped at 2
          ...PRE_SHIFT,
        },
      }),
      {
        executeWorker: async (args) => {
          workerCalls++;
          const work = args[args.indexOf("/work") - 1]!;
          seenPrompts.push(readFileSync(join(work, "prompt.txt"), "utf8"));
          writeFileSync(
            join(work, "result.json"),
            JSON.stringify({
              summary: "edit wrong file",
              edits: [{ path: "src/main/java/com/example/Other.java", content: "bad" }],
            }),
          );
          return { stdout: "", stderr: "" };
        },
        executeMaven: standardMavenMock(),
      },
    );
    assert.equal(workerCalls, 2);
    assert.equal(result.status, "failed");
    assert.equal(result.localVerification, "failed");
    assert.equal(result.attempts.length, 2);
    assert.ok(seenPrompts[1]?.includes("Out-of-scope repair edit"));
    assert.ok(result.attempts[0]?.failureReasons.some((r) => /Out-of-scope/.test(r)));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("blocks frozen test tampering and existing test modification", async () => {
  const fx = createFixtureRepo();
  try {
    const frozenTamper = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: standardMavenMock({ mutateFrozenInRepaired: true }),
    });
    assert.equal(frozenTamper.status, "failed");
    assert.equal(frozenTamper.localVerification, "failed");
    assert.ok(
      frozenTamper.attempts.every((a) =>
        a.failureReasons.some((r) => /Frozen test changed/i.test(r)),
      ),
    );

    const existingTamper = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: standardMavenMock({ mutateExistingInSuite: true }),
    });
    assert.equal(existingTamper.status, "failed");
    assert.equal(existingTamper.localVerification, "failed");
    assert.ok(
      existingTamper.attempts.every((a) =>
        a.failureReasons.some((r) => /Test file modified/i.test(r)),
      ),
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("reviewer approve cannot override mismatched signature or failing existing suite", async () => {
  const fx = createFixtureRepo();
  try {
    const sigMismatch = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: standardMavenMock({ candidateMessage: "different unrelated failure" }),
    });
    assert.equal(sigMismatch.status, "failed");
    assert.equal(sigMismatch.localVerification, "failed");
    assert.equal(sigMismatch.attempts[0]?.reviewer?.recommendation, "approve");
    assert.ok(
      sigMismatch.attempts[0]?.failureReasons.some((r) => /signature/i.test(r)),
    );

    // Exit code 0 with Surefire failure XML must FAIL deterministic gate.
    const xmlFailure = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: standardMavenMock({
        existingSuiteResult: (workspace) => {
          writeReport(workspace, EXISTING_CLASS, failXml(EXISTING_CLASS, "existing test broke"));
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
      }),
    });
    assert.equal(xmlFailure.status, "failed");
    assert.equal(xmlFailure.localVerification, "failed");
    assert.equal(xmlFailure.attempts[0]?.reviewer?.recommendation, "approve");
    assert.ok(xmlFailure.attempts[0]?.existingSuite?.passed === false);

    // Exit code 0 with missing Surefire reports must FAIL deterministic gate.
    const missingReport = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: standardMavenMock({
        existingSuiteResult: () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
      }),
    });
    assert.equal(missingReport.status, "failed");
    assert.equal(missingReport.localVerification, "failed");
    assert.ok(missingReport.attempts[0]?.existingSuite?.passed === false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("reviewer reject is recorded honestly while deterministic gates remain authoritative", async () => {
  const fx = createFixtureRepo();
  try {
    const result = await runAuthorizedRepair(
      makeInput(fx, {
        reviewerProvider: functionModel({
          id: "reviewer-reject",
          respond: () =>
            JSON.stringify({
              recommendation: "reject",
              rationale: "Advisory concern about style.",
              scopeConcerns: ["Check readability"],
              evidenceAssessment: "Proof passed.",
              confidence: 0.6,
            }),
        }),
      }),
      {
        executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
        executeMaven: standardMavenMock(),
      },
    );
    assert.equal(result.status, "verified_locally");
    assert.equal(result.localVerification, "passed");
    assert.equal(result.attempts[0]?.reviewer?.recommendation, "reject");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("redacts secrets from persisted artifacts and rejects patches containing secrets", async () => {
  const fx = createFixtureRepo();
  try {
    const secret = "sk-proj-" + "A".repeat(32);
    const result = await runAuthorizedRepair(
      makeInput(fx, {
        reviewerProvider: functionModel({
          id: "reviewer-secret",
          respond: () =>
            JSON.stringify({
              recommendation: "approve",
              rationale: `Checked with key=${secret}`,
              scopeConcerns: [],
              evidenceAssessment: "ok",
              confidence: 0.8,
            }),
        }),
      }),
      {
        executeWorker: mockWorkerReturning([
          {
            path: SERVICE_PATH,
            content: `class ShippingService {\n  String k = "${secret}";\n  boolean free(int total) { return total >= 500; }\n}\n`,
          },
        ]),
        executeMaven: standardMavenMock(),
      },
    );
    assert.equal(result.status, "failed");
    assert.equal(result.localVerification, "failed");
    assert.ok(result.summaryPath);
    const summaryText = readFileSync(result.summaryPath, "utf8");
    assert.ok(!summaryText.includes(secret));
    assert.ok(summaryText.includes("[REDACTED]"));
    assert.equal(result.attempts[0]?.patchSha256, undefined);
    const patchPath = result.attempts[0]?.patchPath;
    if (patchPath) {
      assert.ok(!readFileSync(patchPath, "utf8").includes(secret));
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("verifyExistingSuiteReports rejects DTD, symlinks, skipped tests, and zero tests", () => {
  const root = mkdtempSync(join(tmpdir(), "tenet-surefire-"));
  try {
    const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
    const reports = join(root, "target", "surefire-reports");
    mkdirSync(reports, { recursive: true });

    // Zero tests
    writeFileSync(
      join(reports, "TEST-Empty.xml"),
      `<?xml version="1.0"?><testsuite name="Empty" tests="0" failures="0" errors="0" skipped="0"></testsuite>`,
    );
    assert.equal(verifyExistingSuiteReports(root, ok).passed, false);

    // Skipped test
    writeFileSync(
      join(reports, "TEST-Empty.xml"),
      `<?xml version="1.0"?><testsuite name="Empty" tests="1" failures="0" errors="0" skipped="1"><testcase classname="Empty" name="a"><skipped/></testcase></testsuite>`,
    );
    assert.equal(verifyExistingSuiteReports(root, ok).passed, false);

    // DTD forbidden
    writeFileSync(
      join(reports, "TEST-Empty.xml"),
      `<!DOCTYPE testsuite SYSTEM "http://evil"><testsuite name="Empty" tests="1" failures="0" errors="0" skipped="0"><testcase classname="Empty" name="a"/></testsuite>`,
    );
    assert.equal(verifyExistingSuiteReports(root, ok).passed, false);

    // Symlink forbidden
    rmSync(join(reports, "TEST-Empty.xml"));
    const target = join(root, "outside.xml");
    writeFileSync(target, passXml("Empty", 1));
    symlinkSync(target, join(reports, "TEST-Empty.xml"));
    assert.equal(verifyExistingSuiteReports(root, ok).passed, false);

    // Valid
    rmSync(join(reports, "TEST-Empty.xml"));
    writeFileSync(join(reports, "TEST-Empty.xml"), passXml("Empty", 2));
    const verified = verifyExistingSuiteReports(root, ok);
    assert.equal(verified.passed, true);
    assert.equal(verified.testCount, 2);
    assert.equal(verified.reportCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("large clean patch (>16 KiB) is not truncated or falsely flagged as a secret", async () => {
  const fx = createFixtureRepo();
  try {
    const padding = Array.from({ length: 400 }, (_, i) => `  // benign line ${i}: ${"x".repeat(40)}`).join("\n");
    const largeFixed = `class ShippingService {\n  boolean free(int total) { return total >= 500; }\n${padding}\n}\n`;
    const result = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: largeFixed }]),
      executeMaven: standardMavenMock(),
    });
    assert.equal(result.status, "verified_locally");
    assert.equal(result.localVerification, "passed");
    assert.equal(result.attempts[0]?.patchValid, true);
    assert.ok(result.attempts[0]?.patchSha256);
    assert.ok(result.attempts[0]?.patchPath);
    const savedPatch = readFileSync(result.attempts[0].patchPath, "utf8");
    assert.ok(Buffer.byteLength(savedPatch, "utf8") > 16 * 1024);
    assert.ok(!savedPatch.includes("[truncated]"));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("authorized repair fails closed when reviewerProvider is missing or throws, while recording deterministicPassed", async () => {
  const fx = createFixtureRepo();
  const envSecret = "reviewer-boom-secret-876543";
  const prev = process.env.TENET_TEST_API_KEY;
  process.env.TENET_TEST_API_KEY = envSecret;
  try {
    const withoutReviewer = await runAuthorizedRepair(
      makeInput(fx, { reviewerProvider: undefined }),
      {
        executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
        executeMaven: standardMavenMock(),
      },
    );
    assert.equal(withoutReviewer.status, "failed");
    assert.equal(withoutReviewer.localVerification, "failed");
    assert.equal(withoutReviewer.winningAttempt, undefined);
    assert.equal(withoutReviewer.attempts.length, 1);
    assert.equal(withoutReviewer.attempts[0]?.deterministicPassed, true);
    assert.match(withoutReviewer.attempts[0]?.reviewerError ?? "", /reviewer provider is required/i);
    assert.match(withoutReviewer.reason ?? "", /reviewer provider is required/i);

    const throwingReviewer = await runAuthorizedRepair(
      makeInput(fx, {
        reviewerProvider: functionModel({
          id: "reviewer-throws",
          respond: () => {
            throw new Error(`provider exploded with ${envSecret}`);
          },
        }),
      }),
      {
        executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
        executeMaven: standardMavenMock(),
      },
    );
    assert.equal(throwingReviewer.status, "failed");
    assert.equal(throwingReviewer.localVerification, "failed");
    assert.equal(throwingReviewer.winningAttempt, undefined);
    assert.equal(throwingReviewer.attempts.length, 1);
    assert.equal(throwingReviewer.attempts[0]?.deterministicPassed, true);
    assert.ok(throwingReviewer.attempts[0]?.reviewerError);
    assert.ok(!throwingReviewer.attempts[0].reviewerError.includes(envSecret));
    assert.ok(throwingReviewer.summaryPath);
    assert.ok(!readFileSync(throwingReviewer.summaryPath, "utf8").includes(envSecret));
  } finally {
    if (prev === undefined) delete process.env.TENET_TEST_API_KEY;
    else process.env.TENET_TEST_API_KEY = prev;
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("remoteChecks failed does not return verified_locally while preserving localVerification passed", async () => {
  const fx = createFixtureRepo();
  try {
    const result = await runAuthorizedRepair(
      makeInput(fx, {
        remoteChecks: { status: "failed", reason: "SonarQube quality gate failed" },
      }),
      {
        executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
        executeMaven: standardMavenMock(),
      },
    );
    assert.equal(result.status, "failed");
    assert.equal(result.localVerification, "passed");
    assert.deepEqual(result.remoteChecks, {
      status: "failed",
      reason: "SonarQube quality gate failed",
    });
    assert.match(result.reason ?? "", /Remote checks failed/i);
    assert.equal(result.winningAttempt, 1);
    assert.ok(result.patchSha256);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("stale currentRevisions stops repair before worker or Maven and persists failure summary", async () => {
  const fx = createFixtureRepo();
  try {
    let workerCalls = 0;
    let mavenCalls = 0;
    const result = await runAuthorizedRepair(
      makeInput(fx, {
        currentRevisions: { baseSha: fx.baseSha, headSha: "f".repeat(40) },
      }),
      {
        executeWorker: async () => {
          workerCalls++;
          return { stdout: "", stderr: "" };
        },
        executeMaven: async () => {
          mavenCalls++;
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
    );
    assert.equal(workerCalls, 0);
    assert.equal(mavenCalls, 0);
    assert.equal(result.status, "failed");
    assert.equal(result.localVerification, "failed");
    assert.match(result.reason ?? "", /Stale revisions/i);
    assert.ok(result.summaryPath);
    const saved = JSON.parse(readFileSync(result.summaryPath, "utf8"));
    assert.equal(saved.status, "failed");
    assert.match(saved.reason, /Stale revisions/i);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("corrupted frozen test persists failure summary with testsPreserved false instead of throwing", async () => {
  const fx = createFixtureRepo();
  try {
    const good = freezeTest(FROZEN_TEST_PATH, Buffer.from(FROZEN_TEST_SOURCE, "utf8"));
    const corrupted = { ...good, sha256: "0".repeat(64) };
    let workerCalls = 0;
    const result = await runAuthorizedRepair(makeInput(fx, { frozenTest: corrupted }), {
      executeWorker: async () => {
        workerCalls++;
        return { stdout: "", stderr: "" };
      },
      executeMaven: standardMavenMock(),
    });
    assert.equal(workerCalls, 0);
    assert.equal(result.status, "failed");
    assert.equal(result.localVerification, "failed");
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0]?.testsPreserved, false);
    assert.match(result.reason ?? "", /integrity check failed/i);
    assert.ok(result.summaryPath);
    const saved = JSON.parse(readFileSync(result.summaryPath, "utf8"));
    assert.equal(saved.status, "failed");
    assert.equal(saved.attempts[0].testsPreserved, false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("detects added test files, base/candidate test tampering, and non-target workspace edits during Maven", async () => {
  const fx = createFixtureRepo();
  try {
    const addedTest = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: async (run) => {
        const hasFrozen = (() => {
          try {
            readFileSync(join(run.workspace, FROZEN_TEST_PATH), "utf8");
            return true;
          } catch {
            return false;
          }
        })();
        if (run.identity?.role === "base") {
          writeReport(run.workspace, FROZEN_CLASS, passXml(FROZEN_CLASS));
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (run.identity?.role === "candidate") {
          writeReport(
            run.workspace,
            FROZEN_CLASS,
            failXml(FROZEN_CLASS, "expected free shipping at 500"),
          );
          return { code: 1, stdout: "", stderr: "", timedOut: false };
        }
        if (run.identity?.role === "repaired" && hasFrozen) {
          writeFileSync(
            join(run.workspace, "src/test/java/com/example/SneakyTest.java"),
            "class SneakyTest {}\n",
            "utf8",
          );
          writeReport(run.workspace, FROZEN_CLASS, passXml(FROZEN_CLASS));
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        writeReport(run.workspace, EXISTING_CLASS, passXml(EXISTING_CLASS, 2));
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    assert.equal(addedTest.status, "failed");
    assert.equal(addedTest.attempts[0]?.testsPreserved, false);
    assert.ok(
      addedTest.attempts[0]?.failureReasons.some((r) => /Unexpected test file added/i.test(r)),
    );

    const baseTamper = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: async (run) => {
        if (run.identity?.role === "base") {
          writeFileSync(join(run.workspace, EXISTING_TEST_PATH), "tampered base test\n", "utf8");
          writeReport(run.workspace, FROZEN_CLASS, passXml(FROZEN_CLASS));
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        return standardMavenMock()(run);
      },
    });
    assert.equal(baseTamper.status, "failed");
    assert.equal(baseTamper.attempts[0]?.testsPreserved, false);
    assert.ok(
      baseTamper.attempts[0]?.failureReasons.some((r) => /Test file modified/i.test(r)),
    );

    const candTamper = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: async (run) => {
        if (run.identity?.role === "candidate") {
          writeFileSync(join(run.workspace, EXISTING_TEST_PATH), "tampered cand test\n", "utf8");
          writeReport(
            run.workspace,
            FROZEN_CLASS,
            failXml(FROZEN_CLASS, "expected free shipping at 500"),
          );
          return { code: 1, stdout: "", stderr: "", timedOut: false };
        }
        return standardMavenMock()(run);
      },
    });
    assert.equal(candTamper.status, "failed");
    assert.equal(candTamper.attempts[0]?.testsPreserved, false);
    assert.ok(
      candTamper.attempts[0]?.failureReasons.some((r) => /Test file modified/i.test(r)),
    );

    const nonTestEdit = await runAuthorizedRepair(makeInput(fx), {
      executeWorker: mockWorkerReturning([{ path: SERVICE_PATH, content: FIXED_SERVICE }]),
      executeMaven: async (run) => {
        if (run.identity?.role === "base") {
          writeFileSync(join(run.workspace, "pom.xml"), "<project/>", "utf8");
          writeReport(run.workspace, FROZEN_CLASS, passXml(FROZEN_CLASS));
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        return standardMavenMock()(run);
      },
    });
    assert.equal(nonTestEdit.status, "failed");
    assert.equal(nonTestEdit.attempts[0]?.testsPreserved, true);
    assert.ok(
      nonTestEdit.attempts[0]?.failureReasons.some((r) => /Unexpected workspace file added/i.test(r)),
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
