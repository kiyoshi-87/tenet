import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type {
  FrozenTest,
  MavenExecutor,
  MavenOutcome,
  PinnedRevisions,
  PreparedRevisions,
  ProcessResult,
} from "../contracts/index.js";
import { collectEnvSecrets, redactSecrets, redactValue } from "../diagnostics/failure.js";
import { prepareRevisions } from "../git/revisions.js";
import type { Finding } from "../investigation/investigator.js";
import { materializeFrozenTests, verifyFrozenTests } from "../runner/differential.js";
import {
  classifyGeneratedTest,
  generatedFailureEvidence,
  rejectExistingGeneratedReport,
} from "../runner/maven-outcome.js";
import { runOfflineMaven } from "../runner/maven-runner.js";
import { restoreFrozenTest } from "../sandbox/frozen-test.js";
import type { TirionWorkerOptions, WorkerExecutor } from "../sandbox/tirion-worker.js";
import { snapshotWorkspace, type WorkspaceSnapshot } from "../sandbox/workspace-snapshot.js";
import { durableWrite, isDirectoryNoFollow } from "../storage/fs.js";
import { buildDeterministicPatch } from "./patch.js";
import {
  TestIntegrityError,
  authorizeRepair,
  verifySnapshotBoundary,
  type AuthorizedRepairPolicy,
  type RepairAuthorization,
  type RepairEdit,
} from "./policy.js";
import {
  reviewRepair,
  type ReviewerAssessment,
  type ReviewerUsageRecorder,
} from "./reviewer.js";
import { verifyExistingSuiteReports, type ExistingSuiteVerification } from "./surefire-suite.js";
import { proposeRepairWithTirion } from "./worker.js";

export { verifyExistingSuiteReports, type ExistingSuiteVerification };

export interface RemoteChecksStatus {
  status: "pending" | "unavailable" | "failed";
  reason: string;
}

export interface ThreeWayProofResult {
  passed: boolean;
  base: MavenOutcome;
  originalCandidate: MavenOutcome;
  repairedCandidate: MavenOutcome;
  expectedFailureSignature: string;
  observedCandidateSignature?: string;
  signatureMatched: boolean;
  reason?: string;
}

export interface RepairAttemptRecord {
  attempt: number;
  workerSummary?: string;
  changedFiles: string[];
  patchPath?: string;
  patchSha256?: string;
  patchValid: boolean;
  testsPreserved: boolean;
  scopeValid: boolean;
  threeWayProof?: ThreeWayProofResult;
  existingSuite?: ExistingSuiteVerification;
  reviewer?: ReviewerAssessment;
  reviewerError?: string;
  deterministicPassed: boolean;
  failureReasons: string[];
  artifactPath?: string;
}

export interface AuthorizedRepairInput {
  repository: string;
  prTitle: string;
  prBody: string;
  finding: Finding;
  frozenTest: FrozenTest;
  authorization?: RepairAuthorization;
  revisions: PinnedRevisions;
  currentRevisions?: {
    baseSha: string;
    headSha: string;
  };
  maven: {
    image: string;
    cache: string;
    cacheType?: "bind" | "volume";
    timeoutMs: number;
  };
  worker: Omit<TirionWorkerOptions, "prompt">;
  artifactDirectory: string;
  reviewerProvider?: ModelProvider;
  remoteChecks?: RemoteChecksStatus;
  investigationId?: string;
}

export interface AuthorizedRepairDependencies {
  executeWorker?: WorkerExecutor;
  executeMaven?: MavenExecutor;
  prepareWorkspace?: (input: PinnedRevisions) => PreparedRevisions;
  recordUsage?: ReviewerUsageRecorder;
}

export interface RepairResult {
  status: "verified_locally" | "failed" | "unauthorized";
  reason?: string;
  localVerification: "passed" | "failed";
  remoteChecks: RemoteChecksStatus;
  autoMerge: false;
  contributorBranchModified: false;
  investigationId: string;
  attempts: RepairAttemptRecord[];
  winningAttempt?: number;
  patchPath?: string;
  patchSha256?: string;
  summaryPath?: string;
}

const DEFAULT_REMOTE_CHECKS: RemoteChecksStatus = {
  status: "unavailable",
  reason: "Remote CI/quality gate checks have not been executed for this local repair proposal",
};

const MISSING_REVIEWER_REASON =
  "Independent Omega reviewer provider is required for authorized repair";

function isMavenOutputPath(path: string): boolean {
  if (path === "target" || path.startsWith("target/")) return true;
  if (path.startsWith("src/") || path.includes("/src/")) return false;
  return /(?:^|\/)target(?:\/|$)/.test(path);
}

function isTestPath(path: string): boolean {
  return path.startsWith("src/test/") || path.includes("/src/test/");
}

function applyEditsSafely(workspace: string, edits: readonly RepairEdit[]): void {
  for (const edit of edits) {
    let parent = workspace;
    const parts = edit.path.split("/");
    const fileName = parts.at(-1);
    if (!fileName) {
      throw new Error(`Invalid repair target path: ${edit.path}`);
    }
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!isDirectoryNoFollow(parent)) {
        throw new Error(`Unsafe parent directory for repair edit: ${edit.path}`);
      }
    }
    const target = join(parent, fileName);
    const fd = openSync(target, constants.O_WRONLY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1) {
        throw new Error(`Unsafe repair target file: ${edit.path}`);
      }
      ftruncateSync(fd, 0);
      writeFileSync(fd, Buffer.from(edit.content, "utf8"));
    } finally {
      closeSync(fd);
    }
  }
}

function verifyFrozenTestBytes(artifact: FrozenTest): void {
  try {
    restoreFrozenTest(artifact);
  } catch (error) {
    throw new TestIntegrityError(error instanceof Error ? error.message : String(error));
  }
}

function materializeSingleFrozenTest(root: string, artifact: FrozenTest): void {
  try {
    materializeFrozenTests(root, [artifact]);
  } catch (error) {
    throw new TestIntegrityError(error instanceof Error ? error.message : String(error));
  }
}

function verifySingleFrozenTest(root: string, artifact: FrozenTest): void {
  try {
    verifyFrozenTests(root, [artifact]);
  } catch (error) {
    throw new TestIntegrityError(error instanceof Error ? error.message : String(error));
  }
}

function verifyWorkspaceIntactAfterMaven(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
): void {
  for (const [path, oldEntry] of before) {
    if (isMavenOutputPath(path)) continue;
    const current = after.get(path);
    if (
      !current ||
      current.type !== oldEntry.type ||
      current.mode !== oldEntry.mode ||
      current.digest !== oldEntry.digest
    ) {
      if (isTestPath(path)) {
        throw new TestIntegrityError(`Test file modified during repair: ${path}`);
      }
      throw new Error(`Workspace file modified during Maven execution: ${path}`);
    }
  }
  for (const path of after.keys()) {
    if (isMavenOutputPath(path) || before.has(path)) continue;
    if (isTestPath(path)) {
      throw new TestIntegrityError(`Unexpected test file added during repair: ${path}`);
    }
    throw new Error(`Unexpected workspace file added during Maven execution: ${path}`);
  }
}

function assertPreparedRevisionsMatch(prepared: PreparedRevisions, expected: PinnedRevisions): void {
  if (prepared.baseSha !== expected.baseSha || prepared.headSha !== expected.headSha) {
    throw new Error(
      `Stale prepared revisions: expected base ${expected.baseSha} / head ${expected.headSha}, got base ${prepared.baseSha} / head ${prepared.headSha}`,
    );
  }
}

function getProofFailureReason(
  baseOutcome: MavenOutcome,
  candOutcome: MavenOutcome,
  signatureMatched: boolean,
  repairedOutcome: MavenOutcome,
): string | undefined {
  if (baseOutcome !== "passed") {
    return `Frozen test did not pass base (got ${baseOutcome})`;
  }
  if (candOutcome !== "test_failure") {
    return `Frozen test did not fail original candidate (got ${candOutcome})`;
  }
  if (!signatureMatched) {
    return "Original candidate failure signature did not match confirmed finding";
  }
  if (repairedOutcome !== "passed") {
    return `Frozen test did not pass repaired candidate (got ${repairedOutcome})`;
  }
  return undefined;
}

function persistJson(path: string, value: unknown, extraSecrets: readonly string[]): void {
  durableWrite(path, JSON.stringify(redactValue(value, { extraSecrets }), null, 2) + "\n");
}

interface MavenSettings {
  image: string;
  cache: string;
  cacheType?: "bind" | "volume";
  timeoutMs: number;
}

async function runProofWorkspace(
  workspace: string,
  frozenTest: FrozenTest,
  mavenSettings: MavenSettings,
  identity: { investigationId: string; role: "base" | "candidate" | "repaired" },
  executeMaven: MavenExecutor,
): Promise<ProcessResult> {
  const beforeMaven = snapshotWorkspace(workspace);
  const execResult = await executeMaven({
    ...mavenSettings,
    workspace,
    identity,
  });
  verifySingleFrozenTest(workspace, frozenTest);
  const afterMaven = snapshotWorkspace(workspace);
  verifyWorkspaceIntactAfterMaven(beforeMaven, afterMaven);
  return execResult;
}

async function runThreeWayProof(params: {
  input: AuthorizedRepairInput;
  repairedCandidate: string;
  expectedFailureSignature: string;
  investigationId: string;
  mavenSettings: MavenSettings;
  prepareWorkspace: (input: PinnedRevisions) => PreparedRevisions;
  executeMaven: MavenExecutor;
}): Promise<ThreeWayProofResult> {
  const {
    input,
    repairedCandidate,
    expectedFailureSignature,
    investigationId,
    mavenSettings,
    prepareWorkspace,
    executeMaven,
  } = params;
  const proofRevs = prepareWorkspace(input.revisions);
  assertPreparedRevisionsMatch(proofRevs, input.revisions);
  for (const workspace of [proofRevs.base, proofRevs.candidate, repairedCandidate]) {
    rejectExistingGeneratedReport(workspace, input.frozenTest.path);
    materializeSingleFrozenTest(workspace, input.frozenTest);
    verifySingleFrozenTest(workspace, input.frozenTest);
  }

  const baseExec = await runProofWorkspace(
    proofRevs.base,
    input.frozenTest,
    mavenSettings,
    { investigationId, role: "base" },
    executeMaven,
  );
  const baseOutcome = classifyGeneratedTest(proofRevs.base, input.frozenTest.path, baseExec);

  const candExec = await runProofWorkspace(
    proofRevs.candidate,
    input.frozenTest,
    mavenSettings,
    { investigationId, role: "candidate" },
    executeMaven,
  );
  const candOutcome = classifyGeneratedTest(proofRevs.candidate, input.frozenTest.path, candExec);
  const candEvidence =
    candOutcome === "test_failure"
      ? generatedFailureEvidence(proofRevs.candidate, input.frozenTest.path, candExec)
      : undefined;

  const repairedExec = await runProofWorkspace(
    repairedCandidate,
    input.frozenTest,
    mavenSettings,
    { investigationId, role: "repaired" },
    executeMaven,
  );
  const repairedOutcome = classifyGeneratedTest(
    repairedCandidate,
    input.frozenTest.path,
    repairedExec,
  );

  const signatureMatched =
    candEvidence?.signature !== undefined && candEvidence.signature === expectedFailureSignature;
  const proofReason = getProofFailureReason(
    baseOutcome,
    candOutcome,
    signatureMatched,
    repairedOutcome,
  );
  return {
    passed: proofReason === undefined,
    base: baseOutcome,
    originalCandidate: candOutcome,
    repairedCandidate: repairedOutcome,
    expectedFailureSignature,
    ...(candEvidence?.signature ? { observedCandidateSignature: candEvidence.signature } : {}),
    signatureMatched,
    ...(proofReason ? { reason: proofReason } : {}),
  };
}

async function runExistingSuiteVerification(params: {
  input: AuthorizedRepairInput;
  policy: AuthorizedRepairPolicy;
  edits: readonly RepairEdit[];
  investigationId: string;
  mavenSettings: MavenSettings;
  prepareWorkspace: (input: PinnedRevisions) => PreparedRevisions;
  executeMaven: MavenExecutor;
}): Promise<ExistingSuiteVerification> {
  const { input, policy, edits, investigationId, mavenSettings, prepareWorkspace, executeMaven } =
    params;
  const suiteRevs = prepareWorkspace(input.revisions);
  assertPreparedRevisionsMatch(suiteRevs, input.revisions);
  const suiteBefore = snapshotWorkspace(suiteRevs.candidate);
  applyEditsSafely(suiteRevs.candidate, edits);
  const suiteAfterEdits = snapshotWorkspace(suiteRevs.candidate);
  verifySnapshotBoundary(suiteBefore, suiteAfterEdits, policy.allowedFiles);
  const suiteExec = await executeMaven({
    ...mavenSettings,
    workspace: suiteRevs.candidate,
    identity: { investigationId, role: "repaired" },
  });
  const suiteAfterMaven = snapshotWorkspace(suiteRevs.candidate);
  verifyWorkspaceIntactAfterMaven(suiteAfterEdits, suiteAfterMaven);
  return verifyExistingSuiteReports(suiteRevs.candidate, suiteExec);
}

interface AttemptOutcome {
  record: RepairAttemptRecord;
  stopReason?: "frozen_test_invalid" | "reviewer_incomplete";
}

async function runRepairAttempt(params: {
  attempt: number;
  input: AuthorizedRepairInput;
  policy: AuthorizedRepairPolicy;
  expectedFailureSignature: string;
  investigationId: string;
  previousFeedback?: string;
  extraSecrets: readonly string[];
  deps: {
    executeWorker?: WorkerExecutor;
    executeMaven: MavenExecutor;
    prepareWorkspace: (input: PinnedRevisions) => PreparedRevisions;
    recordUsage?: ReviewerUsageRecorder;
  };
}): Promise<AttemptOutcome> {
  const {
    attempt,
    input,
    policy,
    expectedFailureSignature,
    investigationId,
    previousFeedback,
    extraSecrets,
    deps,
  } = params;
  const redact = (value: string, maxBytes?: number) =>
    redactSecrets(value, { extraSecrets, ...(maxBytes !== undefined ? { maxBytes } : {}) });

  const failureReasons: string[] = [];
  const record: RepairAttemptRecord = {
    attempt,
    changedFiles: [],
    patchValid: false,
    testsPreserved: true,
    scopeValid: false,
    deterministicPassed: false,
    failureReasons,
  };
  let patchForReview: string | undefined;
  let frozenTestInvalid = false;

  try {
    try {
      verifyFrozenTestBytes(input.frozenTest);
    } catch (error) {
      frozenTestInvalid = true;
      throw error;
    }
    const repairedRevs = deps.prepareWorkspace(input.revisions);
    assertPreparedRevisionsMatch(repairedRevs, input.revisions);
    const beforeSnapshot = snapshotWorkspace(repairedRevs.candidate);
    const existingPaths = new Set(beforeSnapshot.keys());
    const allowedContents = policy.allowedFiles.map((path) => {
      const entry = beforeSnapshot.get(path);
      if (!entry || entry.type !== "file" || !entry.bytes) {
        throw new Error(`Allowed repair file missing or not a regular file: ${path}`);
      }
      return { path, content: entry.bytes.toString("utf8") };
    });

    const workerOutput = await proposeRepairWithTirion(
      {
        ...input.worker,
        promptInput: {
          repository: input.repository,
          prTitle: input.prTitle,
          prBody: input.prBody,
          intentQuotes: input.finding.supportingEvidence,
          rootCause: input.finding.rootCause,
          failureSummary: input.finding.outcome.failureSummary ?? input.finding.rootCause,
          frozenTest: input.frozenTest,
          allowedFiles: allowedContents,
          attempt,
          maxAttempts: policy.maxAttempts,
          ...(previousFeedback ? { previousFeedback } : {}),
        },
        allowedFiles: policy.allowedFiles,
        existingPaths,
      },
      deps.executeWorker,
    );
    record.workerSummary = redact(workerOutput.summary);

    applyEditsSafely(repairedRevs.candidate, workerOutput.edits);
    const afterSnapshot = snapshotWorkspace(repairedRevs.candidate);
    const boundary = verifySnapshotBoundary(
      beforeSnapshot,
      afterSnapshot,
      policy.allowedFiles,
      new Set([input.frozenTest.path]),
    );
    record.changedFiles = boundary.changedFiles;
    if (boundary.changedFiles.length === 0) {
      throw new Error("Repair produced no changes to allowed files");
    }
    record.scopeValid = true;

    const builtPatch = buildDeterministicPatch({
      before: beforeSnapshot,
      after: afterSnapshot,
      allowedFiles: policy.allowedFiles,
      changedFiles: boundary.changedFiles,
    });
    const patchMaxBytes = Buffer.byteLength(builtPatch.patch, "utf8") + 1024;
    const redactedPatch = redact(builtPatch.patch, patchMaxBytes);
    const patchContainsSecret = redactedPatch !== builtPatch.patch;
    const patchPath = join(input.artifactDirectory, `attempt-${attempt}.patch`);
    durableWrite(patchPath, redactedPatch);
    record.patchPath = patchPath;
    if (patchContainsSecret) {
      failureReasons.push("Repair patch contains potential secret material");
      record.patchValid = false;
    } else {
      record.patchSha256 = builtPatch.sha256;
      record.patchValid = true;
    }
    patchForReview = redactedPatch;

    const mavenSettings: MavenSettings = {
      image: input.maven.image,
      cache: input.maven.cache,
      cacheType: input.maven.cacheType,
      timeoutMs: input.maven.timeoutMs,
    };

    const proof = await runThreeWayProof({
      input,
      repairedCandidate: repairedRevs.candidate,
      expectedFailureSignature,
      investigationId,
      mavenSettings,
      prepareWorkspace: deps.prepareWorkspace,
      executeMaven: deps.executeMaven,
    });
    record.threeWayProof = proof;
    if (proof.reason) failureReasons.push(proof.reason);

    const suiteResult = await runExistingSuiteVerification({
      input,
      policy,
      edits: workerOutput.edits,
      investigationId,
      mavenSettings,
      prepareWorkspace: deps.prepareWorkspace,
      executeMaven: deps.executeMaven,
    });
    record.existingSuite = suiteResult;
    if (!suiteResult.passed) {
      failureReasons.push(suiteResult.reason ?? "Existing suite verification failed");
    }

    if (!input.reviewerProvider) {
      record.reviewerError = MISSING_REVIEWER_REASON;
    } else if (patchForReview) {
      try {
        record.reviewer = await reviewRepair(
          {
            repository: input.repository,
            prTitle: input.prTitle,
            intentQuotes: input.finding.supportingEvidence,
            rootCause: input.finding.rootCause,
            failureSignature: expectedFailureSignature,
            failureSummary: input.finding.outcome.failureSummary ?? input.finding.rootCause,
            allowedFiles: policy.allowedFiles,
            touchedFiles: record.changedFiles,
            patch: patchForReview,
            frozenTestPath: input.frozenTest.path,
            frozenTestSha256: input.frozenTest.sha256,
            threeWayProof: {
              base: proof.base,
              originalCandidate: proof.originalCandidate,
              repairedCandidate: proof.repairedCandidate,
              signatureMatched: proof.signatureMatched,
            },
            existingSuite: suiteResult,
            attempt,
          },
          input.reviewerProvider,
          deps.recordUsage,
        );
      } catch (reviewError) {
        record.reviewerError = redact(
          reviewError instanceof Error ? reviewError.message : String(reviewError),
        );
      }
    }
  } catch (error) {
    if (error instanceof TestIntegrityError) {
      record.testsPreserved = false;
    }
    failureReasons.push(redact(error instanceof Error ? error.message : String(error)));
  }

  record.failureReasons = failureReasons.map((reason) => redact(reason));
  record.deterministicPassed =
    record.scopeValid &&
    record.testsPreserved &&
    record.patchValid &&
    record.threeWayProof?.passed === true &&
    record.existingSuite?.passed === true &&
    record.failureReasons.length === 0;

  const attemptPath = join(input.artifactDirectory, `attempt-${attempt}.json`);
  record.artifactPath = attemptPath;
  persistJson(attemptPath, record, extraSecrets);

  if (frozenTestInvalid) {
    return { record, stopReason: "frozen_test_invalid" };
  }
  if (record.deterministicPassed && (!record.reviewer || record.reviewerError)) {
    return { record, stopReason: "reviewer_incomplete" };
  }
  return { record };
}

function finalizeRepair(params: {
  investigationId: string;
  remoteChecks: RemoteChecksStatus;
  attempts: RepairAttemptRecord[];
  winningRecord?: RepairAttemptRecord;
  summaryPath: string;
  extraSecrets: readonly string[];
}): RepairResult {
  const { investigationId, remoteChecks, attempts, winningRecord, summaryPath, extraSecrets } =
    params;
  const redact = (value: string) => redactSecrets(value, { extraSecrets });
  const sanitizedRemoteChecks: RemoteChecksStatus = {
    status: remoteChecks.status,
    reason: redact(remoteChecks.reason),
  };

  const localPassed = winningRecord !== undefined;
  const remoteFailed = sanitizedRemoteChecks.status === "failed";
  const lastAttempt = attempts.at(-1);

  let status: RepairResult["status"] = "failed";
  let reason: string | undefined;
  if (localPassed && !remoteFailed) {
    status = "verified_locally";
  } else if (localPassed && remoteFailed) {
    reason = `Remote checks failed: ${sanitizedRemoteChecks.reason}`;
  } else if (lastAttempt?.deterministicPassed && lastAttempt.reviewerError) {
    reason = lastAttempt.reviewerError;
  } else {
    reason =
      lastAttempt?.failureReasons.join("; ") ||
      lastAttempt?.reviewerError ||
      "Repair failed deterministic verification";
  }

  const result: RepairResult = {
    status,
    ...(reason !== undefined ? { reason: redact(reason) } : {}),
    localVerification: localPassed ? "passed" : "failed",
    remoteChecks: sanitizedRemoteChecks,
    autoMerge: false,
    contributorBranchModified: false,
    investigationId,
    attempts,
    ...(winningRecord ? { winningAttempt: winningRecord.attempt } : {}),
    ...(winningRecord?.patchPath ? { patchPath: winningRecord.patchPath } : {}),
    ...(winningRecord?.patchSha256 ? { patchSha256: winningRecord.patchSha256 } : {}),
    summaryPath,
  };
  persistJson(summaryPath, result, extraSecrets);
  return result;
}

/**
 * Orchestrate an explicitly authorized, bounded third-workspace repair loop (at most 2 attempts).
 * Deterministic gates enforce authorization, head freshness, edit scope, frozen/existing test
 * integrity, three-way proof, existing suite XML results, and patch safety regardless of reviewer
 * opinion. An independent Omega reviewer must complete before returning verified_locally.
 */
export async function runAuthorizedRepair(
  input: AuthorizedRepairInput,
  deps: AuthorizedRepairDependencies = {},
): Promise<RepairResult> {
  const investigationId = input.investigationId ?? randomUUID();
  const extraSecrets = collectEnvSecrets();
  const remoteChecks = input.remoteChecks ?? DEFAULT_REMOTE_CHECKS;
  const executeMaven = deps.executeMaven ?? runOfflineMaven;
  const prepareWorkspace = deps.prepareWorkspace ?? prepareRevisions;

  mkdirSync(input.artifactDirectory, { recursive: true, mode: 0o700 });
  const summaryPath = join(input.artifactDirectory, "repair-summary.json");

  const expectedFailureSignature = input.finding.outcome.failureSignature;
  const auth = authorizeRepair({
    authorization: input.authorization,
    repository: input.repository,
    finding: input.finding,
    expectedFailureSignature,
  });
  if (!auth.authorized || !expectedFailureSignature) {
    const result: RepairResult = {
      status: "unauthorized",
      reason: redactSecrets(
        auth.authorized ? "Finding is missing a failure signature" : auth.reason,
        { extraSecrets },
      ),
      localVerification: "failed",
      remoteChecks: {
        status: remoteChecks.status,
        reason: redactSecrets(remoteChecks.reason, { extraSecrets }),
      },
      autoMerge: false,
      contributorBranchModified: false,
      investigationId,
      attempts: [],
      summaryPath,
    };
    persistJson(summaryPath, result, extraSecrets);
    return result;
  }

  if (
    input.currentRevisions &&
    (input.currentRevisions.baseSha !== input.revisions.baseSha ||
      input.currentRevisions.headSha !== input.revisions.headSha)
  ) {
    const result: RepairResult = {
      status: "failed",
      reason: redactSecrets(
        `Stale revisions: expected base ${input.revisions.baseSha} / head ${input.revisions.headSha}, got base ${input.currentRevisions.baseSha} / head ${input.currentRevisions.headSha}`,
        { extraSecrets },
      ),
      localVerification: "failed",
      remoteChecks: {
        status: remoteChecks.status,
        reason: redactSecrets(remoteChecks.reason, { extraSecrets }),
      },
      autoMerge: false,
      contributorBranchModified: false,
      investigationId,
      attempts: [],
      summaryPath,
    };
    persistJson(summaryPath, result, extraSecrets);
    return result;
  }

  const attempts: RepairAttemptRecord[] = [];
  let previousFeedback: string | undefined;
  let winningRecord: RepairAttemptRecord | undefined;

  for (let attempt = 1; attempt <= auth.policy.maxAttempts; attempt++) {
    const outcome = await runRepairAttempt({
      attempt,
      input,
      policy: auth.policy,
      expectedFailureSignature,
      investigationId,
      previousFeedback,
      extraSecrets,
      deps: {
        executeWorker: deps.executeWorker,
        executeMaven,
        prepareWorkspace,
        recordUsage: deps.recordUsage,
      },
    });
    attempts.push(outcome.record);

    if (outcome.record.deterministicPassed && outcome.record.reviewer && !outcome.record.reviewerError) {
      winningRecord = outcome.record;
      break;
    }
    if (outcome.stopReason !== undefined) {
      break;
    }
    previousFeedback = redactSecrets(
      `Attempt ${attempt} failed deterministic verification: ${outcome.record.failureReasons.join("; ")}`,
      { extraSecrets, maxBytes: 4000 },
    );
  }

  return finalizeRepair({
    investigationId,
    remoteChecks,
    attempts,
    winningRecord,
    summaryPath,
    extraSecrets,
  });
}
