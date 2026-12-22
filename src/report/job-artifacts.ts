import { join } from "node:path";
import {
  evaluateRemoteChecks,
  type CheckRunResult,
  type CommitStatusResult,
  type RemoteCheckEvaluation,
  type RemoteCheckStatus,
} from "../github/remote-checks.js";
import {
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
const WORKFLOW_STAGES = ["collect", "prepare", "analyze", "generate", "execute", "investigate"] as const;
const ACTIVE_JOB_STATUSES = new Set<ShiftJobStatus>(["running", "ready_to_publish", "publishing"]);
const HUMAN_REVIEW_CLASSIFICATIONS = new Set(["ambiguous", "confirmed_regression", "blocked"]);
const REMOTE_CHECK_STATUSES = new Set<RemoteCheckStatus>(["passed", "pending", "unavailable", "failed"]);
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

export interface ShiftStageState {
  status: "completed" | "interrupted" | "artifact_without_receipt" | "pending";
  startedAt: string | null;
  sha256: string | null;
}

export interface ShiftRepairSummary {
  status: ShiftRepairStatus;
  reason: string | null;
  localVerification: ShiftLocalVerificationStatus;
  remoteChecks: { status: RemoteCheckStatus; reason: string | null } | null;
  winningAttempt: number | null;
  attemptsCount: number;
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

export interface ShiftJobSummary {
  key: string;
  repository: string | null;
  number: number | null;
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
      classification: string;
      action: string;
    }>;
  } | null;
  collectRemoteChecks: RemoteCheckEvaluation | null;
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
  warnings: string[];
  evidencePaths: string[];
}

export interface ParseJobOptions {
  repairDirectories?: Record<string, string>;
  proposalDirectories?: Record<string, string>;
  requiredChecks?: readonly string[];
  requiredQualityGate?: string;
}

function asEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : fallback;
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

function parseSuiteSummary(value: unknown): { code: number | null; timedOut: boolean } | null {
  if (!isRecord(value)) return null;
  const code = value.code === null ? null : asSafeInteger(value.code);
  const timedOut = typeof value.timedOut === "boolean" ? value.timedOut : false;
  return { code, timedOut };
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
    ctx.evidencePaths.push(path);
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
    if (hasStarted) ctx.evidencePaths.push(startedPath);
    if (hasArtifact) ctx.evidencePaths.push(artifactPath);
    if (hasReceipt) ctx.evidencePaths.push(receiptPath);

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

function formatErrorEntry(parsed: Record<string, unknown>): string {
  const stagePrefix = typeof parsed.stage === "string" ? `[${parsed.stage}] ` : "";
  const err = isRecord(parsed.error) ? parsed.error : null;
  const msg = err
    ? `${asString(err.name) ?? "Error"}: ${asString(err.message) ?? "unknown error"}`
    : asString(parsed.message) ?? "error";
  return `${stagePrefix}${msg}`;
}

function parseJobErrors(ctx: JobReadContext): ShiftJobSummary["errors"] {
  const path = join(ctx.jobDirectory, "errors.jsonl");
  let count = 0;
  const summaries: string[] = [];
  const scan = readJsonlRecords(
    path,
    MAX_JSON_FILE_BYTES,
    ctx.warnings,
    `jobs/${ctx.jobKey}/errors.jsonl`,
    (record) => {
      count++;
      if (summaries.length < MAX_ERRORS_PER_JOB) {
        summaries.push(formatErrorEntry(record));
      }
    },
  );
  if (scan.status === "ok") {
    ctx.evidencePaths.push(path);
  }
  return { count, skippedMalformedLines: scan.skippedMalformedLines, summaries };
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
  if (receipt) ctx.evidencePaths.push(receiptPath);
  if (blocker) ctx.evidencePaths.push(blockerPath);
  if (intent) ctx.evidencePaths.push(intentPath);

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

function parseJobRepair(ctx: JobReadContext, repairDir: string | undefined): ShiftRepairSummary | null {
  if (!repairDir || !isDirectoryNoFollowSafe(repairDir, ctx.warnings, `jobs/${ctx.jobKey}/repair`)) {
    return null;
  }
  const summaryPath = join(repairDir, "repair-summary.json");
  const record = readJsonRecord(summaryPath, ctx.warnings, `jobs/${ctx.jobKey}/repair/repair-summary.json`);
  if (!record) return null;
  ctx.evidencePaths.push(summaryPath);

  const rawRemote = isRecord(record.remoteChecks) ? record.remoteChecks : null;
  const remoteStatus =
    rawRemote && typeof rawRemote.status === "string" && REMOTE_CHECK_STATUSES.has(rawRemote.status as RemoteCheckStatus)
      ? (rawRemote.status as RemoteCheckStatus)
      : null;
  const rawPatchPath = asString(record.patchPath);
  const verifiedPatchPath = rawPatchPath && isRegularFileNoFollow(rawPatchPath) ? rawPatchPath : null;
  if (verifiedPatchPath) ctx.evidencePaths.push(verifiedPatchPath);

  return {
    status: asEnumValue(record.status, REPAIR_STATUSES, "unknown"),
    reason: asString(record.reason),
    localVerification: asEnumValue(record.localVerification, LOCAL_VERIFICATION_STATUSES, "unavailable"),
    remoteChecks: remoteStatus ? { status: remoteStatus, reason: asString(rawRemote?.reason) } : null,
    winningAttempt: asSafeInteger(record.winningAttempt),
    attemptsCount: Array.isArray(record.attempts) ? record.attempts.length : 0,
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
  if (receipt) ctx.evidencePaths.push(receiptPath);
  if (blocker) ctx.evidencePaths.push(blockerPath);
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

function parseJobFindings(record: Record<string, unknown> | null): ShiftJobSummary["findings"] {
  if (!record || !Array.isArray(record.findings)) return null;
  const byClassification = createNullMap<number>();
  const humanReviewItems: Array<{ scenarioId: string; classification: string; action: string }> = [];
  let total = 0;
  for (const item of record.findings) {
    if (!isRecord(item)) continue;
    total++;
    const rawClassification = asString(item.classification) ?? "unknown";
    const classification = isForbiddenKey(rawClassification) ? "unknown" : rawClassification;
    byClassification[classification] = (hasOwnValue(byClassification, classification) ?? 0) + 1;
    if (HUMAN_REVIEW_CLASSIFICATIONS.has(classification)) {
      humanReviewItems.push({
        scenarioId: asString(item.scenarioId) ?? "unknown",
        classification,
        action: asString(item.action) ?? "manual review required",
      });
    }
  }
  return { total, byClassification, humanReviewItems };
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
    warnings,
    evidencePaths: [],
  };
  const hasJobDir = isDirectoryNoFollowSafe(ctx.jobDirectory, ctx.warnings, `jobs/${key}`);
  const entries = hasJobDir ? listDirectoryEntries(ctx.jobDirectory, ctx.warnings, `jobs/${key}`) : [];

  const identityPath = join(ctx.jobDirectory, "identity.json");
  const identity = hasJobDir ? readJsonRecord(identityPath, ctx.warnings, `jobs/${key}/identity.json`) : null;
  if (identity) ctx.evidencePaths.push(identityPath);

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
  const findings = parseJobFindings(
    hasJobDir ? readJsonRecord(join(ctx.jobDirectory, "investigate.json"), ctx.warnings, `jobs/${key}/investigate.json`) : null,
  );

  const publication = hasJobDir
    ? parseJobPublication(ctx)
    : { status: "none" as const, id: null, action: null, digest: null, blockerReason: null, intentPhase: null };

  const repairDir = hasOwnValue(options.repairDirectories, key) ?? (hasJobDir ? join(ctx.jobDirectory, "repair") : undefined);
  const repair = parseJobRepair(ctx, repairDir);

  const proposalDir = hasOwnValue(options.proposalDirectories, key) ?? (hasJobDir ? join(ctx.jobDirectory, "proposal") : undefined);
  const proposal = parseJobProposal(ctx, proposalDir);

  const errors = hasJobDir
    ? parseJobErrors(ctx)
    : { count: 0, skippedMalformedLines: 0, summaries: [] };
  const { usage, cost } = hasJobDir
    ? parseJobUsage(ctx)
    : { usage: createEmptyUsageSummary(), cost: createEmptyCostAccumulator() };

  const status = asEnumValue(monitorJob?.status, JOB_STATUSES, "unknown");
  const publicationReconciliation = monitorJob?.publicationReconciliation === true;
  const { ciOrGateState, qualityGateStatus } = resolveJobGateStatuses(proposal, repair, collectRemoteChecks);
  const interrupted =
    ACTIVE_JOB_STATUSES.has(status) ||
    publicationReconciliation ||
    unclosedStartedStages.length > 0;

  return {
    job: {
      key,
      repository: asString(monitorJob?.repository) ?? asString(collect?.repository),
      number: asSafeInteger(monitorJob?.number) ?? asSafeInteger(collect?.number),
      baseSha: asString(monitorJob?.baseSha) ?? asString(collect?.baseSha),
      headSha: asString(monitorJob?.headSha) ?? asString(collect?.headSha),
      investigationId: asString(identity?.investigationId),
      status,
      reason: asString(monitorJob?.reason),
      publicationReason: asString(monitorJob?.publicationReason),
      publicationOutcome: asString(monitorJob?.publicationOutcome),
      blockedReport: asString(monitorJob?.blockedReport),
      publicationReconciliation,
      supersededFrom: asString(monitorJob?.supersededFrom),
      attempts,
      stages,
      unclosedStartedStages,
      prepare,
      scenarios,
      existingSuites,
      findings,
      collectRemoteChecks,
      publication,
      repair,
      proposal,
      usage,
      errors,
      ciOrGateState,
      qualityGateStatus,
      evidencePaths: [...new Set(ctx.evidencePaths)],
      interrupted,
    },
    cost,
  };
}
