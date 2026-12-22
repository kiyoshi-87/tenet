import { closeSync, fstatSync, lstatSync, mkdirSync, readdirSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { collectEnvSecrets, redactSecrets } from "../diagnostics/failure.js";
import {
  evaluateRemoteChecks,
  type CheckRunResult,
  type CommitStatusResult,
  type RemoteCheckEvaluation,
  type RemoteCheckStatus,
} from "../github/remote-checks.js";
import { durableWrite, openReadNoFollow } from "../storage/fs.js";

const MAX_EVENT_LOG_BYTES = 64 * 1024 * 1024;
const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;
const MAX_ERRORS_PER_JOB = 20;
const WORKFLOW_STAGES = ["collect", "prepare", "analyze", "generate", "execute", "investigate"] as const;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const ACTIVE_JOB_STATUSES = new Set(["running", "ready_to_publish", "publishing"]);
const HUMAN_REVIEW_CLASSIFICATIONS = new Set(["ambiguous", "confirmed_regression", "blocked"]);
const REMOTE_CHECK_STATUSES = new Set<RemoteCheckStatus>(["passed", "pending", "unavailable", "failed"]);

export interface ShiftReportOptions {
  dataDirectory: string;
  reportDirectory?: string;
  repairDirectories?: Record<string, string>;
  proposalDirectories?: Record<string, string>;
  requiredChecks?: readonly string[];
  requiredQualityGate?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ShiftEventSummary {
  source: "monitor-events.jsonl";
  total: number;
  polling: number;
  activeWork: number;
  polls: number;
  pollFailures: number;
  investigationsStarted: number;
  investigationPublicationsStarted: number;
  publicationStarted: number;
  publicationReady: number;
  publicationReconciled: number;
  investigationsFinished: number;
  reconciliationFailures: number;
  skippedMalformedLines: number;
  invalidTimestamps: number;
  byType: Record<string, number>;
  monitorStateEventCount: number | null;
}

export interface ShiftUsageSummary {
  calls: number;
  failedCalls: number;
  callsWithoutUsage: number;
  skippedMalformedLines: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  byStage: Record<string, { calls: number; failedCalls: number; totalTokens: number }>;
  costStatus: "unknown" | "actual" | "estimated" | "partial";
  knownCostUsd: number | null;
  estimatedCostUsd: number | null;
  hasPartialByokCost: boolean;
  dollarCapEnforced: false;
  costNote: string;
}

export interface ShiftStageState {
  status: "completed" | "interrupted" | "artifact_without_receipt" | "pending";
  startedAt: string | null;
  sha256: string | null;
}

export interface ShiftRepairSummary {
  status: string;
  reason: string | null;
  localVerification: string;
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
  status: string;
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
  evidencePaths: string[];
  interrupted: boolean;
}

export interface ShiftWorkerMarker {
  key: string;
  version: number | null;
  phase: string | null;
  pid: number | null;
}

export interface ShiftSummary {
  version: 1;
  repository: string | null;
  dataDirectory: string;
  shiftStartUtc: string | null;
  shiftEndUtc: string | null;
  elapsedMs: number;
  idleOnly: boolean;
  interrupted: boolean;
  activeKey: string | null;
  reconciliationError: string | null;
  events: ShiftEventSummary;
  workers: ShiftWorkerMarker[];
  jobs: ShiftJobSummary[];
  usage: ShiftUsageSummary;
  warnings: string[];
}

export interface ShiftReportResult {
  summary: ShiftSummary;
  markdown: string;
}

export interface WrittenShiftReportResult extends ShiftReportResult {
  summaryPath: string;
  markdownPath: string;
}

interface RawMonitorJob {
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

interface CostAccumulator {
  actualCostTotal: number;
  actualCostCount: number;
  estimatedCostTotal: number;
  estimatedCostCount: number;
  partialByokFeeTotal: number;
  partialByokCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asFiniteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function asSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function parseIsoUtcMs(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  if (!iso.startsWith(value.slice(0, 19))) return null;
  return ms;
}

function readBoundedFileText(
  path: string,
  maxBytes: number,
  warnings: string[],
  label: string,
): string | null {
  let fd: number;
  try {
    fd = openReadNoFollow(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      warnings.push(`Skipped symlink ${label}`);
      return null;
    }
    warnings.push(`Failed to open ${label}: ${code ?? "error"}`);
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      warnings.push(`Skipped non-regular file ${label}`);
      return null;
    }
    if (stat.size > maxBytes) {
      warnings.push(`Skipped oversized file ${label} (> ${maxBytes} bytes)`);
      return null;
    }
    const buffer = Buffer.allocUnsafe(Math.min(stat.size + 1, maxBytes + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const chunk = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (chunk === 0) break;
      offset += chunk;
    }
    if (offset > maxBytes) {
      warnings.push(`Skipped oversized file ${label} (> ${maxBytes} bytes)`);
      return null;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    warnings.push(`Failed to read ${label}: ${code ?? "error"}`);
    return null;
  } finally {
    closeSync(fd);
  }
}

function readJsonRecord(
  path: string,
  warnings: string[],
  label: string,
): Record<string, unknown> | null {
  const text = readBoundedFileText(path, MAX_JSON_FILE_BYTES, warnings, label);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
      warnings.push(`Ignored non-object JSON in ${label}`);
      return null;
    }
    return parsed;
  } catch {
    warnings.push(`Ignored malformed JSON in ${label}`);
    return null;
  }
}

function isRegularFileNoFollow(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectoryNoFollowSafe(path: string, warnings: string[], label: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      warnings.push(`Skipped symlink directory ${label}`);
      return false;
    }
    if (!stat.isDirectory()) {
      warnings.push(`Skipped non-directory ${label}`);
      return false;
    }
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      warnings.push(`Failed to inspect directory ${label}: ${code ?? "error"}`);
    }
    return false;
  }
}

function listDirectoryEntries(path: string, warnings: string[], label: string): string[] {
  if (!isDirectoryNoFollowSafe(path, warnings, label)) return [];
  try {
    return readdirSync(path).sort((a, b) => a.localeCompare(b, "en"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    warnings.push(`Failed to list directory ${label}: ${code ?? "error"}`);
    return [];
  }
}

function createEmptyEvents(): ShiftEventSummary {
  return {
    source: "monitor-events.jsonl",
    total: 0,
    polling: 0,
    activeWork: 0,
    polls: 0,
    pollFailures: 0,
    investigationsStarted: 0,
    investigationPublicationsStarted: 0,
    publicationStarted: 0,
    publicationReady: 0,
    publicationReconciled: 0,
    investigationsFinished: 0,
    reconciliationFailures: 0,
    skippedMalformedLines: 0,
    invalidTimestamps: 0,
    byType: {},
    monitorStateEventCount: null,
  };
}

function classifyEventType(
  entry: Record<string, unknown>,
  events: ShiftEventSummary,
): void {
  const type = typeof entry.type === "string" && entry.type.length > 0 ? entry.type : "unknown";
  events.byType[type] = (events.byType[type] ?? 0) + 1;
  events.total++;
  if (type === "poll" || type === "poll_failed") {
    events.polling++;
    if (type === "poll") events.polls++;
    else events.pollFailures++;
    return;
  }
  events.activeWork++;
  if (type === "investigation_started") {
    const transitions = Array.isArray(entry.transitions) ? entry.transitions : undefined;
    const firstTo = transitions && isRecord(transitions[0]) ? transitions[0].to : undefined;
    if (firstTo === "ready_to_publish" || firstTo === "publishing") {
      events.investigationPublicationsStarted++;
    } else {
      events.investigationsStarted++;
    }
  } else if (type === "publication_started") {
    events.publicationStarted++;
  } else if (type === "publication_ready") {
    events.publicationReady++;
  } else if (type === "publication_reconciled") {
    events.publicationReconciled++;
  } else if (type === "investigation_finished") {
    events.investigationsFinished++;
  } else if (type === "reconciliation_failed") {
    events.reconciliationFailures++;
  }
}

function parseMonitorEvents(
  monitorDirectory: string,
  warnings: string[],
): { events: ShiftEventSummary; minMs: number | null; maxMs: number | null } {
  const events = createEmptyEvents();
  const text = readBoundedFileText(
    join(monitorDirectory, "monitor-events.jsonl"),
    MAX_EVENT_LOG_BYTES,
    warnings,
    "monitor/monitor-events.jsonl",
  );
  if (text === null) return { events, minMs: null, maxMs: null };
  let minMs: number | null = null;
  let maxMs: number | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      events.skippedMalformedLines++;
      continue;
    }
    if (!isRecord(parsed)) {
      events.skippedMalformedLines++;
      continue;
    }
    classifyEventType(parsed, events);
    const ms = parseIsoUtcMs(parsed.timestamp);
    if (ms === null) {
      events.invalidTimestamps++;
    } else {
      minMs = minMs === null ? ms : Math.min(minMs, ms);
      maxMs = maxMs === null ? ms : Math.max(maxMs, ms);
    }
  }
  if (events.skippedMalformedLines > 0) {
    warnings.push(
      `Skipped ${events.skippedMalformedLines} malformed line(s) in monitor/monitor-events.jsonl`,
    );
  }
  if (events.invalidTimestamps > 0) {
    warnings.push(
      `Ignored ${events.invalidTimestamps} invalid UTC timestamp(s) in monitor/monitor-events.jsonl`,
    );
  }
  return { events, minMs, maxMs };
}

function createEmptyCostAccumulator(): CostAccumulator {
  return {
    actualCostTotal: 0,
    actualCostCount: 0,
    estimatedCostTotal: 0,
    estimatedCostCount: 0,
    partialByokFeeTotal: 0,
    partialByokCount: 0,
  };
}

function createEmptyUsageSummary(): ShiftUsageSummary {
  return {
    calls: 0,
    failedCalls: 0,
    callsWithoutUsage: 0,
    skippedMalformedLines: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    byStage: {},
    costStatus: "unknown",
    knownCostUsd: null,
    estimatedCostUsd: null,
    hasPartialByokCost: false,
    dollarCapEnforced: false,
    costNote: "Exact provider cost data is unavailable; no hard dollar cap is enforced.",
  };
}

function finalizeCost(usage: ShiftUsageSummary, acc: CostAccumulator): void {
  const knownTotal = acc.actualCostTotal + acc.partialByokFeeTotal;
  const hasAnyActual = acc.actualCostCount > 0;
  const hasPartialByok = acc.partialByokCount > 0;
  const hasEstimated = acc.estimatedCostCount > 0;
  const totalKnownEntries = acc.actualCostCount + acc.partialByokCount;
  usage.hasPartialByokCost = hasPartialByok;
  usage.knownCostUsd = totalKnownEntries > 0 ? Number(knownTotal.toFixed(8)) : null;
  usage.estimatedCostUsd = hasEstimated ? Number(acc.estimatedCostTotal.toFixed(8)) : null;

  if (!hasAnyActual && !hasPartialByok && !hasEstimated) {
    usage.costStatus = "unknown";
    usage.costNote = "Exact provider cost data is unavailable; no hard dollar cap is enforced.";
  } else if (hasPartialByok) {
    usage.costStatus = "partial";
    usage.costNote =
      "Includes BYOK fee-only providerReportedCost entries (partial cost, not full token spend); no hard dollar cap is enforced.";
  } else if (usage.calls > 0 && acc.actualCostCount === usage.calls) {
    usage.costStatus = "actual";
    usage.costNote =
      "Provider-reported or priced cost was recorded for every model call; no hard dollar cap is enforced by shift reporting.";
  } else if (hasAnyActual) {
    usage.costStatus = "partial";
    usage.costNote =
      "Cost data was recorded for only a subset of model calls; no hard dollar cap is enforced.";
  } else {
    usage.costStatus = "estimated";
    usage.costNote =
      "Only estimated cost values are available; no hard dollar cap is enforced.";
  }
}

function parseUsageRecord(
  parsed: Record<string, unknown>,
  usage: ShiftUsageSummary,
  acc: CostAccumulator,
): void {
  usage.calls++;
  const stage =
    typeof parsed.stage === "string" && parsed.stage.length > 0 ? parsed.stage : "analyze";
  const stageBucket = usage.byStage[stage] ?? { calls: 0, failedCalls: 0, totalTokens: 0 };
  stageBucket.calls++;
  if (parsed.status === "failed") {
    usage.failedCalls++;
    stageBucket.failedCalls++;
  }

  const estimated = asFiniteNonNegative(parsed.estimatedCostUsd);
  if (estimated !== null) {
    acc.estimatedCostTotal += estimated;
    acc.estimatedCostCount++;
  }

  if (!isRecord(parsed.usage)) {
    usage.callsWithoutUsage++;
    usage.byStage[stage] = stageBucket;
    return;
  }
  const u = parsed.usage;
  usage.inputTokens += asFiniteNonNegative(u.inputTokens) ?? 0;
  usage.outputTokens += asFiniteNonNegative(u.outputTokens) ?? 0;
  usage.reasoningTokens += asFiniteNonNegative(u.reasoningTokens) ?? 0;
  const totalTokens = asFiniteNonNegative(u.totalTokens) ?? 0;
  usage.totalTokens += totalTokens;
  stageBucket.totalTokens += totalTokens;
  usage.cacheReadInputTokens += asFiniteNonNegative(u.cacheReadInputTokens) ?? 0;
  usage.cacheWriteInputTokens += asFiniteNonNegative(u.cacheWriteInputTokens) ?? 0;
  usage.byStage[stage] = stageBucket;

  const costUsd = asFiniteNonNegative(u.costUsd);
  const providerReportedCost = asFiniteNonNegative(u.providerReportedCost);
  if (costUsd !== null) {
    acc.actualCostTotal += costUsd;
    acc.actualCostCount++;
  } else if (providerReportedCost !== null) {
    if (u.providerReportedByok === true) {
      acc.partialByokFeeTotal += providerReportedCost;
      acc.partialByokCount++;
    } else {
      acc.actualCostTotal += providerReportedCost;
      acc.actualCostCount++;
    }
  }
}

function parseJobUsage(
  jobDirectory: string,
  jobKey: string,
  warnings: string[],
  evidencePaths: string[],
): { usage: ShiftUsageSummary; cost: CostAccumulator } {
  const usage = createEmptyUsageSummary();
  const cost = createEmptyCostAccumulator();
  const path = join(jobDirectory, "model-usage.jsonl");
  const text = readBoundedFileText(path, MAX_JSON_FILE_BYTES, warnings, `jobs/${jobKey}/model-usage.jsonl`);
  if (text === null) return { usage, cost };
  evidencePaths.push(path);
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      usage.skippedMalformedLines++;
      continue;
    }
    if (!isRecord(parsed)) {
      usage.skippedMalformedLines++;
      continue;
    }
    parseUsageRecord(parsed, usage, cost);
  }
  if (usage.skippedMalformedLines > 0) {
    warnings.push(
      `Skipped ${usage.skippedMalformedLines} malformed line(s) in jobs/${jobKey}/model-usage.jsonl`,
    );
  }
  finalizeCost(usage, cost);
  return { usage, cost };
}

function mergeUsageInto(
  target: ShiftUsageSummary,
  targetCost: CostAccumulator,
  source: ShiftUsageSummary,
  sourceCost: CostAccumulator,
): void {
  target.calls += source.calls;
  target.failedCalls += source.failedCalls;
  target.callsWithoutUsage += source.callsWithoutUsage;
  target.skippedMalformedLines += source.skippedMalformedLines;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.reasoningTokens += source.reasoningTokens;
  target.totalTokens += source.totalTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheWriteInputTokens += source.cacheWriteInputTokens;
  for (const [stage, bucket] of Object.entries(source.byStage)) {
    const existing = target.byStage[stage] ?? { calls: 0, failedCalls: 0, totalTokens: 0 };
    existing.calls += bucket.calls;
    existing.failedCalls += bucket.failedCalls;
    existing.totalTokens += bucket.totalTokens;
    target.byStage[stage] = existing;
  }
  targetCost.actualCostTotal += sourceCost.actualCostTotal;
  targetCost.actualCostCount += sourceCost.actualCostCount;
  targetCost.estimatedCostTotal += sourceCost.estimatedCostTotal;
  targetCost.estimatedCostCount += sourceCost.estimatedCostCount;
  targetCost.partialByokFeeTotal += sourceCost.partialByokFeeTotal;
  targetCost.partialByokCount += sourceCost.partialByokCount;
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
  jobDirectory: string,
  jobKey: string,
  entries: readonly string[],
  warnings: string[],
  evidencePaths: string[],
): ShiftJobSummary["attempts"] {
  let count = 0;
  let resumedCount = 0;
  const omegaRunIds = new Set<string>();
  const attemptIds: string[] = [];
  for (const name of entries) {
    if (!name.startsWith("attempt-") || !name.endsWith(".json")) continue;
    const path = join(jobDirectory, name);
    const record = readJsonRecord(path, warnings, `jobs/${jobKey}/${name}`);
    if (!record) continue;
    evidencePaths.push(path);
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
  jobDirectory: string,
  jobKey: string,
  warnings: string[],
  evidencePaths: string[],
): { stages: Record<string, ShiftStageState>; unclosedStartedStages: string[] } {
  const stages: Record<string, ShiftStageState> = {};
  const unclosedStartedStages: string[] = [];
  for (const stage of WORKFLOW_STAGES) {
    const startedPath = join(jobDirectory, `${stage}.started`);
    const artifactPath = join(jobDirectory, `${stage}.json`);
    const receiptPath = join(jobDirectory, `${stage}.receipt.json`);
    const hasStarted = isRegularFileNoFollow(startedPath);
    const hasArtifact = isRegularFileNoFollow(artifactPath);
    const hasReceipt = isRegularFileNoFollow(receiptPath);
    const started = hasStarted ? readJsonRecord(startedPath, warnings, `jobs/${jobKey}/${stage}.started`) : null;
    const receipt = hasReceipt ? readJsonRecord(receiptPath, warnings, `jobs/${jobKey}/${stage}.receipt.json`) : null;
    if (hasStarted) evidencePaths.push(startedPath);
    if (hasArtifact) evidencePaths.push(artifactPath);
    if (hasReceipt) evidencePaths.push(receiptPath);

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

function parseJobErrors(
  jobDirectory: string,
  jobKey: string,
  warnings: string[],
  evidencePaths: string[],
): ShiftJobSummary["errors"] {
  const path = join(jobDirectory, "errors.jsonl");
  const text = readBoundedFileText(path, MAX_JSON_FILE_BYTES, warnings, `jobs/${jobKey}/errors.jsonl`);
  if (text === null) return { count: 0, skippedMalformedLines: 0, summaries: [] };
  evidencePaths.push(path);
  let count = 0;
  let skippedMalformedLines = 0;
  const summaries: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skippedMalformedLines++;
      continue;
    }
    if (!isRecord(parsed)) {
      skippedMalformedLines++;
      continue;
    }
    count++;
    if (summaries.length < MAX_ERRORS_PER_JOB) {
      const stagePrefix = typeof parsed.stage === "string" ? `[${parsed.stage}] ` : "";
      const err = isRecord(parsed.error) ? parsed.error : null;
      const msg = err
        ? `${asString(err.name) ?? "Error"}: ${asString(err.message) ?? "unknown error"}`
        : asString(parsed.message) ?? "error";
      summaries.push(`${stagePrefix}${msg}`);
    }
  }
  if (skippedMalformedLines > 0) {
    warnings.push(`Skipped ${skippedMalformedLines} malformed line(s) in jobs/${jobKey}/errors.jsonl`);
  }
  return { count, skippedMalformedLines, summaries };
}

function parseJobPublication(
  jobDirectory: string,
  jobKey: string,
  warnings: string[],
  evidencePaths: string[],
): ShiftJobSummary["publication"] {
  const pubDir = join(jobDirectory, "publication");
  if (!isDirectoryNoFollowSafe(pubDir, warnings, `jobs/${jobKey}/publication`)) {
    return { status: "none", id: null, action: null, digest: null, blockerReason: null, intentPhase: null };
  }
  const receiptPath = join(pubDir, "publication-receipt.json");
  const blockerPath = join(pubDir, "publication-blocker.json");
  const intentPath = join(pubDir, "publication-intent.json");
  const receipt = readJsonRecord(receiptPath, warnings, `jobs/${jobKey}/publication/publication-receipt.json`);
  const blocker = readJsonRecord(blockerPath, warnings, `jobs/${jobKey}/publication/publication-blocker.json`);
  const intent = readJsonRecord(intentPath, warnings, `jobs/${jobKey}/publication/publication-intent.json`);
  if (receipt) evidencePaths.push(receiptPath);
  if (blocker) evidencePaths.push(blockerPath);
  if (intent) evidencePaths.push(intentPath);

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

function parseJobRepair(
  repairDir: string | undefined,
  jobKey: string,
  warnings: string[],
  evidencePaths: string[],
): ShiftRepairSummary | null {
  if (!repairDir || !isDirectoryNoFollowSafe(repairDir, warnings, `jobs/${jobKey}/repair`)) {
    return null;
  }
  const summaryPath = join(repairDir, "repair-summary.json");
  const record = readJsonRecord(summaryPath, warnings, `jobs/${jobKey}/repair/repair-summary.json`);
  if (!record) return null;
  evidencePaths.push(summaryPath);

  const rawRemote = isRecord(record.remoteChecks) ? record.remoteChecks : null;
  const remoteStatus =
    rawRemote && typeof rawRemote.status === "string" && REMOTE_CHECK_STATUSES.has(rawRemote.status as RemoteCheckStatus)
      ? (rawRemote.status as RemoteCheckStatus)
      : null;
  const rawPatchPath = asString(record.patchPath);
  const verifiedPatchPath = rawPatchPath && isRegularFileNoFollow(rawPatchPath) ? rawPatchPath : null;
  if (verifiedPatchPath) evidencePaths.push(verifiedPatchPath);

  return {
    status: asString(record.status) ?? "unknown",
    reason: asString(record.reason),
    localVerification: asString(record.localVerification) ?? "unavailable",
    remoteChecks: remoteStatus ? { status: remoteStatus, reason: asString(rawRemote?.reason) } : null,
    winningAttempt: asSafeInteger(record.winningAttempt),
    attemptsCount: Array.isArray(record.attempts) ? record.attempts.length : 0,
    patchPath: verifiedPatchPath,
    patchSha256: asString(record.patchSha256),
    autoMerge: false,
    contributorBranchModified: false,
  };
}

function parseJobProposal(
  proposalDir: string | undefined,
  jobKey: string,
  warnings: string[],
  evidencePaths: string[],
): ShiftProposalSummary | null {
  if (!proposalDir || !isDirectoryNoFollowSafe(proposalDir, warnings, `jobs/${jobKey}/proposal`)) {
    return null;
  }
  const receiptPath = join(proposalDir, "proposal-receipt.json");
  const blockerPath = join(proposalDir, "proposal-blocker.json");
  const receipt = readJsonRecord(receiptPath, warnings, `jobs/${jobKey}/proposal/proposal-receipt.json`);
  const blocker = readJsonRecord(blockerPath, warnings, `jobs/${jobKey}/proposal/proposal-blocker.json`);
  if (receipt) evidencePaths.push(receiptPath);
  if (blocker) evidencePaths.push(blockerPath);
  if (!receipt && !blocker) return null;

  const remoteChecks = parseRemoteCheckEvaluation(receipt?.remoteChecks);
  const rawReady = typeof receipt?.ready === "boolean" ? receipt.ready : null;
  const ready = rawReady === true && remoteChecks?.status !== "passed" ? false : rawReady;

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
    blockerReason: asString(blocker?.reason),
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
  const byClassification: Record<string, number> = {};
  const humanReviewItems: Array<{ scenarioId: string; classification: string; action: string }> = [];
  let total = 0;
  for (const item of record.findings) {
    if (!isRecord(item)) continue;
    total++;
    const classification = asString(item.classification) ?? "unknown";
    byClassification[classification] = (byClassification[classification] ?? 0) + 1;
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

function parseJob(
  key: string,
  monitorJob: RawMonitorJob | undefined,
  jobsDirectory: string,
  options: ShiftReportOptions,
  warnings: string[],
): { job: ShiftJobSummary; cost: CostAccumulator } {
  const jobDirectory = join(jobsDirectory, key);
  const evidencePaths: string[] = [];
  const hasJobDir = isDirectoryNoFollowSafe(jobDirectory, warnings, `jobs/${key}`);
  const entries = hasJobDir ? listDirectoryEntries(jobDirectory, warnings, `jobs/${key}`) : [];

  const identityPath = join(jobDirectory, "identity.json");
  const identity = hasJobDir ? readJsonRecord(identityPath, warnings, `jobs/${key}/identity.json`) : null;
  if (identity) evidencePaths.push(identityPath);

  const attempts = hasJobDir
    ? parseJobAttempts(jobDirectory, key, entries, warnings, evidencePaths)
    : { count: 0, resumedCount: 0, omegaRunIds: [], attemptIds: [] };

  const { stages, unclosedStartedStages } = hasJobDir
    ? parseJobStages(jobDirectory, key, warnings, evidencePaths)
    : { stages: {}, unclosedStartedStages: [] };

  const collect = hasJobDir
    ? readJsonRecord(join(jobDirectory, "collect.json"), warnings, `jobs/${key}/collect.json`)
    : null;
  const requiredChecks = options.requiredChecks ?? [];
  const collectRemoteChecks = collect
    ? evaluateCollectRemoteChecks(collect, requiredChecks, options.requiredQualityGate)
    : null;

  const prepareRecord = hasJobDir
    ? readJsonRecord(join(jobDirectory, "prepare.json"), warnings, `jobs/${key}/prepare.json`)
    : null;
  const prepare = prepareRecord
    ? { status: asString(prepareRecord.status) ?? "unknown", reason: asString(prepareRecord.reason) }
    : null;

  const scenarios = parseJobScenarios(
    hasJobDir ? readJsonRecord(join(jobDirectory, "analyze.json"), warnings, `jobs/${key}/analyze.json`) : null,
  );
  const existingSuites = parseJobExistingSuites(
    hasJobDir ? readJsonRecord(join(jobDirectory, "execute.json"), warnings, `jobs/${key}/execute.json`) : null,
  );
  const findings = parseJobFindings(
    hasJobDir ? readJsonRecord(join(jobDirectory, "investigate.json"), warnings, `jobs/${key}/investigate.json`) : null,
  );

  const publication = hasJobDir
    ? parseJobPublication(jobDirectory, key, warnings, evidencePaths)
    : { status: "none" as const, id: null, action: null, digest: null, blockerReason: null, intentPhase: null };

  const repairDir = options.repairDirectories?.[key] ?? (hasJobDir ? join(jobDirectory, "repair") : undefined);
  const repair = parseJobRepair(repairDir, key, warnings, evidencePaths);

  const proposalDir = options.proposalDirectories?.[key] ?? (hasJobDir ? join(jobDirectory, "proposal") : undefined);
  const proposal = parseJobProposal(proposalDir, key, warnings, evidencePaths);

  const errors = hasJobDir
    ? parseJobErrors(jobDirectory, key, warnings, evidencePaths)
    : { count: 0, skippedMalformedLines: 0, summaries: [] };

  const { usage, cost } = hasJobDir
    ? parseJobUsage(jobDirectory, key, warnings, evidencePaths)
    : { usage: createEmptyUsageSummary(), cost: createEmptyCostAccumulator() };

  const status = asString(monitorJob?.status) ?? "unknown";
  const publicationReconciliation = monitorJob?.publicationReconciliation === true;
  const ciOrGateState: RemoteCheckStatus =
    proposal?.remoteChecks?.status ??
    repair?.remoteChecks?.status ??
    collectRemoteChecks?.status ??
    "unavailable";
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
      evidencePaths: [...new Set(evidencePaths)],
      interrupted,
    },
    cost,
  };
}

function parseWorkers(monitorDirectory: string, warnings: string[]): ShiftWorkerMarker[] {
  const workersDir = join(monitorDirectory, "workers");
  const entries = listDirectoryEntries(workersDir, warnings, "monitor/workers");
  const workers: ShiftWorkerMarker[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const record = readJsonRecord(join(workersDir, name), warnings, `monitor/workers/${name}`);
    if (!record) continue;
    workers.push({
      key: asString(record.key) ?? name.replace(/\.json$/, ""),
      version: asSafeInteger(record.version),
      phase: asString(record.phase),
      pid: asSafeInteger(record.pid),
    });
  }
  return workers;
}

function redactSummaryValue<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => redactSummaryValue(item, redact)) as T;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[redact(k)] = redactSummaryValue(v, redact);
    }
    return out as T;
  }
  return value;
}

function formatSuite(suite: { code: number | null; timedOut: boolean } | null): string {
  if (!suite) return "unavailable";
  return `exit ${suite.code === null ? "unavailable" : suite.code} (timeout: ${suite.timedOut ? "yes" : "no"})`;
}

function renderJobMarkdown(job: ShiftJobSummary, safe: (value: string) => string): string[] {
  const lines = [
    `### ${safe(job.key)} — ${safe(job.status)}`,
    `- PR: ${job.repository ? safe(job.repository) : "unknown"}#${job.number ?? "?"} (base: \`${safe(job.baseSha ?? "unknown")}\`, head: \`${safe(job.headSha ?? "unknown")}\`)`,
    `- Investigation ID: ${job.investigationId ? `\`${safe(job.investigationId)}\`` : "unavailable"}`,
    `- Attempts: ${job.attempts.count} (resumed: ${job.attempts.resumedCount}; Omega run IDs: ${job.attempts.omegaRunIds.length ? job.attempts.omegaRunIds.map(safe).join(", ") : "none"})`,
    `- CI / quality gate state: **${job.ciOrGateState}**`,
  ];
  if (job.reason) lines.push(`- Status reason: ${safe(job.reason)}`);
  if (job.unclosedStartedStages.length > 0) {
    lines.push(`- Unclosed started stages (interrupted): ${job.unclosedStartedStages.map(safe).join(", ")}`);
  }
  if (job.publicationReconciliation) {
    lines.push("- Publication reconciliation required: **yes**");
  }
  if (job.prepare) {
    lines.push(`- Dependency preparation: **${safe(job.prepare.status)}**${job.prepare.reason ? ` (${safe(job.prepare.reason)})` : ""}`);
  }
  if (job.scenarios) {
    lines.push(`- Scenarios: ${job.scenarios.selectedCount} selected, ${job.scenarios.omittedCount} omitted`);
  }
  if (job.existingSuites) {
    lines.push(
      `- Existing Maven suites (local, separate from remote CI/quality gates): base ${formatSuite(job.existingSuites.base)}; candidate ${formatSuite(job.existingSuites.candidate)}`,
    );
  }
  if (job.findings) {
    const counts = Object.entries(job.findings.byClassification)
      .map(([k, v]) => `${safe(k)}=${v}`)
      .join(", ");
    lines.push(`- Findings: ${job.findings.total}${counts ? ` (${counts})` : ""}`);
    for (const item of job.findings.humanReviewItems) {
      lines.push(
        `  - Human review required: scenario ${safe(item.scenarioId)} (**${safe(item.classification)}**) — ${safe(item.action)}`,
      );
    }
  }
  if (job.publication.status !== "none") {
    lines.push(
      `- Publication: **${job.publication.status}**${job.publication.blockerReason ? ` (${safe(job.publication.blockerReason)})` : ""}${job.publication.id !== null ? ` — comment #${job.publication.id}` : ""}`,
    );
  }
  if (job.repair) {
    const remote = job.repair.remoteChecks ? job.repair.remoteChecks.status : "unavailable";
    lines.push(
      `- Repair: **${safe(job.repair.status)}** (local verification: **${safe(job.repair.localVerification)}**, remote checks: **${remote}**, attempts: ${job.repair.attemptsCount}, auto-merge: false)`,
    );
    if (job.repair.reason) lines.push(`  - Repair note: ${safe(job.repair.reason)}`);
  }
  if (job.proposal) {
    const rcStatus = job.proposal.remoteChecks?.status ?? "unavailable";
    const readyText =
      job.proposal.ready === true ? "ready (human review required)" : "not verified ready";
    lines.push(
      `- Proposal: ${job.proposal.proposalBranch ? `\`${safe(job.proposal.proposalBranch)}\`` : "unavailable"} — remote checks: **${rcStatus}**, ${readyText}, auto-merge: false`,
    );
    if (job.proposal.blockerReason) {
      lines.push(`  - Proposal blocker: ${safe(job.proposal.blockerReason)}`);
    }
  }
  if (job.errors.count > 0) {
    lines.push(`- Errors: ${job.errors.count}`);
    for (const err of job.errors.summaries) {
      lines.push(`  - ${safe(err)}`);
    }
  }
  if (job.evidencePaths.length > 0) {
    lines.push(`- Evidence paths: ${job.evidencePaths.map((p) => `\`${safe(p)}\``).join(", ")}`);
  }
  lines.push("");
  return lines;
}

function renderMarkdown(summary: ShiftSummary, redact: (value: string) => string): string {
  const safe = (value: string) =>
    redact(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/[\\`*_\[\]{}()#!|@]/g, "\\$&")
      .replace(/[\r\n]+/g, " ");

  const lines = [
    "# Tenet Morning Shift Report",
    "",
    `- Repository: ${summary.repository ? safe(summary.repository) : "unknown"}`,
    `- Shift start (UTC): ${summary.shiftStartUtc ?? "none recorded"}`,
    `- Shift end (UTC): ${summary.shiftEndUtc ?? "none recorded"}`,
    `- Elapsed unattended runtime: ${summary.elapsedMs} ms`,
    `- Events (from \`monitor-events.jsonl\`): ${summary.events.total} total (${summary.events.polling} polling, ${summary.events.activeWork} active work, ${summary.events.skippedMalformedLines} malformed skipped)`,
    `- Active investigations started: ${summary.events.investigationsStarted}`,
    `- Interrupted state detected: **${summary.interrupted ? "yes" : "no"}**`,
  ];

  if (summary.activeKey) {
    lines.push(`- Active job key: \`${safe(summary.activeKey)}\``);
  }
  if (summary.reconciliationError) {
    lines.push(`- Reconciliation error: ${safe(summary.reconciliationError)}`);
  }
  if (summary.idleOnly) {
    lines.push(
      "",
      "> **Notice (idle-only monitoring):** No investigation was started in this shift (`idleOnly: true`). Idle-only monitoring is not claimed to satisfy hackathon event rules without organizer confirmation.",
    );
  }

  lines.push("", "## Jobs", "");
  if (summary.jobs.length === 0) {
    lines.push("No jobs recorded in this shift.", "");
  } else {
    for (const job of summary.jobs) {
      lines.push(...renderJobMarkdown(job, safe));
    }
  }

  lines.push(
    "## Model Usage and Cost",
    `- Calls: ${summary.usage.calls} (failed: ${summary.usage.failedCalls}, without usage: ${summary.usage.callsWithoutUsage})`,
    `- Tokens: input=${summary.usage.inputTokens}, output=${summary.usage.outputTokens}, reasoning=${summary.usage.reasoningTokens}, total=${summary.usage.totalTokens}`,
    `- Cost status: **${summary.usage.costStatus}**`,
    `- Known cost (USD): ${summary.usage.knownCostUsd === null ? "unknown" : summary.usage.knownCostUsd}`,
    `- Estimated cost (USD): ${summary.usage.estimatedCostUsd === null ? "unavailable" : summary.usage.estimatedCostUsd}`,
    `- Dollar cap enforced: **false** — ${safe(summary.usage.costNote)}`,
  );

  if (summary.warnings.length > 0) {
    lines.push("", "## Warnings");
    for (const warning of summary.warnings) {
      lines.push(`- ${safe(warning)}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function buildShiftReport(options: ShiftReportOptions): ShiftReportResult {
  const dataDirectory = resolve(options.dataDirectory);
  const monitorDirectory = join(dataDirectory, "monitor");
  const jobsDirectory = join(monitorDirectory, "jobs");
  const warnings: string[] = [];
  const extraSecrets = collectEnvSecrets(options.env);
  const redact = (value: string) => redactSecrets(value, { extraSecrets });

  const monitorState = readJsonRecord(
    join(monitorDirectory, "monitor.json"),
    warnings,
    "monitor/monitor.json",
  );
  const { events, minMs, maxMs } = parseMonitorEvents(monitorDirectory, warnings);
  if (monitorState && Array.isArray(monitorState.events)) {
    events.monitorStateEventCount = monitorState.events.length;
  }

  const monitorJobsByKey = new Map<string, RawMonitorJob>();
  if (monitorState && Array.isArray(monitorState.jobs)) {
    for (const raw of monitorState.jobs) {
      if (isRecord(raw) && typeof raw.key === "string" && raw.key.length > 0) {
        monitorJobsByKey.set(raw.key, raw as RawMonitorJob);
      }
    }
  }

  const jobDirKeys = listDirectoryEntries(jobsDirectory, warnings, "monitor/jobs");
  const allKeys = [...new Set([...monitorJobsByKey.keys(), ...jobDirKeys])].sort((a, b) =>
    a.localeCompare(b, "en"),
  );

  const workers = parseWorkers(monitorDirectory, warnings);
  const usage = createEmptyUsageSummary();
  const totalCost = createEmptyCostAccumulator();
  const jobs: ShiftJobSummary[] = [];
  for (const key of allKeys) {
    const parsed = parseJob(key, monitorJobsByKey.get(key), jobsDirectory, options, warnings);
    jobs.push(parsed.job);
    mergeUsageInto(usage, totalCost, parsed.job.usage, parsed.cost);
  }
  finalizeCost(usage, totalCost);

  const activeKey = asString(monitorState?.activeKey);
  const reconciliationError = asString(monitorState?.reconciliationError);
  const interrupted =
    Boolean(activeKey) ||
    Boolean(reconciliationError) ||
    jobs.some((job) => job.interrupted);

  const rawSummary: ShiftSummary = {
    version: 1,
    repository: asString(monitorState?.repository),
    dataDirectory,
    shiftStartUtc: minMs === null ? null : new Date(minMs).toISOString(),
    shiftEndUtc: maxMs === null ? null : new Date(maxMs).toISOString(),
    elapsedMs: minMs === null || maxMs === null ? 0 : Math.max(0, maxMs - minMs),
    idleOnly: events.investigationsStarted === 0,
    interrupted,
    activeKey,
    reconciliationError,
    events,
    workers,
    jobs,
    usage,
    warnings,
  };

  const summary = redactSummaryValue(rawSummary, redact);
  const markdown = renderMarkdown(summary, redact);
  return { summary, markdown };
}

export function writeShiftReport(options: ShiftReportOptions): WrittenShiftReportResult {
  const result = buildShiftReport(options);
  const reportDirectory = resolve(
    options.reportDirectory ?? join(resolve(options.dataDirectory), "monitor", "reports"),
  );
  mkdirSync(reportDirectory, { recursive: true, mode: 0o700 });
  const summaryPath = join(reportDirectory, "shift-summary.json");
  const markdownPath = join(reportDirectory, "morning-report.md");
  durableWrite(summaryPath, JSON.stringify(result.summary, null, 2) + "\n");
  durableWrite(markdownPath, result.markdown);
  return { ...result, summaryPath, markdownPath };
}
