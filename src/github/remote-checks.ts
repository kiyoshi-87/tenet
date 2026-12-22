export type RemoteCheckStatus = "passed" | "pending" | "unavailable" | "failed";

export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
  appSlug?: string;
}

export interface CommitStatusEntry {
  context: string;
  state: string;
  description?: string;
}

export interface CheckRunResult {
  available: boolean;
  truncated?: boolean;
  reason?: string;
  items: CheckRunSummary[];
}

export interface CommitStatusResult {
  available: boolean;
  truncated?: boolean;
  reason?: string;
  overallState?: string;
  items: CommitStatusEntry[];
}

export interface EvaluateRemoteChecksInput {
  checkRuns: CheckRunResult | null | undefined;
  commitStatus: CommitStatusResult | null | undefined;
  requiredChecks: readonly string[];
  requiredQualityGate?: string;
}

export interface RemoteCheckEvaluation {
  status: RemoteCheckStatus;
  qualityGateStatus: RemoteCheckStatus;
  missingChecks: string[];
  failedChecks: string[];
  pendingChecks: string[];
  reasons: string[];
}

const FAILING_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "stale",
  "startup_failure",
  "skipped",
  "neutral",
]);

const STATUS_SEVERITY: Record<RemoteCheckStatus, number> = {
  passed: 0,
  pending: 1,
  unavailable: 2,
  failed: 3,
};

function worstStatus(a: RemoteCheckStatus, b: RemoteCheckStatus): RemoteCheckStatus {
  return STATUS_SEVERITY[a] >= STATUS_SEVERITY[b] ? a : b;
}

function isValidCheckRunResult(value: unknown): value is CheckRunResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.available !== "boolean" || !Array.isArray(record.items)) return false;
  return record.items.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const run = item as Record<string, unknown>;
    return (
      typeof run.name === "string" &&
      typeof run.status === "string" &&
      (run.conclusion === null || typeof run.conclusion === "string")
    );
  });
}

function isValidCommitStatusResult(value: unknown): value is CommitStatusResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.available !== "boolean" || !Array.isArray(record.items)) return false;
  return record.items.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const entry = item as Record<string, unknown>;
    return typeof entry.context === "string" && typeof entry.state === "string";
  });
}

function evaluateSingleTarget(
  name: string,
  checkRuns: readonly CheckRunSummary[],
  statuses: readonly CommitStatusEntry[],
  sourcesUnavailable: boolean,
): { status: RemoteCheckStatus; missing: boolean; reasons: string[] } {
  const matchingRuns = checkRuns.filter((run) => run.name === name);
  const matchingStatuses = statuses.filter((entry) => entry.context === name);
  if (matchingRuns.length === 0 && matchingStatuses.length === 0) {
    if (sourcesUnavailable) {
      return {
        status: "unavailable",
        missing: true,
        reasons: [`Required check "${name}" could not be verified because check data is unavailable`],
      };
    }
    return {
      status: "pending",
      missing: true,
      reasons: [`Required check "${name}" has not reported yet`],
    };
  }
  let status: RemoteCheckStatus = "passed";
  const reasons: string[] = [];
  for (const run of matchingRuns) {
    if (run.status !== "completed") {
      status = worstStatus(status, "pending");
      reasons.push(`Check run "${name}" is ${run.status}`);
    } else if (run.conclusion === null) {
      status = worstStatus(status, "pending");
      reasons.push(`Check run "${name}" has no conclusion yet`);
    } else if (run.conclusion === "success") {
      status = worstStatus(status, "passed");
    } else if (FAILING_CONCLUSIONS.has(run.conclusion)) {
      status = worstStatus(status, "failed");
      reasons.push(`Check run "${name}" concluded "${run.conclusion}" (required success)`);
    } else {
      status = worstStatus(status, "unavailable");
      reasons.push(`Check run "${name}" has unrecognized conclusion "${run.conclusion}"`);
    }
  }
  for (const entry of matchingStatuses) {
    if (entry.state === "success") {
      status = worstStatus(status, "passed");
    } else if (entry.state === "pending") {
      status = worstStatus(status, "pending");
      reasons.push(`Commit status "${name}" is pending`);
    } else if (entry.state === "failure" || entry.state === "error") {
      status = worstStatus(status, "failed");
      reasons.push(`Commit status "${name}" reported "${entry.state}"`);
    } else {
      status = worstStatus(status, "unavailable");
      reasons.push(`Commit status "${name}" has unrecognized state "${entry.state}"`);
    }
  }
  return { status, missing: false, reasons };
}

/**
 * Evaluate required remote checks and configured quality gate conservatively.
 * Missing configuration, unavailable/truncated API data, pending runs, or any
 * non-success conclusion never evaluate to "passed".
 */
export function evaluateRemoteChecks(input: EvaluateRemoteChecksInput): RemoteCheckEvaluation {
  const normalizedChecks: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.requiredChecks) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalizedChecks.push(trimmed);
    }
  }
  const normalizedGate = input.requiredQualityGate?.trim() || undefined;
  if (normalizedChecks.length === 0 && !normalizedGate) {
    return {
      status: "unavailable",
      qualityGateStatus: "unavailable",
      missingChecks: [],
      failedChecks: [],
      pendingChecks: [],
      reasons: ["No required remote checks or quality gate configured"],
    };
  }

  const reasons: string[] = [];
  let sourceUnavailable = false;
  let validRuns: CheckRunSummary[] = [];
  if (!isValidCheckRunResult(input.checkRuns)) {
    sourceUnavailable = true;
    reasons.push("Check runs data is unavailable or malformed");
  } else if (!input.checkRuns.available || input.checkRuns.truncated === true) {
    sourceUnavailable = true;
    reasons.push(input.checkRuns.reason ?? "Check runs data is unavailable or truncated");
  } else {
    validRuns = input.checkRuns.items;
  }

  let validStatuses: CommitStatusEntry[] = [];
  if (!isValidCommitStatusResult(input.commitStatus)) {
    sourceUnavailable = true;
    reasons.push("Commit status data is unavailable or malformed");
  } else if (!input.commitStatus.available || input.commitStatus.truncated === true) {
    sourceUnavailable = true;
    reasons.push(input.commitStatus.reason ?? "Commit status data is unavailable or truncated");
  } else {
    validStatuses = input.commitStatus.items;
  }

  const targets = [...normalizedChecks];
  if (normalizedGate && !seen.has(normalizedGate)) {
    targets.push(normalizedGate);
  }

  const missingChecks: string[] = [];
  const failedChecks: string[] = [];
  const pendingChecks: string[] = [];
  let qualityGateStatus: RemoteCheckStatus = "unavailable";
  let hasTargetUnavailable = false;

  for (const target of targets) {
    const evaluation = evaluateSingleTarget(target, validRuns, validStatuses, sourceUnavailable);
    if (target === normalizedGate) {
      qualityGateStatus = evaluation.status;
    }
    if (evaluation.missing) {
      missingChecks.push(target);
    } else if (evaluation.status === "failed") {
      failedChecks.push(target);
    } else if (evaluation.status === "pending") {
      pendingChecks.push(target);
    } else if (evaluation.status === "unavailable") {
      hasTargetUnavailable = true;
    }
    reasons.push(...evaluation.reasons);
  }

  let status: RemoteCheckStatus;
  if (failedChecks.length > 0) {
    status = "failed";
  } else if (sourceUnavailable || hasTargetUnavailable) {
    status = "unavailable";
  } else if (pendingChecks.length > 0 || missingChecks.length > 0) {
    status = "pending";
  } else {
    status = "passed";
  }

  return {
    status,
    qualityGateStatus,
    missingChecks,
    failedChecks,
    pendingChecks,
    reasons,
  };
}
