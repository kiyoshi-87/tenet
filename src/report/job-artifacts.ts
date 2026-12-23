import { join, relative, sep } from "node:path";
import type { MavenOutcome } from "../contracts/index.js";
import {
  evaluateRemoteChecks,
  type CheckRunResult,
  type CommitStatusResult,
  type RemoteCheckEvaluation,
  type RemoteCheckStatus,
} from "../github/remote-checks.js";
import {
  FINDING_CLASSIFICATIONS,
  type FindingClassification,
  type IntentQuote,
} from "../investigation/investigator.js";
import type { ReviewerAssessment } from "../repair/reviewer.js";
import { REPO_PATTERN } from "../storage/fs.js";
import {
  asFiniteNonNegative,
  asSafeInteger,
  asString,
  createNullMap,
  hasOwnValue,
  isDirectoryNoFollowSafe,
  isForbiddenKey,
  isRecord,
  isRegularFileNoFollow,
  isSafeJobKey,
  listDirectoryEntries,
  MAX_JSON_FILE_BYTES,
  readJsonlRecords,
  readJsonRecord,
} from "./fs-safe.js";
import {
  createEmptyCostAccumulator,
  createEmptyUsageSummary,
  parseJobUsage,
  type CostAccumulator,
  type ShiftUsageSummary,
} from "./usage.js";

const MAX_ERRORS_PER_JOB = 20;
const MAX_OBSERVED_CHECKS = 20;
const MAX_QUOTES_PER_FINDING = 5;
const WORKFLOW_STAGES = ["collect", "prepare", "analyze", "generate", "execute", "investigate"] as const;
const ACTIVE_JOB_STATUSES = new Set<ShiftJobStatus>(["running", "ready_to_publish", "publishing"]);
const HUMAN_REVIEW_CLASSIFICATIONS = new Set<FindingClassification>([
  "ambiguous",
  "confirmed_regression",
]);
const MAVEN_OUTCOMES = new Set<MavenOutcome>([
  "passed",
  "test_failure",
  "incompatible_test",
  "build_failure",
  "infrastructure_error",
  "missing_report",
  "invalid_report",
]);
const FINDING_CLASSIFICATION_SET = new Set<FindingClassification>(FINDING_CLASSIFICATIONS);
const REMOTE_CHECK_STATUSES = new Set<RemoteCheckStatus>(["passed", "pending", "unavailable", "failed"]);
const REVIEWER_RECOMMENDATIONS = new Set<ReviewerAssessment["recommendation"]>(["approve", "reject"]);
const JOB_STATUSES = new Set<ShiftJobStatus>([
  "queued",
  "running",
  "ready_to_publish",
  "publishing",
  "completed",
  "blocked",
  "superseded",
  "unknown",
]);
const REPAIR_STATUSES = new Set<ShiftRepairStatus>([
  "verified_locally",
  "failed",
  "unauthorized",
  "unknown",
]);
const LOCAL_VERIFICATION_STATUSES = new Set<ShiftLocalVerificationStatus>([
  "passed",
  "failed",
  "unavailable",
]);

export type ShiftJobStatus =
  | "queued"
  | "running"
  | "ready_to_publish"
  | "publishing"
  | "completed"
  | "blocked"
  | "superseded"
  | "unknown";

export type ShiftRepairStatus = "verified_locally" | "failed" | "unauthorized" | "unknown";

export type ShiftLocalVerificationStatus = "passed" | "failed" | "unavailable";

export type ShiftFindingClassification = FindingClassification | "unknown";

export type ShiftSuiteOutcome = "passed" | "failed" | "timed_out" | "unavailable";

export interface ShiftStageState {
  status: "completed" | "interrupted" | "artifact_without_receipt" | "pending";
  startedAt: string | null;
  sha256: string | null;
}

export interface ShiftRepairExistingSuite {
  passed: boolean;
  reportCount: number | null;
  testCount: number | null;
  failureCount: number | null;
  errorCount: number | null;
  skippedCount: number | null;
}

export interface ShiftRepairThreeWaySummary {
  passed: boolean;
  base: MavenOutcome | null;
  originalCandidate: MavenOutcome | null;
  repairedCandidate: MavenOutcome | null;
  signatureMatched: boolean | null;
}

export interface ShiftRepairSummary {
  status: ShiftRepairStatus;
  reason: string | null;
  localVerification: ShiftLocalVerificationStatus;
  remoteChecks: { status: RemoteCheckStatus; reason: string | null } | null;
  winningAttempt: number | null;
  attemptsCount: number;
  changedFiles: string[];
  threeWayProof: ShiftRepairThreeWaySummary | null;
  existingSuite: ShiftRepairExistingSuite | null;
  reviewerRecommendation: ReviewerAssessment["recommendation"] | null;
  reviewerConfidence: number | null;
  patchPath: string | null;
  patchSha256: string | null;
  autoMerge: false;
  contributorBranchModified: false;
}

export interface ShiftProposalSummary {
  proposalBranch: string | null;
  commitSha: string | null;
  url: string | null;
  action: string | null;
  remoteChecks: RemoteCheckEvaluation | null;
  ready: boolean | null;
  commentLinked: boolean | null;
  commentId: number | null;
  commentAction: string | null;
  commentError: string | null;
  blockerReason: string | null;
  autoMerge: false;
  contributorBranchModified: false;
}

export interface ShiftFindingDifferential {
  base: MavenOutcome;
  candidate: MavenOutcome;
  rerunMatched: boolean | null;
  failureSignature: string | null;
}

export interface ShiftFindingDetail {
  scenarioId: string;
  classification: ShiftFindingClassification;
  recommendation: ShiftFindingClassification | null;
  confidence: number | null;
  rootCause: string | null;
  minimalInput: string | null;
  testPath: string | null;
  codeLocations: string[];
  supportingEvidence: IntentQuote[];
  action: string | null;
  differential: ShiftFindingDifferential | null;
}

export interface ShiftObservedRemoteCheck {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface ShiftVerificationBreakdown {
  local: {
    existingSuitesBase: ShiftSuiteOutcome;
    existingSuitesCandidate: ShiftSuiteOutcome;
    repairThreeWayProof: "passed" | "failed" | "not_run";
    repairExistingSuite: ShiftRepairExistingSuite | null;
    reviewerRecommendation: ReviewerAssessment["recommendation"] | null;
    reviewerConfidence: number | null;
  };
  remoteCi: {
    prHeadAtCollect: {
      baseSha: string | null;
      headSha: string | null;
      status: RemoteCheckStatus;
      observedChecks: ShiftObservedRemoteCheck[];
      reasons: string[];
    } | null;
    proposalBranch: {
      branch: string | null;
      commitSha: string | null;
      evaluation: RemoteCheckEvaluation;
    } | null;
  };
  sonarQube: {
    scope: "proposal_branch" | "pr_head" | "unconfigured";
    commitSha: string | null;
    status: RemoteCheckStatus;
    reason: string | null;
  };
}

export interface ShiftBlockedDetail {
  stage: string | null;
  errorSummary: string | null;
  causeSummary: string | null;
  nextStep: string;
}

export interface ShiftJobLinks {
  prUrl: string | null;
  commentUrl: string | null;
  proposalUrl: string | null;
  issueUrls: Record<string, string>;
}

export interface ShiftJobSummary {
  key: string;
  repository: string | null;
  number: number | null;
  prTitle: string | null;
  baseSha: string | null;
  headSha: string | null;
  investigationId: string | null;
  status: ShiftJobStatus;
  reason: string | null;
  publicationReason: string | null;
  publicationOutcome: string | null;
  blockedReport: string | null;
  publicationReconciliation: boolean;
  supersededFrom: string | null;
  attempts: {
    count: number;
    resumedCount: number;
    omegaRunIds: string[];
    attemptIds: string[];
  };
  stages: Record<string, ShiftStageState>;
  unclosedStartedStages: string[];
  prepare: { status: string; reason: string | null } | null;
  scenarios: { selectedCount: number; omittedCount: number; coverage: string | null } | null;
  existingSuites: {
    base: { code: number | null; timedOut: boolean } | null;
    candidate: { code: number | null; timedOut: boolean } | null;
    generatedOutcomesCount: number | null;
  } | null;
  findings: {
    total: number;
    byClassification: Record<string, number>;
    humanReviewItems: Array<{
      scenarioId: string;
      classification: ShiftFindingClassification;
      action: string;
    }>;
  } | null;
  findingDetails: ShiftFindingDetail[];
  collectRemoteChecks: RemoteCheckEvaluation | null;
  verification: ShiftVerificationBreakdown;
  blockedDetail: ShiftBlockedDetail | null;
  links: ShiftJobLinks;
  publication: {
    status: "published" | "blocked" | "pending" | "none";
    id: number | null;
    action: string | null;
    digest: string | null;
    blockerReason: string | null;
    intentPhase: string | null;
  };
  repair: ShiftRepairSummary | null;
  proposal: ShiftProposalSummary | null;
  usage: ShiftUsageSummary;
  errors: {
    count: number;
    skippedMalformedLines: number;
    summaries: string[];
  };
  ciOrGateState: RemoteCheckStatus;
  qualityGateStatus: RemoteCheckStatus;
  evidencePaths: string[];
  relativeEvidencePaths: Record<string, string>;
  interrupted: boolean;
}

export interface RawMonitorJob {
  repository?: unknown;
  number?: unknown;
  baseSha?: unknown;
  headSha?: unknown;
  key?: unknown;
  status?: unknown;
  reason?: unknown;
  publicationReason?: unknown;
  publicationOutcome?: unknown;
  blockedReport?: unknown;
  publicationReconciliation?: unknown;
  supersededFrom?: unknown;
}

export interface JobReadContext {
  jobDirectory: string;
  jobKey: string;
  reportDirectory: string;
  warnings: string[];
  evidencePaths: string[];
  relativeEvidencePaths: Record<string, string>;
}

export interface ParseJobOptions {
  repairDirectories?: Record<string, string>;
  proposalDirectories?: Record<string, string>;
  requiredChecks?: readonly string[];
  requiredQualityGate?: string;
  reportDirectory: string;
}

function asEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : fallback;
}

function asOptionalEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
): T | null {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : null;
}

function asClassification(value: unknown): ShiftFindingClassification {
  return typeof value === "string" &&
    !isForbiddenKey(value) &&
    FINDING_CLASSIFICATION_SET.has(value as FindingClassification)
    ? (value as FindingClassification)
    : "unknown";
}

function toRelativePosix(fromDir: string, targetPath: string): string {
  const rel = relative(fromDir, targetPath);
  if (!rel) return ".";
  return rel.split(sep).join("/");
}

function recordEvidence(ctx: JobReadContext, label: string | null, fullPath: string): void {
  ctx.evidencePaths.push(fullPath);
  if (label && !isForbiddenKey(label) && !Object.hasOwn(ctx.relativeEvidencePaths, label)) {
    ctx.relativeEvidencePaths[label] = toRelativePosix(ctx.reportDirectory, fullPath);
  }
}

function isValidGitHubIdentity(repository: string | null, id: number | null): repository is string {
  return (
    repository !== null &&
    REPO_PATTERN.test(repository) &&
    !repository.split("/").some((part) => part === "." || part === "..") &&
    id !== null &&
    Number.isSafeInteger(id) &&
    id >= 1
  );
}

export function buildJobLinks(
  repository: string | null,
  number: number | null,
  commentId: number | null,
  proposalUrl: string | null,
  issueNumbers: readonly number[],
): ShiftJobLinks {
  const prValid = isValidGitHubIdentity(repository, number);
  const prUrl = prValid ? `https://github.com/${repository}/pull/${number}` : null;
  const commentUrl =
    prValid && commentId !== null && Number.isSafeInteger(commentId) && commentId >= 1
      ? `https://github.com/${repository}/pull/${number}#issuecomment-${commentId}`
      : null;
  const issueUrls = createNullMap<string>();
  if (prValid) {
    for (const issueNumber of issueNumbers) {
      if (Number.isSafeInteger(issueNumber) && issueNumber >= 1) {
        issueUrls[String(issueNumber)] = `https://github.com/${repository}/issues/${issueNumber}`;
      }
    }
  }
  const safeProposalUrl =
    proposalUrl &&
    prValid &&
    proposalUrl.startsWith(`https://github.com/${repository}/tree/`)
      ? proposalUrl
      : null;
  return { prUrl, commentUrl, proposalUrl: safeProposalUrl, issueUrls };
}

function parseRemoteCheckEvaluation(value: unknown): RemoteCheckEvaluation | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.status !== "string" ||
    !REMOTE_CHECK_STATUSES.has(value.status as RemoteCheckStatus) ||
    typeof value.qualityGateStatus !== "string" ||
    !REMOTE_CHECK_STATUSES.has(value.qualityGateStatus as RemoteCheckStatus)
  ) {
    return null;
  }
  const toStrings = (field: unknown): string[] =>
    Array.isArray(field) ? field.filter((item): item is string => typeof item === "string") : [];
  const evaluation: RemoteCheckEvaluation = {
    status: value.status as RemoteCheckStatus,
    qualityGateStatus: value.qualityGateStatus as RemoteCheckStatus,
    missingChecks: toStrings(value.missingChecks),
    failedChecks: toStrings(value.failedChecks),
    pendingChecks: toStrings(value.pendingChecks),
    reasons: toStrings(value.reasons),
  };
  if (
    evaluation.status === "passed" &&
    (evaluation.qualityGateStatus !== "passed" ||
      evaluation.missingChecks.length > 0 ||
      evaluation.failedChecks.length > 0 ||
      evaluation.pendingChecks.length > 0)
  ) {
    return {
      ...evaluation,
      status: "unavailable",
      reasons: [...evaluation.reasons, "Remote check summary was inconsistent with passing status"],
    };
  }
  return evaluation;
}

function parseObservedChecks(collect: Record<string, unknown>): ShiftObservedRemoteCheck[] {
  const checks = isRecord(collect.checks) ? collect.checks : null;
  const rawItems = checks && Array.isArray(checks.check_runs)
    ? checks.check_runs
    : checks && Array.isArray(checks.items)
      ? checks.items
      : [];
  const observed: ShiftObservedRemoteCheck[] = [];
  for (const item of rawItems) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.status !== "string") continue;
    observed.push({
      name: item.name,
      status: item.status,
      conclusion: asString(item.conclusion),
    });
    if (observed.length >= MAX_OBSERVED_CHECKS) break;
  }
  return observed;
}

function parseSuiteSummary(value: unknown): { code: number | null; timedOut: boolean } | null {
  if (!isRecord(value)) return null;
  const code = value.code === null ? null : asSafeInteger(value.code);
  const timedOut = typeof value.timedOut === "boolean" ? value.timedOut : false;
  return { code, timedOut };
}

function toSuiteOutcome(suite: { code: number | null; timedOut: boolean } | null): ShiftSuiteOutcome {
  if (!suite) return "unavailable";
  if (suite.timedOut) return "timed_out";
  if (suite.code === 0) return "passed";
  if (suite.code !== null) return "failed";
  return "unavailable";
}

function parseJobAttempts(
  ctx: JobReadContext,
  entries: readonly string[],
): ShiftJobSummary["attempts"] {
  let count = 0;
  let resumedCount = 0;
  const omegaRunIds = new Set<string>();
  const attemptIds: string[] = [];
  for (const name of entries) {
    if (!name.startsWith("attempt-") || !name.endsWith(".json")) continue;
    const path = join(ctx.jobDirectory, name);
    const record = readJsonRecord(path, ctx.warnings, `jobs/${ctx.jobKey}/${name}`);
    if (!record) continue;
    recordEvidence(ctx, null, path);
    count++;
    if (record.resumed === true) resumedCount++;
    if (typeof record.attemptId === "string" && record.attemptId.length > 0) {
      attemptIds.push(record.attemptId);
    }
    if (typeof record.omegaRunId === "string" && record.omegaRunId.length > 0) {
      omegaRunIds.add(record.omegaRunId);
    }
  }
  return {
    count,
    resumedCount,
    omegaRunIds: [...omegaRunIds].sort((a, b) => a.localeCompare(b, "en")),
    attemptIds: attemptIds.sort((a, b) => a.localeCompare(b, "en")),
  };
}

function parseJobStages(
  ctx: JobReadContext,
): { stages: Record<string, ShiftStageState>; unclosedStartedStages: string[] } {
  const stages = createNullMap<ShiftStageState>();
  const unclosedStartedStages: string[] = [];
  for (const stage of WORKFLOW_STAGES) {
    const startedPath = join(ctx.jobDirectory, `${stage}.started`);
    const artifactPath = join(ctx.jobDirectory, `${stage}.json`);
    const receiptPath = join(ctx.jobDirectory, `${stage}.receipt.json`);
    const hasStarted = isRegularFileNoFollow(startedPath);
    const hasArtifact = isRegularFileNoFollow(artifactPath);
    const hasReceipt = isRegularFileNoFollow(receiptPath);
    const started = hasStarted
      ? readJsonRecord(startedPath, ctx.warnings, `jobs/${ctx.jobKey}/${stage}.started`)
      : null;
    const receipt = hasReceipt
      ? readJsonRecord(receiptPath, ctx.warnings, `jobs/${ctx.jobKey}/${stage}.receipt.json`)
      : null;
    if (hasStarted) recordEvidence(ctx, null, startedPath);
    if (hasArtifact) recordEvidence(ctx, stage === "investigate" ? "investigation" : stage, artifactPath);
    if (hasReceipt) recordEvidence(ctx, null, receiptPath);

    let status: ShiftStageState["status"] = "pending";
    if (hasReceipt) status = "completed";
    else if (hasStarted) {
      status = "interrupted";
      unclosedStartedStages.push(stage);
    } else if (hasArtifact) {
      status = "artifact_without_receipt";
    }
    stages[stage] = {
      status,
      startedAt: asString(started?.startedAt),
      sha256: asString(receipt?.sha256),
    };
  }
  return { stages, unclosedStartedStages };
}

function formatErrorCause(err: Record<string, unknown> | null): string | null {
  if (!err || !isRecord(err.cause)) return null;
  const cause = err.cause;
  const name = asString(cause.name);
  const message = asString(cause.message);
  const code = asString(cause.code);
  const parts: string[] = [];
  if (name || message) parts.push(`${name ?? "Error"}: ${message ?? "unknown cause"}`);
  if (code && !(message && message.includes(code))) parts.push(`(${code})`);
  return parts.length > 0 ? parts.join(" ") : null;
}

function formatErrorEntry(parsed: Record<string, unknown>): string {
  const stagePrefix = typeof parsed.stage === "string" ? `[${parsed.stage}] ` : "";
  const err = isRecord(parsed.error) ? parsed.error : null;
  const msg = err
    ? `${asString(err.name) ?? "Error"}: ${asString(err.message) ?? "unknown error"}`
    : asString(parsed.message) ?? "error";
  return `${stagePrefix}${msg}`;
}

interface ParsedErrorsResult {
  errors: ShiftJobSummary["errors"];
  latestStage: string | null;
  latestSummary: string | null;
  latestCause: string | null;
}

function parseJobErrors(ctx: JobReadContext): ParsedErrorsResult {
  const path = join(ctx.jobDirectory, "errors.jsonl");
  let count = 0;
  let latestStage: string | null = null;
  let latestSummary: string | null = null;
  let latestCause: string | null = null;
  const summaries: string[] = [];
  const scan = readJsonlRecords(
    path,
    MAX_JSON_FILE_BYTES,
    ctx.warnings,
    `jobs/${ctx.jobKey}/errors.jsonl`,
    (record) => {
      count++;
      latestStage = asString(record.stage);
      const err = isRecord(record.error) ? record.error : null;
      latestSummary = err
        ? `${asString(err.name) ?? "Error"}: ${asString(err.message) ?? "unknown error"}`
        : asString(record.message) ?? "error";
      latestCause = formatErrorCause(err);
      if (summaries.length < MAX_ERRORS_PER_JOB) {
        summaries.push(formatErrorEntry(record));
      }
    },
  );
  if (scan.status === "ok") {
    recordEvidence(ctx, "errors", path);
  }
  return {
    errors: { count, skippedMalformedLines: scan.skippedMalformedLines, summaries },
    latestStage,
    latestSummary,
    latestCause,
  };
}

function buildBlockedNextStep(
  stage: string | null,
  errorSummary: string | null,
  causeSummary: string | null,
  reason: string | null,
  blockedReport: string | null,
): string {
  const combined = `${errorSummary ?? ""} ${causeSummary ?? ""} ${reason ?? ""} ${blockedReport ?? ""}`;
  if (/UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|ECONNRESET|fetch failed/i.test(combined)) {
    const target = /api\.github\.com/i.test(combined) ? "api.github.com" : "the remote endpoint";
    const stageHint = stage ? `reconcile ${stage}` : "reconcile the interrupted stage";
    return `Confirm network connectivity to ${target}, ${stageHint}, and retry this revision.`;
  }
  if (/missing_dependency|dependency/i.test(combined)) {
    return "Verify the offline Maven dependency seed and image cover this revision, then retry.";
  }
  if (/stage_timeout|investigation_timeout|timed out/i.test(combined)) {
    return "Inspect stage logs and confirm no orphaned containers remain, then retry with adjusted limits if needed.";
  }
  if (stage) {
    return `Inspect errors.jsonl, reconcile the ${stage} stage, and retry or escalate for manual review.`;
  }
  return "Inspect retained job logs and reconcile worker/container state before retrying.";
}

function buildBlockedDetail(
  status: ShiftJobStatus,
  unclosedStartedStages: readonly string[],
  parsedErrors: ParsedErrorsResult,
  reason: string | null,
  blockedReport: string | null,
): ShiftBlockedDetail | null {
  if (status !== "blocked") return null;
  const stage = parsedErrors.latestStage ?? unclosedStartedStages[0] ?? null;
  const errorSummary = parsedErrors.latestSummary ?? reason ?? blockedReport ?? null;
  const causeSummary = parsedErrors.latestCause;
  return {
    stage,
    errorSummary,
    causeSummary,
    nextStep: buildBlockedNextStep(stage, errorSummary, causeSummary, reason, blockedReport),
  };
}

function parseJobPublication(ctx: JobReadContext): ShiftJobSummary["publication"] {
  const pubDir = join(ctx.jobDirectory, "publication");
  if (!isDirectoryNoFollowSafe(pubDir, ctx.warnings, `jobs/${ctx.jobKey}/publication`)) {
    return { status: "none", id: null, action: null, digest: null, blockerReason: null, intentPhase: null };
  }
  const receiptPath = join(pubDir, "publication-receipt.json");
  const blockerPath = join(pubDir, "publication-blocker.json");
  const intentPath = join(pubDir, "publication-intent.json");
  const receipt = readJsonRecord(receiptPath, ctx.warnings, `jobs/${ctx.jobKey}/publication/publication-receipt.json`);
  const blocker = readJsonRecord(blockerPath, ctx.warnings, `jobs/${ctx.jobKey}/publication/publication-blocker.json`);
  const intent = readJsonRecord(intentPath, ctx.warnings, `jobs/${ctx.jobKey}/publication/publication-intent.json`);
  if (receipt) recordEvidence(ctx, "publicationReceipt", receiptPath);
  if (blocker) recordEvidence(ctx, "publicationBlocker", blockerPath);
  if (intent) recordEvidence(ctx, null, intentPath);

  const intentPhase = asString(intent?.phase);
  const blockerReason = asString(blocker?.reason);
  let status: ShiftJobSummary["publication"]["status"] = "none";
  if (blocker) status = "blocked";
  else if (receipt) status = "published";
  else if (intentPhase === "pending") status = "pending";

  return {
    status,
    id: asSafeInteger(receipt?.id),
    action: asString(receipt?.action),
    digest: asString(receipt?.digest),
    blockerReason,
    intentPhase,
  };
}

function parseWinningRepairAttempt(record: Record<string, unknown>): {
  changedFiles: string[];
  threeWayProof: ShiftRepairThreeWaySummary | null;
  existingSuite: ShiftRepairExistingSuite | null;
  reviewerRecommendation: ReviewerAssessment["recommendation"] | null;
  reviewerConfidence: number | null;
} {
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const winningNumber = asSafeInteger(record.winningAttempt);
  const match =
    winningNumber !== null
      ? attempts.find((item) => isRecord(item) && item.attempt === winningNumber)
      : undefined;
  if (!isRecord(match)) {
    return {
      changedFiles: [],
      threeWayProof: null,
      existingSuite: null,
      reviewerRecommendation: null,
      reviewerConfidence: null,
    };
  }
  const changedFiles = Array.isArray(match.changedFiles)
    ? match.changedFiles.filter((file): file is string => typeof file === "string")
    : [];
  const rawThreeWay = isRecord(match.threeWayProof) ? match.threeWayProof : null;
  const threeWayProof: ShiftRepairThreeWaySummary | null =
    rawThreeWay && typeof rawThreeWay.passed === "boolean"
      ? {
          passed: rawThreeWay.passed,
          base: asOptionalEnumValue(rawThreeWay.base, MAVEN_OUTCOMES),
          originalCandidate: asOptionalEnumValue(rawThreeWay.originalCandidate, MAVEN_OUTCOMES),
          repairedCandidate: asOptionalEnumValue(rawThreeWay.repairedCandidate, MAVEN_OUTCOMES),
          signatureMatched:
            typeof rawThreeWay.signatureMatched === "boolean"
              ? rawThreeWay.signatureMatched
              : null,
        }
      : null;
  const rawSuite = isRecord(match.existingSuite) ? match.existingSuite : null;
  const existingSuite: ShiftRepairExistingSuite | null =
    rawSuite && typeof rawSuite.passed === "boolean"
      ? {
          passed: rawSuite.passed,
          reportCount: asSafeInteger(rawSuite.reportCount),
          testCount: asSafeInteger(rawSuite.testCount),
          failureCount: asSafeInteger(rawSuite.failureCount),
          errorCount: asSafeInteger(rawSuite.errorCount),
          skippedCount: asSafeInteger(rawSuite.skippedCount),
        }
      : null;
  const rawReviewer = isRecord(match.reviewer) ? match.reviewer : null;
  const reviewerRecommendation = asOptionalEnumValue(
    rawReviewer?.recommendation,
    REVIEWER_RECOMMENDATIONS,
  );
  const reviewerConfidence = asFiniteNonNegative(rawReviewer?.confidence);
  return {
    changedFiles,
    threeWayProof,
    existingSuite,
    reviewerRecommendation,
    reviewerConfidence,
  };
}

function parseJobRepair(ctx: JobReadContext, repairDir: string | undefined): ShiftRepairSummary | null {
  if (!repairDir || !isDirectoryNoFollowSafe(repairDir, ctx.warnings, `jobs/${ctx.jobKey}/repair`)) {
    return null;
  }
  const summaryPath = join(repairDir, "repair-summary.json");
  const record = readJsonRecord(summaryPath, ctx.warnings, `jobs/${ctx.jobKey}/repair/repair-summary.json`);
  if (!record) return null;
  recordEvidence(ctx, "repairSummary", summaryPath);

  const rawRemote = isRecord(record.remoteChecks) ? record.remoteChecks : null;
  const remoteStatus = asOptionalEnumValue(rawRemote?.status, REMOTE_CHECK_STATUSES);
  const rawPatchPath = asString(record.patchPath);
  const verifiedPatchPath = rawPatchPath && isRegularFileNoFollow(rawPatchPath) ? rawPatchPath : null;
  if (verifiedPatchPath) recordEvidence(ctx, "patch", verifiedPatchPath);

  const details = parseWinningRepairAttempt(record);

  return {
    status: asEnumValue(record.status, REPAIR_STATUSES, "unknown"),
    reason: asString(record.reason),
    localVerification: asEnumValue(record.localVerification, LOCAL_VERIFICATION_STATUSES, "unavailable"),
    remoteChecks: remoteStatus ? { status: remoteStatus, reason: asString(rawRemote?.reason) } : null,
    winningAttempt: asSafeInteger(record.winningAttempt),
    attemptsCount: Array.isArray(record.attempts) ? record.attempts.length : 0,
    changedFiles: details.changedFiles,
    threeWayProof: details.threeWayProof,
    existingSuite: details.existingSuite,
    reviewerRecommendation: details.reviewerRecommendation,
    reviewerConfidence: details.reviewerConfidence,
    patchPath: verifiedPatchPath,
    patchSha256: asString(record.patchSha256),
    autoMerge: false,
    contributorBranchModified: false,
  };
}

function parseJobProposal(ctx: JobReadContext, proposalDir: string | undefined): ShiftProposalSummary | null {
  if (!proposalDir || !isDirectoryNoFollowSafe(proposalDir, ctx.warnings, `jobs/${ctx.jobKey}/proposal`)) {
    return null;
  }
  const receiptPath = join(proposalDir, "proposal-receipt.json");
  const blockerPath = join(proposalDir, "proposal-blocker.json");
  const receipt = readJsonRecord(receiptPath, ctx.warnings, `jobs/${ctx.jobKey}/proposal/proposal-receipt.json`);
  const blocker = readJsonRecord(blockerPath, ctx.warnings, `jobs/${ctx.jobKey}/proposal/proposal-blocker.json`);
  if (receipt) recordEvidence(ctx, "proposalReceipt", receiptPath);
  if (blocker) recordEvidence(ctx, "proposalBlocker", blockerPath);
  if (!receipt && !blocker) return null;

  const remoteChecks = parseRemoteCheckEvaluation(receipt?.remoteChecks);
  const rawReady = typeof receipt?.ready === "boolean" ? receipt.ready : null;
  let ready = rawReady === true && remoteChecks?.status !== "passed" ? false : rawReady;
  const blockerReason = blocker ? (asString(blocker.reason) ?? "proposal blocked") : null;
  if (blocker) {
    ready = false;
  }

  return {
    proposalBranch: asString(receipt?.proposalBranch) ?? asString(blocker?.proposalBranch),
    commitSha: asString(receipt?.commitSha),
    url: asString(receipt?.url),
    action: asString(receipt?.action),
    remoteChecks,
    ready,
    commentLinked: typeof receipt?.commentLinked === "boolean" ? receipt.commentLinked : null,
    commentId: asSafeInteger(receipt?.commentId),
    commentAction: asString(receipt?.commentAction),
    commentError: asString(receipt?.commentError),
    blockerReason,
    autoMerge: false,
    contributorBranchModified: false,
  };
}

function evaluateCollectRemoteChecks(
  collect: Record<string, unknown>,
  requiredChecks: readonly string[],
  requiredQualityGate: string | undefined,
): RemoteCheckEvaluation {
  if (requiredChecks.length === 0 && !requiredQualityGate?.trim()) {
    return {
      status: "unavailable",
      qualityGateStatus: "unavailable",
      missingChecks: [],
      failedChecks: [],
      pendingChecks: [],
      reasons: ["No required remote checks or quality gate configured"],
    };
  }
  return evaluateRemoteChecks({
    checkRuns: collect.checks as CheckRunResult | null | undefined,
    commitStatus: collect.commitStatus as CommitStatusResult | null | undefined,
    requiredChecks,
    requiredQualityGate,
  });
}

function parseJobScenarios(record: Record<string, unknown> | null): ShiftJobSummary["scenarios"] {
  if (!record) return null;
  return {
    selectedCount: Array.isArray(record.selected) ? record.selected.length : 0,
    omittedCount: Array.isArray(record.omitted) ? record.omitted.length : 0,
    coverage: asString(record.coverage),
  };
}

function parseJobExistingSuites(record: Record<string, unknown> | null): ShiftJobSummary["existingSuites"] {
  if (!record) return null;
  const suites = isRecord(record.suites) ? record.suites : null;
  const generated = isRecord(record.generated) ? record.generated : null;
  return {
    base: parseSuiteSummary(suites?.base),
    candidate: parseSuiteSummary(suites?.candidate),
    generatedOutcomesCount: Array.isArray(generated?.outcomes) ? generated.outcomes.length : null,
  };
}

function parseFindingDifferential(outcome: unknown): ShiftFindingDifferential | null {
  if (!isRecord(outcome)) return null;
  const base = asOptionalEnumValue(outcome.base, MAVEN_OUTCOMES);
  const candidate = asOptionalEnumValue(outcome.candidate, MAVEN_OUTCOMES);
  if (!base || !candidate) return null;
  const failureSignature = asString(outcome.failureSignature);
  const rerun = isRecord(outcome.rerun) ? outcome.rerun : null;
  let rerunMatched: boolean | null = null;
  if (rerun) {
    const rerunBase = asOptionalEnumValue(rerun.base, MAVEN_OUTCOMES);
    const rerunCandidate = asOptionalEnumValue(rerun.candidate, MAVEN_OUTCOMES);
    const rerunSig = asString(rerun.failureSignature);
    if (rerunBase && rerunCandidate) {
      const outcomesMatch = rerunBase === base && rerunCandidate === candidate;
      const sigMatches =
        failureSignature !== null && rerunSig !== null
          ? failureSignature === rerunSig
          : failureSignature === null && rerunSig === null;
      rerunMatched = outcomesMatch && sigMatches;
    }
  }
  return { base, candidate, rerunMatched, failureSignature };
}

function parseIntentQuotes(raw: unknown): IntentQuote[] {
  if (!Array.isArray(raw)) return [];
  const quotes: IntentQuote[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const evidenceRef = asString(item.evidenceRef);
    const quote = asString(item.quote);
    const relevance = asString(item.relevance);
    if (!evidenceRef || !quote || !relevance) continue;
    quotes.push({ evidenceRef, quote, relevance });
    if (quotes.length >= MAX_QUOTES_PER_FINDING) break;
  }
  return quotes;
}

function parseJobFindings(record: Record<string, unknown> | null): {
  findings: ShiftJobSummary["findings"];
  findingDetails: ShiftFindingDetail[];
  citedIssueNumbers: number[];
} {
  if (!record || !Array.isArray(record.findings)) {
    return { findings: null, findingDetails: [], citedIssueNumbers: [] };
  }
  const byClassification = createNullMap<number>();
  const humanReviewItems: Array<{
    scenarioId: string;
    classification: ShiftFindingClassification;
    action: string;
  }> = [];
  const findingDetails: ShiftFindingDetail[] = [];
  const issueSet = new Set<number>();
  let total = 0;

  for (const item of record.findings) {
    if (!isRecord(item)) continue;
    total++;
    const classification = asClassification(item.classification);
    byClassification[classification] = (hasOwnValue(byClassification, classification) ?? 0) + 1;
    const scenarioId = asString(item.scenarioId) ?? "unknown";
    const action = asString(item.action);
    if (
      classification === "unknown" ||
      HUMAN_REVIEW_CLASSIFICATIONS.has(classification)
    ) {
      humanReviewItems.push({
        scenarioId,
        classification,
        action: action ?? "manual review required",
      });
    }
    const supportingEvidence = parseIntentQuotes(item.supportingEvidence);
    for (const quote of supportingEvidence) {
      const match = /^issue:(\d+)$/.exec(quote.evidenceRef);
      if (match?.[1]) issueSet.add(Number(match[1]));
    }
    const codeLocations = Array.isArray(item.codeLocations)
      ? item.codeLocations.filter((loc): loc is string => typeof loc === "string")
      : [];
    findingDetails.push({
      scenarioId,
      classification,
      recommendation:
        item.recommendation !== undefined ? asClassification(item.recommendation) : null,
      confidence: asFiniteNonNegative(item.confidence),
      rootCause: asString(item.rootCause),
      minimalInput: asString(item.minimalInput),
      testPath: asString(item.path),
      codeLocations,
      supportingEvidence,
      action,
      differential: parseFindingDifferential(item.outcome),
    });
  }

  return {
    findings: { total, byClassification, humanReviewItems },
    findingDetails,
    citedIssueNumbers: [...issueSet].sort((a, b) => a - b),
  };
}

function resolveJobGateStatuses(
  proposal: ShiftProposalSummary | null,
  repair: ShiftRepairSummary | null,
  collectRemoteChecks: RemoteCheckEvaluation | null,
): { ciOrGateState: RemoteCheckStatus; qualityGateStatus: RemoteCheckStatus } {
  const proposalBlocked = proposal !== null && proposal.blockerReason !== null;
  const rawCiOrGateState: RemoteCheckStatus =
    proposal?.remoteChecks?.status ??
    repair?.remoteChecks?.status ??
    collectRemoteChecks?.status ??
    "unavailable";
  const rawQualityGateStatus: RemoteCheckStatus =
    proposal?.remoteChecks?.qualityGateStatus ??
    collectRemoteChecks?.qualityGateStatus ??
    "unavailable";
  return {
    ciOrGateState: proposalBlocked && rawCiOrGateState === "passed" ? "unavailable" : rawCiOrGateState,
    qualityGateStatus:
      proposalBlocked && rawQualityGateStatus === "passed" ? "unavailable" : rawQualityGateStatus,
  };
}

function buildVerificationBreakdown(
  existingSuites: ShiftJobSummary["existingSuites"],
  repair: ShiftRepairSummary | null,
  proposal: ShiftProposalSummary | null,
  collect: Record<string, unknown> | null,
  collectRemoteChecks: RemoteCheckEvaluation | null,
  baseSha: string | null,
  headSha: string | null,
  qualityGateStatus: RemoteCheckStatus,
  requiredQualityGate: string | undefined,
): ShiftVerificationBreakdown {
  const proposalBlocked = proposal !== null && proposal.blockerReason !== null;
  const prHeadAtCollect = collect && collectRemoteChecks
    ? {
        baseSha,
        headSha,
        status: collectRemoteChecks.status,
        observedChecks: parseObservedChecks(collect),
        reasons: collectRemoteChecks.reasons,
      }
    : null;
  const proposalBranch = proposal?.remoteChecks
    ? {
        branch: proposal.proposalBranch,
        commitSha: proposal.commitSha,
        evaluation: proposalBlocked && proposal.remoteChecks.status === "passed"
          ? {
              ...proposal.remoteChecks,
              status: "unavailable" as const,
              reasons: [...proposal.remoteChecks.reasons, "Proposal is blocked"],
            }
          : proposal.remoteChecks,
      }
    : null;

  let sonarScope: ShiftVerificationBreakdown["sonarQube"]["scope"] = "unconfigured";
  let sonarCommitSha: string | null = null;
  let sonarReason: string | null = null;
  if (proposal?.remoteChecks && proposal.remoteChecks.qualityGateStatus !== "unavailable") {
    sonarScope = "proposal_branch";
    sonarCommitSha = proposal.commitSha;
    sonarReason = proposal.remoteChecks.reasons.join("; ") || null;
  } else if (collectRemoteChecks && collectRemoteChecks.qualityGateStatus !== "unavailable") {
    sonarScope = "pr_head";
    sonarCommitSha = headSha;
    sonarReason = collectRemoteChecks.reasons.join("; ") || null;
  } else if (requiredQualityGate?.trim()) {
    sonarScope = proposal ? "proposal_branch" : "pr_head";
    sonarCommitSha = proposal?.commitSha ?? headSha;
    sonarReason = `Required quality gate "${requiredQualityGate.trim()}" has not reported`;
  } else {
    sonarReason = "No SonarQube quality gate configured or reported for this revision";
  }

  return {
    local: {
      existingSuitesBase: toSuiteOutcome(existingSuites?.base ?? null),
      existingSuitesCandidate: toSuiteOutcome(existingSuites?.candidate ?? null),
      repairThreeWayProof: repair?.threeWayProof
        ? repair.threeWayProof.passed
          ? "passed"
          : "failed"
        : "not_run",
      repairExistingSuite: repair?.existingSuite ?? null,
      reviewerRecommendation: repair?.reviewerRecommendation ?? null,
      reviewerConfidence: repair?.reviewerConfidence ?? null,
    },
    remoteCi: { prHeadAtCollect, proposalBranch },
    sonarQube: {
      scope: sonarScope,
      commitSha: sonarCommitSha,
      status: qualityGateStatus,
      reason: sonarReason,
    },
  };
}

export function parseJob(
  key: string,
  monitorJob: RawMonitorJob | undefined,
  jobsDirectory: string,
  options: ParseJobOptions,
  warnings: string[],
): { job: ShiftJobSummary; cost: CostAccumulator } | null {
  if (!isSafeJobKey(key)) {
    warnings.push(`Skipped unsafe job key "${key.slice(0, 80)}"`);
    return null;
  }
  const ctx: JobReadContext = {
    jobDirectory: join(jobsDirectory, key),
    jobKey: key,
    reportDirectory: options.reportDirectory,
    warnings,
    evidencePaths: [],
    relativeEvidencePaths: createNullMap<string>(),
  };
  const hasJobDir = isDirectoryNoFollowSafe(ctx.jobDirectory, ctx.warnings, `jobs/${key}`);
  const entries = hasJobDir ? listDirectoryEntries(ctx.jobDirectory, ctx.warnings, `jobs/${key}`) : [];

  const identityPath = join(ctx.jobDirectory, "identity.json");
  const identity = hasJobDir ? readJsonRecord(identityPath, ctx.warnings, `jobs/${key}/identity.json`) : null;
  if (identity) recordEvidence(ctx, "identity", identityPath);

  const attempts = hasJobDir
    ? parseJobAttempts(ctx, entries)
    : { count: 0, resumedCount: 0, omegaRunIds: [], attemptIds: [] };
  const { stages, unclosedStartedStages } = hasJobDir
    ? parseJobStages(ctx)
    : { stages: createNullMap<ShiftStageState>(), unclosedStartedStages: [] };

  const collect = hasJobDir
    ? readJsonRecord(join(ctx.jobDirectory, "collect.json"), ctx.warnings, `jobs/${key}/collect.json`)
    : null;
  const collectRemoteChecks = collect
    ? evaluateCollectRemoteChecks(collect, options.requiredChecks ?? [], options.requiredQualityGate)
    : null;

  const prepareRecord = hasJobDir
    ? readJsonRecord(join(ctx.jobDirectory, "prepare.json"), ctx.warnings, `jobs/${key}/prepare.json`)
    : null;
  const prepare = prepareRecord
    ? { status: asString(prepareRecord.status) ?? "unknown", reason: asString(prepareRecord.reason) }
    : null;

  const scenarios = parseJobScenarios(
    hasJobDir ? readJsonRecord(join(ctx.jobDirectory, "analyze.json"), ctx.warnings, `jobs/${key}/analyze.json`) : null,
  );
  const existingSuites = parseJobExistingSuites(
    hasJobDir ? readJsonRecord(join(ctx.jobDirectory, "execute.json"), ctx.warnings, `jobs/${key}/execute.json`) : null,
  );
  const { findings, findingDetails, citedIssueNumbers } = parseJobFindings(
    hasJobDir ? readJsonRecord(join(ctx.jobDirectory, "investigate.json"), ctx.warnings, `jobs/${key}/investigate.json`) : null,
  );

  const publication = hasJobDir
    ? parseJobPublication(ctx)
    : { status: "none" as const, id: null, action: null, digest: null, blockerReason: null, intentPhase: null };

  const repairDir = hasOwnValue(options.repairDirectories, key) ?? (hasJobDir ? join(ctx.jobDirectory, "repair") : undefined);
  const repair = parseJobRepair(ctx, repairDir);

  const proposalDir = hasOwnValue(options.proposalDirectories, key) ?? (hasJobDir ? join(ctx.jobDirectory, "proposal") : undefined);
  const proposal = parseJobProposal(ctx, proposalDir);

  const parsedErrors = hasJobDir
    ? parseJobErrors(ctx)
    : {
        errors: { count: 0, skippedMalformedLines: 0, summaries: [] },
        latestStage: null,
        latestSummary: null,
        latestCause: null,
      };
  const { usage, cost } = hasJobDir
    ? parseJobUsage(ctx)
    : { usage: createEmptyUsageSummary(), cost: createEmptyCostAccumulator() };
  if (ctx.evidencePaths.some((p) => p.endsWith("/model-usage.jsonl") || p.endsWith("\\model-usage.jsonl"))) {
    recordEvidence(ctx, "modelUsage", join(ctx.jobDirectory, "model-usage.jsonl"));
  }

  const repository = asString(monitorJob?.repository) ?? asString(collect?.repository);
  const number = asSafeInteger(monitorJob?.number) ?? asSafeInteger(collect?.number);
  const baseSha = asString(monitorJob?.baseSha) ?? asString(collect?.baseSha);
  const headSha = asString(monitorJob?.headSha) ?? asString(collect?.headSha);
  const prTitle = asString(collect?.title);
  const status = asEnumValue(monitorJob?.status, JOB_STATUSES, "unknown");
  const reason = asString(monitorJob?.reason);
  const blockedReport = asString(monitorJob?.blockedReport);
  const publicationReconciliation = monitorJob?.publicationReconciliation === true;
  const { ciOrGateState, qualityGateStatus } = resolveJobGateStatuses(proposal, repair, collectRemoteChecks);
  const verification = buildVerificationBreakdown(
    existingSuites,
    repair,
    proposal,
    collect,
    collectRemoteChecks,
    baseSha,
    headSha,
    qualityGateStatus,
    options.requiredQualityGate,
  );
  const blockedDetail = buildBlockedDetail(
    status,
    unclosedStartedStages,
    parsedErrors,
    reason,
    blockedReport,
  );
  const commentId = proposal?.commentId ?? publication.id;
  const collectIssueNumbers = collect && Array.isArray(collect.issues)
    ? collect.issues
        .map((issue) => (isRecord(issue) ? asSafeInteger(issue.number) : null))
        .filter((num): num is number => num !== null)
    : [];
  const allIssueNumbers = [...new Set([...citedIssueNumbers, ...collectIssueNumbers])].sort((a, b) => a - b);
  const links = buildJobLinks(repository, number, commentId, proposal?.url ?? null, allIssueNumbers);
  const interrupted =
    ACTIVE_JOB_STATUSES.has(status) ||
    publicationReconciliation ||
    unclosedStartedStages.length > 0;

  return {
    job: {
      key,
      repository,
      number,
      prTitle,
      baseSha,
      headSha,
      investigationId: asString(identity?.investigationId),
      status,
      reason,
      publicationReason: asString(monitorJob?.publicationReason),
      publicationOutcome: asString(monitorJob?.publicationOutcome),
      blockedReport,
      publicationReconciliation,
      supersededFrom: asString(monitorJob?.supersededFrom),
      attempts,
      stages,
      unclosedStartedStages,
      prepare,
      scenarios,
      existingSuites,
      findings,
      findingDetails,
      collectRemoteChecks,
      verification,
      blockedDetail,
      links,
      publication,
      repair,
      proposal,
      usage,
      errors: parsedErrors.errors,
      ciOrGateState,
      qualityGateStatus,
      evidencePaths: [...new Set(ctx.evidencePaths)],
      relativeEvidencePaths: ctx.relativeEvidencePaths,
      interrupted,
    },
    cost,
  };
}
