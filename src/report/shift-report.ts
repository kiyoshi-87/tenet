import { lstatSync, mkdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { collectEnvSecrets, redactSecrets } from "../diagnostics/failure.js";
import { durableWrite } from "../storage/fs.js";
import {
  asSafeInteger,
  asString,
  createNullMap,
  hasOwnValue,
  isForbiddenKey,
  isRecord,
  isSafeJobKey,
  listDirectoryEntries,
  MAX_EVENT_LOG_BYTES,
  parseIsoUtcMs,
  readJsonlRecords,
  readJsonRecord,
} from "./fs-safe.js";
import {
  parseJob,
  type RawMonitorJob,
  type ShiftBlockedDetail,
  type ShiftFindingClassification,
  type ShiftFindingDetail,
  type ShiftJobLinks,
  type ShiftJobStatus,
  type ShiftJobSummary,
  type ShiftLocalVerificationStatus,
  type ShiftProposalSummary,
  type ShiftRepairStatus,
  type ShiftRepairSummary,
  type ShiftStageState,
  type ShiftSuiteOutcome,
  type ShiftVerificationBreakdown,
} from "./job-artifacts.js";
import { DEFAULT_REPORT_TIMEZONE, formatElapsed, validateTimeZone } from "./format.js";
import { renderMarkdown } from "./render-markdown.js";
import {
  createEmptyCostAccumulator,
  createEmptyUsageSummary,
  finalizeCost,
  mergeUsageInto,
  type ShiftUsageSummary,
} from "./usage.js";

export type {
  ShiftBlockedDetail,
  ShiftFindingClassification,
  ShiftFindingDetail,
  ShiftJobLinks,
  ShiftJobStatus,
  ShiftJobSummary,
  ShiftLocalVerificationStatus,
  ShiftProposalSummary,
  ShiftRepairStatus,
  ShiftRepairSummary,
  ShiftStageState,
  ShiftSuiteOutcome,
  ShiftUsageSummary,
  ShiftVerificationBreakdown,
};

const MAX_REPORT_STRING_BYTES = 256 * 1024;
const ACTIVE_JOB_STATUSES = new Set<ShiftJobStatus>(["running", "ready_to_publish", "publishing"]);
const ACTIVE_WORK_EVENT_TYPES = new Set([
  "investigation_started",
  "publication_started",
  "publication_ready",
  "publication_reconciled",
  "investigation_finished",
  "reconciliation_failed",
]);

export type ShiftStatus =
  | "completed"
  | "partially_completed"
  | "failed"
  | "interrupted"
  | "idle";

export interface ShiftReportOptions {
  dataDirectory: string;
  reportDirectory?: string;
  timeZone?: string;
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
  unknown: number;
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
  logTruncated: boolean;
  byType: Record<string, number>;
  monitorStateEventCount: number | null;
}

export interface ShiftWorkerMarker {
  key: string;
  version: number | null;
  phase: string | null;
  pid: number | null;
}

export interface ShiftSkippedEntry {
  location: string;
  name: string;
  reason: "guard_file" | "non_directory" | "symlink" | "unsafe_key";
}

export interface ShiftMetadata {
  schema: "tenet.shift_report";
  schemaVersion: 2;
  repository: string | null;
  dataDirectory: string;
  reportDirectory: string;
  timeZone: string;
  shiftStartUtc: string | null;
  shiftEndUtc: string | null;
  elapsedMs: number;
  elapsedFormatted: string;
  monitorStatePresent: boolean;
  eventLogTruncated: boolean;
  generatedFrom: "persisted_artifacts";
}

export interface ShiftOverview {
  status: ShiftStatus;
  runtimeMs: number;
  investigationsTotal: number;
  completed: number;
  blocked: number;
  superseded: number;
  inProgress: number;
  queued: number;
  unknown: number;
  confirmedRegressions: number;
  ambiguousFindings: number;
  locallyVerifiedRepairs: number;
  proposalsPublished: number;
  proposalsReady: number;
  unclosedStartedJobs: number;
}

export interface ShiftRecoveryMetrics {
  resumedAttempts: number;
  jobsWithResumedAttempts: number;
  unclosedStartedStages: number;
  jobsNeedingPublicationReconciliation: number;
  reconciliationFailures: number;
  pollFailuresTotal: number;
  pollFailuresRecovered: number;
  pollFailuresUnrecovered: number;
  unreconciledActiveWork: boolean;
  interruptedJobs: number;
}

export type ShiftActionKind =
  | "review_proposal"
  | "review_regression"
  | "human_review"
  | "retry_blocked"
  | "reconcile_interrupted"
  | "resolve_publication";

export interface ShiftActionItem {
  priority: "high" | "medium" | "low";
  kind: ShiftActionKind;
  subject: string;
  summary: string;
  nextStep: string;
  url: string | null;
  evidenceRef: string | null;
}

export interface ShiftSummary {
  version: 2;
  schema: "tenet.shift_report";
  metadata: ShiftMetadata;
  overview: ShiftOverview;
  recovery: ShiftRecoveryMetrics;
  actionsRequired: ShiftActionItem[];
  skippedEntries: ShiftSkippedEntry[];
  repository: string | null;
  dataDirectory: string;
  reportDirectory: string;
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
  relativeEventLogPath: string | null;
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

interface ParsedEventsResult {
  events: ShiftEventSummary;
  minMs: number | null;
  maxMs: number | null;
  logPresent: boolean;
  logUnreadable: boolean;
  hasUnclosedEventWork: boolean;
  pollFailuresRecovered: number;
  pollFailuresUnrecovered: number;
}

function createEmptyEvents(): ShiftEventSummary {
  return {
    source: "monitor-events.jsonl",
    total: 0,
    polling: 0,
    activeWork: 0,
    unknown: 0,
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
    logTruncated: false,
    byType: createNullMap<number>(),
    monitorStateEventCount: null,
  };
}

function trackEventLifecycle(
  type: string,
  entry: Record<string, unknown>,
  events: ShiftEventSummary,
  openInvestigations: Set<string>,
  unresolvedReconciliations: Set<string>,
): void {
  const eventKey = typeof entry.key === "string" && entry.key.length > 0 ? entry.key : "<unknown>";
  if (type === "investigation_started") {
    const transitions = Array.isArray(entry.transitions) ? entry.transitions : undefined;
    const firstTo = transitions && isRecord(transitions[0]) ? transitions[0].to : undefined;
    if (firstTo === "ready_to_publish" || firstTo === "publishing") {
      events.investigationPublicationsStarted++;
    } else {
      events.investigationsStarted++;
    }
    openInvestigations.add(eventKey);
  } else if (type === "publication_started") {
    events.publicationStarted++;
  } else if (type === "publication_ready") {
    events.publicationReady++;
  } else if (type === "publication_reconciled") {
    events.publicationReconciled++;
    unresolvedReconciliations.delete(eventKey);
  } else if (type === "investigation_finished") {
    events.investigationsFinished++;
    openInvestigations.delete(eventKey);
    unresolvedReconciliations.delete(eventKey);
  } else if (type === "reconciliation_failed") {
    events.reconciliationFailures++;
    unresolvedReconciliations.add(eventKey);
  }
}

function parseMonitorEvents(monitorDirectory: string, warnings: string[]): ParsedEventsResult {
  const events = createEmptyEvents();
  const openInvestigations = new Set<string>();
  const unresolvedReconciliations = new Set<string>();
  const pollTimeline: Array<{ ms: number; order: number; type: "poll" | "poll_failed" }> = [];
  let minMs: number | null = null;
  let maxMs: number | null = null;
  let seq = 0;

  const scan = readJsonlRecords(
    join(monitorDirectory, "monitor-events.jsonl"),
    MAX_EVENT_LOG_BYTES,
    warnings,
    "monitor/monitor-events.jsonl",
    (parsed) => {
      const order = seq++;
      const rawType = typeof parsed.type === "string" && parsed.type.length > 0 ? parsed.type : "unknown";
      const type = isForbiddenKey(rawType) ? "unknown" : rawType;
      events.byType[type] = (hasOwnValue(events.byType, type) ?? 0) + 1;
      events.total++;
      const ms = parseIsoUtcMs(parsed.timestamp);
      if (ms === null) {
        events.invalidTimestamps++;
      } else {
        minMs = minMs === null ? ms : Math.min(minMs, ms);
        maxMs = maxMs === null ? ms : Math.max(maxMs, ms);
      }
      if (type === "poll" || type === "poll_failed") {
        events.polling++;
        if (type === "poll") events.polls++;
        else events.pollFailures++;
        if (ms !== null) pollTimeline.push({ ms, order, type });
      } else if (ACTIVE_WORK_EVENT_TYPES.has(type)) {
        events.activeWork++;
        trackEventLifecycle(type, parsed, events, openInvestigations, unresolvedReconciliations);
      } else {
        events.unknown++;
      }
    },
  );

  // Only count poll_failed as recovered when strictly followed by a later successful poll.
  pollTimeline.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.order - b.order));
  let pendingPollFailures = 0;
  let pollFailuresRecovered = 0;
  for (const item of pollTimeline) {
    if (item.type === "poll_failed") {
      pendingPollFailures++;
    } else {
      pollFailuresRecovered += pendingPollFailures;
      pendingPollFailures = 0;
    }
  }

  events.skippedMalformedLines = scan.skippedMalformedLines;
  events.logTruncated = scan.status === "error" && scan.reason === "oversized";
  if (events.invalidTimestamps > 0) {
    warnings.push(
      `Ignored ${events.invalidTimestamps} invalid UTC timestamp(s) in monitor/monitor-events.jsonl`,
    );
  }
  return {
    events,
    minMs,
    maxMs,
    logPresent: scan.status === "ok",
    logUnreadable: scan.status === "error",
    hasUnclosedEventWork: openInvestigations.size > 0 || unresolvedReconciliations.size > 0,
    pollFailuresRecovered,
    pollFailuresUnrecovered: events.pollFailures - pollFailuresRecovered,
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

function collectSafeJobKeys(
  monitorState: Record<string, unknown> | null,
  jobsDirectory: string,
  skippedEntries: ShiftSkippedEntry[],
  warnings: string[],
): { monitorJobsByKey: Map<string, RawMonitorJob>; allKeys: string[] } {
  const monitorJobsByKey = new Map<string, RawMonitorJob>();
  if (monitorState && Array.isArray(monitorState.jobs)) {
    for (const raw of monitorState.jobs) {
      if (!isRecord(raw) || typeof raw.key !== "string") continue;
      if (!isSafeJobKey(raw.key)) {
        skippedEntries.push({ location: "monitor/monitor.json", name: raw.key.slice(0, 80), reason: "unsafe_key" });
        warnings.push(`Skipped unsafe job key in monitor/monitor.json: "${raw.key.slice(0, 80)}"`);
        continue;
      }
      monitorJobsByKey.set(raw.key, raw as RawMonitorJob);
    }
  }
  const safeDirKeys: string[] = [];
  for (const entry of listDirectoryEntries(jobsDirectory, warnings, "monitor/jobs")) {
    if (!isSafeJobKey(entry)) {
      skippedEntries.push({ location: "monitor/jobs", name: entry.slice(0, 80), reason: "unsafe_key" });
      warnings.push(`Skipped unsafe job directory entry in monitor/jobs: "${entry.slice(0, 80)}"`);
      continue;
    }
    const entryPath = join(jobsDirectory, entry);
    try {
      const stat = lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        skippedEntries.push({ location: "monitor/jobs", name: entry, reason: "symlink" });
        warnings.push(`Skipped symlink directory jobs/${entry}`);
        continue;
      }
      if (!stat.isDirectory()) {
        skippedEntries.push({
          location: "monitor/jobs",
          name: entry,
          reason: entry.endsWith(".tenet-guard") ? "guard_file" : "non_directory",
        });
        continue;
      }
    } catch {
      continue;
    }
    safeDirKeys.push(entry);
  }
  const allKeys = [...new Set([...monitorJobsByKey.keys(), ...safeDirKeys])].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  return { monitorJobsByKey, allKeys };
}

function formatJobSubject(job: ShiftJobSummary): string {
  if (job.repository && job.number !== null) return `${job.repository}#${job.number}`;
  if (job.number !== null) return `PR #${job.number}`;
  return job.key;
}

function computeOverview(
  jobs: readonly ShiftJobSummary[],
  elapsedMs: number,
  events: ShiftEventSummary,
  hasActiveInterruption: boolean,
): ShiftOverview {
  let completed = 0;
  let blocked = 0;
  let superseded = 0;
  let inProgress = 0;
  let queued = 0;
  let unknown = 0;
  let confirmedRegressions = 0;
  let ambiguousFindings = 0;
  let locallyVerifiedRepairs = 0;
  let proposalsPublished = 0;
  let proposalsReady = 0;
  let unclosedStartedJobs = 0;

  for (const job of jobs) {
    // Mutually exclusive status buckets — sum strictly equals jobs.length.
    switch (job.status) {
      case "completed":
        completed++;
        break;
      case "blocked":
        blocked++;
        break;
      case "superseded":
        superseded++;
        break;
      case "running":
      case "ready_to_publish":
      case "publishing":
        inProgress++;
        break;
      case "queued":
        queued++;
        break;
      default:
        unknown++;
        break;
    }
    confirmedRegressions += hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 0;
    ambiguousFindings += hasOwnValue(job.findings?.byClassification, "ambiguous") ?? 0;
    if (job.repair?.localVerification === "passed") locallyVerifiedRepairs++;
    if (job.proposal && job.proposal.proposalBranch && !job.proposal.blockerReason) {
      proposalsPublished++;
      if (job.proposal.ready === true && job.proposal.remoteChecks?.status === "passed") {
        proposalsReady++;
      }
    }
    if (job.unclosedStartedStages.length > 0) unclosedStartedJobs++;
  }

  const investigationsTotal = jobs.length;
  let status: ShiftStatus;
  if (hasActiveInterruption) {
    status = "interrupted";
  } else if (investigationsTotal === 0 && events.investigationsStarted === 0) {
    status = "idle";
  } else if (completed === 0 && blocked > 0 && inProgress === 0 && queued === 0) {
    status = "failed";
  } else if (completed > 0 && blocked === 0 && queued === 0 && inProgress === 0 && unknown === 0) {
    status = "completed";
  } else if (completed > 0 || superseded > 0) {
    status = "partially_completed";
  } else {
    status = "interrupted";
  }

  return {
    status,
    runtimeMs: elapsedMs,
    investigationsTotal,
    completed,
    blocked,
    superseded,
    inProgress,
    queued,
    unknown,
    confirmedRegressions,
    ambiguousFindings,
    locallyVerifiedRepairs,
    proposalsPublished,
    proposalsReady,
    unclosedStartedJobs,
  };
}

function buildActionsRequired(jobs: readonly ShiftJobSummary[]): ShiftActionItem[] {
  const priorityRank = { high: 0, medium: 1, low: 2 } as const;
  const byKey = new Map<string, ShiftActionItem>();

  const add = (item: ShiftActionItem): void => {
    const dedupeKey = `${item.subject}::${item.kind}`;
    const existing = byKey.get(dedupeKey);
    if (!existing || priorityRank[item.priority] < priorityRank[existing.priority]) {
      byKey.set(dedupeKey, item);
    }
  };

  for (const job of jobs) {
    const subject = formatJobSubject(job);
    const prUrl = job.links.proposalUrl ?? job.links.commentUrl ?? job.links.prUrl;
    const confirmedCount = hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 0;
    const ambiguousCount = hasOwnValue(job.findings?.byClassification, "ambiguous") ?? 0;

    if (job.publicationReconciliation) {
      add({
        priority: "high",
        kind: "reconcile_interrupted",
        subject,
        summary: "Publication state needs reconciliation before retrying external writes.",
        nextStep: "Inspect publication-intent.json and the PR comments on GitHub before retrying publication.",
        url: job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "publicationReceipt") ??
          hasOwnValue(job.relativeEvidencePaths, "publicationBlocker") ??
          null,
      });
    } else if (job.interrupted && job.status !== "blocked") {
      const stagesText = job.unclosedStartedStages.length > 0
        ? ` Unclosed stage(s): ${job.unclosedStartedStages.join(", ")}.`
        : "";
      add({
        priority: "high",
        kind: "reconcile_interrupted",
        subject,
        summary: `Investigation is in an interrupted state (${job.status}).${stagesText}`,
        nextStep: "Confirm the worker and any labeled containers are stopped, then reconcile and resume.",
        url: job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "errors") ??
          hasOwnValue(job.relativeEvidencePaths, "identity") ??
          null,
      });
    }

    if (job.proposal?.blockerReason) {
      add({
        priority: "high",
        kind: "resolve_publication",
        subject,
        summary: `Repair proposal publication is blocked: ${job.proposal.blockerReason}.`,
        nextStep: "Inspect the proposal blocker record and GitHub branch state before retrying.",
        url: job.links.proposalUrl ?? job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "proposalBlocker") ?? null,
      });
    } else if (job.proposal && job.proposal.proposalBranch) {
      const rcStatus = job.proposal.remoteChecks?.status ?? "unavailable";
      const regressionNote = confirmedCount > 0
        ? `${confirmedCount} confirmed regression${confirmedCount === 1 ? "" : "s"} with a locally verified fix on ${job.proposal.proposalBranch}.`
        : `Repair proposal published on ${job.proposal.proposalBranch}.`;
      const nextStep =
        job.proposal.ready === true && rcStatus === "passed"
          ? "Review the proposal branch diff and remote checks, then merge manually if appropriate."
          : `Remote checks are ${rcStatus} (not verified ready). Run CI and SonarQube checks on the proposal branch, then review and merge manually if appropriate.`;
      add({
        priority: "high",
        kind: "review_proposal",
        subject,
        summary: `${regressionNote} Auto-merge is disabled.`,
        nextStep,
        url: job.links.proposalUrl ?? job.links.commentUrl ?? job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "proposalReceipt") ??
          hasOwnValue(job.relativeEvidencePaths, "repairSummary") ??
          null,
      });
    } else if (job.repair?.status === "verified_locally") {
      add({
        priority: "high",
        kind: "review_proposal",
        subject,
        summary: "Locally verified repair patch is ready for review (no proposal branch published). Auto-merge is disabled.",
        nextStep: "Inspect the patch diff, verify remote checks after applying or proposing it, and decide manually.",
        url: prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "patch") ??
          hasOwnValue(job.relativeEvidencePaths, "repairSummary") ??
          null,
      });
    } else if (confirmedCount > 0) {
      add({
        priority: "high",
        kind: "review_regression",
        subject,
        summary: `${confirmedCount} confirmed regression${confirmedCount === 1 ? "" : "s"} detected.`,
        nextStep: "Review the root cause, differential test proof, and cited requirements before merging.",
        url: job.links.commentUrl ?? job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "investigation") ?? null,
      });
    } else if (ambiguousCount > 0) {
      add({
        priority: "medium",
        kind: "human_review",
        subject,
        summary: `${ambiguousCount} ambiguous finding${ambiguousCount === 1 ? "" : "s"} require human intent review.`,
        nextStep: "Confirm intended behavior against product requirements and review the PR comment.",
        url: job.links.commentUrl ?? job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "investigation") ?? null,
      });
    }

    if (job.status === "blocked") {
      const stageLabel = job.blockedDetail?.stage ? ` during ${job.blockedDetail.stage}` : "";
      const errLabel = job.blockedDetail?.causeSummary ?? job.blockedDetail?.errorSummary ?? job.reason ?? "unknown failure";
      add({
        priority: "medium",
        kind: "retry_blocked",
        subject,
        summary: `Blocked${stageLabel}: ${errLabel}.`,
        nextStep: job.blockedDetail?.nextStep ?? "Inspect retained job logs before retrying.",
        url: job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "errors") ??
          hasOwnValue(job.relativeEvidencePaths, "identity") ??
          null,
      });
    }

    if (job.publication.status === "blocked") {
      add({
        priority: "medium",
        kind: "resolve_publication",
        subject,
        summary: `PR comment publication is blocked${job.publication.blockerReason ? `: ${job.publication.blockerReason}` : ""}.`,
        nextStep: "Inspect publication-blocker.json and reconcile the PR comment on GitHub.",
        url: job.links.prUrl,
        evidenceRef: hasOwnValue(job.relativeEvidencePaths, "publicationBlocker") ?? null,
      });
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const p = priorityRank[a.priority] - priorityRank[b.priority];
    if (p !== 0) return p;
    const s = a.subject.localeCompare(b.subject, "en");
    if (s !== 0) return s;
    return a.kind.localeCompare(b.kind, "en");
  });
}

function compareJobsDeterministic(a: ShiftJobSummary, b: ShiftJobSummary): number {
  const rank = (job: ShiftJobSummary): number => {
    if (job.status === "completed") {
      return (hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 0) > 0 ? 0 : 1;
    }
    if (job.status === "blocked") return 2;
    return 3;
  };
  const r = rank(a) - rank(b);
  if (r !== 0) return r;
  const repoCmp = (a.repository ?? "").localeCompare(b.repository ?? "", "en");
  if (repoCmp !== 0) return repoCmp;
  const numA = a.number ?? Number.MAX_SAFE_INTEGER;
  const numB = b.number ?? Number.MAX_SAFE_INTEGER;
  if (numA !== numB) return numA - numB;
  return a.key.localeCompare(b.key, "en");
}

function redactSummaryValue<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => redactSummaryValue(item, redact)) as T;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isForbiddenKey(k)) continue;
      out[k] = redactSummaryValue(v, redact);
    }
    return out as T;
  }
  return value;
}

export function buildShiftReport(options: ShiftReportOptions): ShiftReportResult {
  const timeZone = validateTimeZone(options.timeZone ?? DEFAULT_REPORT_TIMEZONE);
  const dataDirectory = resolve(options.dataDirectory);
  const monitorDirectory = join(dataDirectory, "monitor");
  const jobsDirectory = join(monitorDirectory, "jobs");
  const reportDirectory = resolve(
    options.reportDirectory ?? join(monitorDirectory, "reports"),
  );
  const warnings: string[] = [];
  const skippedEntries: ShiftSkippedEntry[] = [];
  const extraSecrets = collectEnvSecrets(options.env);
  const redact = (value: string) =>
    redactSecrets(value, { extraSecrets, maxBytes: MAX_REPORT_STRING_BYTES });

  const monitorState = readJsonRecord(
    join(monitorDirectory, "monitor.json"),
    warnings,
    "monitor/monitor.json",
  );
  const {
    events,
    minMs,
    maxMs,
    logPresent,
    hasUnclosedEventWork,
    pollFailuresRecovered,
    pollFailuresUnrecovered,
  } = parseMonitorEvents(monitorDirectory, warnings);
  if (monitorState && Array.isArray(monitorState.events)) {
    events.monitorStateEventCount = monitorState.events.length;
  }

  const monitorStateMissingWithEvents = monitorState === null && events.total > 0;
  if (monitorStateMissingWithEvents) {
    warnings.push(
      "monitor/monitor.json is missing or unreadable while monitor-events.jsonl contains events; marking shift as interrupted",
    );
  }

  const { monitorJobsByKey, allKeys } = collectSafeJobKeys(
    monitorState,
    jobsDirectory,
    skippedEntries,
    warnings,
  );
  const workers = parseWorkers(monitorDirectory, warnings);
  const usage = createEmptyUsageSummary();
  const totalCost = createEmptyCostAccumulator();
  const jobs: ShiftJobSummary[] = [];
  for (const key of allKeys) {
    const parsed = parseJob(
      key,
      monitorJobsByKey.get(key),
      jobsDirectory,
      { ...options, reportDirectory },
      warnings,
    );
    if (!parsed) continue;
    jobs.push(parsed.job);
    mergeUsageInto(usage, totalCost, parsed.job.usage, parsed.cost);
  }
  jobs.sort(compareJobsDeterministic);
  finalizeCost(usage, totalCost);

  const activeKey = asString(monitorState?.activeKey);
  const reconciliationError = asString(monitorState?.reconciliationError);
  const hasActiveJob = jobs.some(
    (job) => ACTIVE_JOB_STATUSES.has(job.status) || job.publicationReconciliation,
  );
  const hasActiveInterruption =
    Boolean(activeKey) ||
    Boolean(reconciliationError) ||
    monitorStateMissingWithEvents ||
    events.logTruncated ||
    hasUnclosedEventWork ||
    hasActiveJob;
  const interrupted = hasActiveInterruption || jobs.some((job) => job.interrupted);

  const elapsedMs = minMs === null || maxMs === null ? 0 : Math.max(0, maxMs - minMs);
  const shiftStartUtc = minMs === null ? null : new Date(minMs).toISOString();
  const shiftEndUtc = maxMs === null ? null : new Date(maxMs).toISOString();
  const repository = asString(monitorState?.repository);
  const overview = computeOverview(jobs, elapsedMs, events, hasActiveInterruption);
  const recovery: ShiftRecoveryMetrics = {
    resumedAttempts: jobs.reduce((sum, job) => sum + job.attempts.resumedCount, 0),
    jobsWithResumedAttempts: jobs.filter((job) => job.attempts.resumedCount > 0).length,
    unclosedStartedStages: jobs.reduce((sum, job) => sum + job.unclosedStartedStages.length, 0),
    jobsNeedingPublicationReconciliation: jobs.filter((job) => job.publicationReconciliation).length,
    reconciliationFailures: events.reconciliationFailures,
    pollFailuresTotal: events.pollFailures,
    pollFailuresRecovered,
    pollFailuresUnrecovered,
    unreconciledActiveWork: hasUnclosedEventWork,
    interruptedJobs: jobs.filter((job) => job.interrupted).length,
  };
  const actionsRequired = buildActionsRequired(jobs);
  const relativeEventLogPath = logPresent
    ? relative(reportDirectory, join(monitorDirectory, "monitor-events.jsonl")).split(sep).join("/")
    : null;

  const rawSummary: ShiftSummary = {
    version: 2,
    schema: "tenet.shift_report",
    metadata: {
      schema: "tenet.shift_report",
      schemaVersion: 2,
      repository,
      dataDirectory,
      reportDirectory,
      timeZone,
      shiftStartUtc,
      shiftEndUtc,
      elapsedMs,
      elapsedFormatted: formatElapsed(elapsedMs),
      monitorStatePresent: monitorState !== null,
      eventLogTruncated: events.logTruncated,
      generatedFrom: "persisted_artifacts",
    },
    overview,
    recovery,
    actionsRequired,
    skippedEntries,
    repository,
    dataDirectory,
    reportDirectory,
    shiftStartUtc,
    shiftEndUtc,
    elapsedMs,
    idleOnly: !events.logTruncated && events.investigationsStarted === 0,
    interrupted,
    activeKey,
    reconciliationError,
    events,
    workers,
    jobs,
    usage,
    relativeEventLogPath,
    warnings,
  };

  const summary = redactSummaryValue(rawSummary, redact);
  const markdown = renderMarkdown(summary);
  return { summary, markdown };
}

export function writeShiftReport(options: ShiftReportOptions): WrittenShiftReportResult {
  const reportDirectory = resolve(
    options.reportDirectory ?? join(resolve(options.dataDirectory), "monitor", "reports"),
  );
  const result = buildShiftReport({ ...options, reportDirectory });
  mkdirSync(reportDirectory, { recursive: true, mode: 0o700 });
  const summaryPath = join(reportDirectory, "shift-summary.json");
  const markdownPath = join(reportDirectory, "morning-report.md");
  durableWrite(summaryPath, JSON.stringify(result.summary, null, 2) + "\n");
  durableWrite(markdownPath, result.markdown);
  return { ...result, summaryPath, markdownPath };
}
