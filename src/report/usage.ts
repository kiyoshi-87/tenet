import { join } from "node:path";
import {
  asFiniteNonNegative,
  createNullMap,
  hasOwnValue,
  isForbiddenKey,
  isRecord,
  MAX_JSON_FILE_BYTES,
  readJsonlRecords,
} from "./fs-safe.js";

export interface ShiftUsageStageSummary {
  calls: number;
  failedCalls: number;
  totalTokens: number;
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
  byStage: Record<string, ShiftUsageStageSummary>;
  costStatus: "unknown" | "actual" | "estimated" | "partial";
  knownCostUsd: number | null;
  estimatedCostUsd: number | null;
  hasPartialByokCost: boolean;
  dollarCapEnforced: false;
  costNote: string;
}

export interface CostAccumulator {
  actualCostTotal: number;
  actualCostCount: number;
  estimatedCostTotal: number;
  estimatedCostCount: number;
  partialByokFeeTotal: number;
  partialByokCount: number;
}

export function createEmptyCostAccumulator(): CostAccumulator {
  return {
    actualCostTotal: 0,
    actualCostCount: 0,
    estimatedCostTotal: 0,
    estimatedCostCount: 0,
    partialByokFeeTotal: 0,
    partialByokCount: 0,
  };
}

export function createEmptyUsageSummary(): ShiftUsageSummary {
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
    byStage: createNullMap<ShiftUsageStageSummary>(),
    costStatus: "unknown",
    knownCostUsd: null,
    estimatedCostUsd: null,
    hasPartialByokCost: false,
    dollarCapEnforced: false,
    costNote: "Exact provider cost data is unavailable; no hard dollar cap is enforced.",
  };
}

export function finalizeCost(usage: ShiftUsageSummary, acc: CostAccumulator): void {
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
  } else if (usage.calls > 0 && acc.estimatedCostCount === usage.calls) {
    usage.costStatus = "estimated";
    usage.costNote =
      "Only estimated cost values are available; no hard dollar cap is enforced.";
  } else {
    usage.costStatus = "partial";
    usage.costNote =
      "Estimated cost data was recorded for only a subset of model calls; no hard dollar cap is enforced.";
  }
}

function accumulateTokenCost(
  u: Record<string, unknown>,
  acc: CostAccumulator,
): void {
  const costUsd = asFiniteNonNegative(u.costUsd);
  const providerReportedCost = asFiniteNonNegative(u.providerReportedCost);
  if (costUsd !== null) {
    acc.actualCostTotal += costUsd;
    acc.actualCostCount++;
    return;
  }
  if (providerReportedCost === null) return;
  if (u.providerReportedByok === true) {
    acc.partialByokFeeTotal += providerReportedCost;
    acc.partialByokCount++;
  } else {
    acc.actualCostTotal += providerReportedCost;
    acc.actualCostCount++;
  }
}

function parseUsageRecord(
  parsed: Record<string, unknown>,
  usage: ShiftUsageSummary,
  acc: CostAccumulator,
): void {
  usage.calls++;
  const rawStage = typeof parsed.stage === "string" && parsed.stage.length > 0 ? parsed.stage : "analyze";
  const stage = isForbiddenKey(rawStage) ? "unknown" : rawStage;
  const stageBucket = hasOwnValue(usage.byStage, stage) ?? { calls: 0, failedCalls: 0, totalTokens: 0 };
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
  accumulateTokenCost(u, acc);
}

export function parseJobUsage(ctx: {
  jobDirectory: string;
  jobKey: string;
  warnings: string[];
  evidencePaths: string[];
}): { usage: ShiftUsageSummary; cost: CostAccumulator } {
  const usage = createEmptyUsageSummary();
  const cost = createEmptyCostAccumulator();
  const path = join(ctx.jobDirectory, "model-usage.jsonl");
  const scan = readJsonlRecords(
    path,
    MAX_JSON_FILE_BYTES,
    ctx.warnings,
    `jobs/${ctx.jobKey}/model-usage.jsonl`,
    (record) => parseUsageRecord(record, usage, cost),
  );
  if (scan.status === "ok") {
    ctx.evidencePaths.push(path);
    usage.skippedMalformedLines = scan.skippedMalformedLines;
    finalizeCost(usage, cost);
  }
  return { usage, cost };
}

export function mergeUsageInto(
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
    if (isForbiddenKey(stage)) continue;
    const existing = hasOwnValue(target.byStage, stage) ?? { calls: 0, failedCalls: 0, totalTokens: 0 };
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
