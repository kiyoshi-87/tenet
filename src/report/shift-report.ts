import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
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
  type ShiftJobStatus,
  type ShiftJobSummary,
  type ShiftLocalVerificationStatus,
  type ShiftProposalSummary,
  type ShiftRepairStatus,
  type ShiftRepairSummary,
  type ShiftStageState,
} from "./job-artifacts.js";
import { renderMarkdown } from "./render-markdown.js";
import {
  createEmptyCostAccumulator,
  createEmptyUsageSummary,
  finalizeCost,
  mergeUsageInto,
  type ShiftUsageSummary,
} from "./usage.js";

export type {
  ShiftJobStatus,
  ShiftJobSummary,
  ShiftLocalVerificationStatus,
  ShiftProposalSummary,
  ShiftRepairStatus,
  ShiftRepairSummary,
  ShiftStageState,
  ShiftUsageSummary,
};

const MAX_REPORT_STRING_BYTES = 256 * 1024;
const ACTIVE_WORK_EVENT_TYPES = new Set([
  "investigation_started",
  "publication_started",
  "publication_ready",
  "publication_reconciled",
  "investigation_finished",
  "reconciliation_failed",
]);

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

interface ParsedEventsResult {
  events: ShiftEventSummary;
  minMs: number | null;
  maxMs: number | null;
  logUnreadable: boolean;
  hasUnclosedEventWork: boolean;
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
  let minMs: number | null = null;
  let maxMs: number | null = null;

  const scan = readJsonlRecords(
    join(monitorDirectory, "monitor-events.jsonl"),
    MAX_EVENT_LOG_BYTES,
    warnings,
    "monitor/monitor-events.jsonl",
    (parsed) => {
      const rawType = typeof parsed.type === "string" && parsed.type.length > 0 ? parsed.type : "unknown";
      const type = isForbiddenKey(rawType) ? "unknown" : rawType;
      events.byType[type] = (hasOwnValue(events.byType, type) ?? 0) + 1;
      events.total++;
      if (type === "poll" || type === "poll_failed") {
        events.polling++;
        if (type === "poll") events.polls++;
        else events.pollFailures++;
      } else if (ACTIVE_WORK_EVENT_TYPES.has(type)) {
        events.activeWork++;
        trackEventLifecycle(type, parsed, events, openInvestigations, unresolvedReconciliations);
      } else {
        events.unknown++;
      }
      const ms = parseIsoUtcMs(parsed.timestamp);
      if (ms === null) {
        events.invalidTimestamps++;
      } else {
        minMs = minMs === null ? ms : Math.min(minMs, ms);
        maxMs = maxMs === null ? ms : Math.max(maxMs, ms);
      }
    },
  );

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
    logUnreadable: scan.status === "error",
    hasUnclosedEventWork: openInvestigations.size > 0 || unresolvedReconciliations.size > 0,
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
  warnings: string[],
): { monitorJobsByKey: Map<string, RawMonitorJob>; allKeys: string[] } {
  const monitorJobsByKey = new Map<string, RawMonitorJob>();
  if (monitorState && Array.isArray(monitorState.jobs)) {
    for (const raw of monitorState.jobs) {
      if (!isRecord(raw) || typeof raw.key !== "string") continue;
      if (!isSafeJobKey(raw.key)) {
        warnings.push(`Skipped unsafe job key in monitor/monitor.json: "${raw.key.slice(0, 80)}"`);
        continue;
      }
      monitorJobsByKey.set(raw.key, raw as RawMonitorJob);
    }
  }
  const safeDirKeys: string[] = [];
  for (const entry of listDirectoryEntries(jobsDirectory, warnings, "monitor/jobs")) {
    if (!isSafeJobKey(entry)) {
      warnings.push(`Skipped unsafe job directory entry in monitor/jobs: "${entry.slice(0, 80)}"`);
      continue;
    }
    safeDirKeys.push(entry);
  }
  const allKeys = [...new Set([...monitorJobsByKey.keys(), ...safeDirKeys])].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  return { monitorJobsByKey, allKeys };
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
  const dataDirectory = resolve(options.dataDirectory);
  const monitorDirectory = join(dataDirectory, "monitor");
  const jobsDirectory = join(monitorDirectory, "jobs");
  const warnings: string[] = [];
  const extraSecrets = collectEnvSecrets(options.env);
  const redact = (value: string) =>
    redactSecrets(value, { extraSecrets, maxBytes: MAX_REPORT_STRING_BYTES });

  const monitorState = readJsonRecord(
    join(monitorDirectory, "monitor.json"),
    warnings,
    "monitor/monitor.json",
  );
  const { events, minMs, maxMs, logUnreadable, hasUnclosedEventWork } = parseMonitorEvents(
    monitorDirectory,
    warnings,
  );
  if (monitorState && Array.isArray(monitorState.events)) {
    events.monitorStateEventCount = monitorState.events.length;
  }

  const monitorStateMissingWithEvents = monitorState === null && events.total > 0;
  if (monitorStateMissingWithEvents) {
    warnings.push(
      "monitor/monitor.json is missing or unreadable while monitor-events.jsonl contains events; marking shift as interrupted",
    );
  }

  const { monitorJobsByKey, allKeys } = collectSafeJobKeys(monitorState, jobsDirectory, warnings);
  const workers = parseWorkers(monitorDirectory, warnings);
  const usage = createEmptyUsageSummary();
  const totalCost = createEmptyCostAccumulator();
  const jobs: ShiftJobSummary[] = [];
  for (const key of allKeys) {
    const parsed = parseJob(key, monitorJobsByKey.get(key), jobsDirectory, options, warnings);
    if (!parsed) continue;
    jobs.push(parsed.job);
    mergeUsageInto(usage, totalCost, parsed.job.usage, parsed.cost);
  }
  finalizeCost(usage, totalCost);

  const activeKey = asString(monitorState?.activeKey);
  const reconciliationError = asString(monitorState?.reconciliationError);
  const interrupted =
    Boolean(activeKey) ||
    Boolean(reconciliationError) ||
    monitorStateMissingWithEvents ||
    hasUnclosedEventWork ||
    jobs.some((job) => job.interrupted);

  const rawSummary: ShiftSummary = {
    version: 1,
    repository: asString(monitorState?.repository),
    dataDirectory,
    shiftStartUtc: minMs === null ? null : new Date(minMs).toISOString(),
    shiftEndUtc: maxMs === null ? null : new Date(maxMs).toISOString(),
    elapsedMs: minMs === null || maxMs === null ? 0 : Math.max(0, maxMs - minMs),
    idleOnly: !logUnreadable && events.investigationsStarted === 0,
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
  const markdown = renderMarkdown(summary);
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
