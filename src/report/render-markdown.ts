import type { MavenOutcome } from "../contracts/index.js";
import type { RemoteCheckStatus } from "../github/remote-checks.js";
import { hasOwnValue } from "./fs-safe.js";
import {
  cleanProse,
  conciseExcerpt,
  formatConfidence,
  formatDurationShort,
  formatElapsed,
  formatNumber,
  formatShiftWindow,
  pluralize,
} from "./format.js";
import type {
  ShiftFindingClassification,
  ShiftFindingDetail,
  ShiftJobSummary,
  ShiftLocalVerificationStatus,
  ShiftRepairStatus,
} from "./job-artifacts.js";
import type { ShiftActionItem, ShiftStatus, ShiftSummary } from "./shift-report.js";

export { formatElapsed };

const MAX_ALERTS = 2;

// ---------------------------------------------------------------------------
// Escaping & safe link helpers
// ---------------------------------------------------------------------------

export function safeText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\\`*_\[\]{}()#!|@~]/g, String.raw`\$&`)
    .replace(/[\r\n]+/g, " ");
}

export function codeSpan(value: string): string {
  const cleaned = value.replace(/[\r\n]+/g, " ");
  let maxRun = 0;
  let currentRun = 0;
  for (const ch of cleaned) {
    if (ch === "`") {
      currentRun++;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPadding =
    cleaned.startsWith("`") ||
    cleaned.endsWith("`") ||
    (cleaned.length > 0 && cleaned.startsWith(" ") && cleaned.endsWith(" ") && cleaned.trim().length > 0);
  return needsPadding ? `${fence} ${cleaned} ${fence}` : `${fence}${cleaned}${fence}`;
}

function tableCodeSpan(value: string): string {
  return codeSpan(value.replaceAll("|", "\\|"));
}

/**
 * Safely render untrusted prose while preserving legitimate inline code spans.
 * Plain segments are fully escaped; backticked spans become code spans (no raw HTML or links).
 */
export function renderProse(value: string): string {
  const cleaned = cleanProse(value);
  const out: string[] = [];
  let cursor = 0;
  while (cursor < cleaned.length) {
    const open = cleaned.indexOf("`", cursor);
    if (open < 0) {
      out.push(safeText(cleaned.slice(cursor)));
      break;
    }
    const close = cleaned.indexOf("`", open + 1);
    if (close < 0) {
      out.push(safeText(cleaned.slice(cursor)));
      break;
    }
    if (open > cursor) {
      out.push(safeText(cleaned.slice(cursor, open)));
    }
    const inner = cleaned.slice(open + 1, close);
    out.push(inner.length > 0 ? codeSpan(inner) : "");
    cursor = close + 1;
  }
  return out.join("");
}

function safeLinkUrl(url: string | null): string | null {
  if (!url) return null;
  if (!url.startsWith("https://github.com/")) return null;
  if (/[\s()<>]/.test(url)) return null;
  return url;
}

function mdLink(label: string, url: string | null): string {
  const safe = safeLinkUrl(url);
  return safe ? `[${label}](${safe})` : label;
}

function mdFileLink(label: string, relPath: string): string {
  if (/[\s()<>]/.test(relPath)) return `${label} (${codeSpan(relPath)})`;
  return `[${label}](${relPath})`;
}

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "unknown";
}

function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

function prShortLabel(job: ShiftJobSummary): string {
  return job.number !== null ? `#${job.number}` : shortSha(job.key);
}

function prDisplayLabel(job: ShiftJobSummary): string {
  return job.number !== null ? `PR #${job.number}` : shortSha(job.key);
}

function jobIdentifier(job: ShiftJobSummary): string {
  if (job.repository && job.number !== null) return `${job.repository}#${job.number}`;
  if (job.number !== null) return `PR #${job.number}`;
  return job.key;
}

// ---------------------------------------------------------------------------
// Semantic status indicators (always paired with descriptive text)
// ---------------------------------------------------------------------------

function dot(tone: "green" | "yellow" | "red" | "white", label: string): string {
  const glyph =
    tone === "green" ? "🟢" : tone === "yellow" ? "🟡" : tone === "red" ? "🔴" : "⚪";
  return `${glyph} ${label}`;
}

function boldBadgeLabel(badge: string): string {
  const space = badge.indexOf(" ");
  if (space < 0) return badge;
  const label = badge.slice(space + 1).trimStart();
  return label ? `${badge.slice(0, space)} **${label}**` : badge;
}

function shiftStatusBadge(status: ShiftStatus): string {
  switch (status) {
    case "completed":
      return dot("green", "**Completed**");
    case "partially_completed":
      return dot("yellow", "**Partially completed**");
    case "failed":
      return dot("red", "**Failed**");
    case "interrupted":
      return dot("red", "**Interrupted**");
    case "idle":
      return dot("white", "**Idle**");
  }
}

function jobStatusBadge(status: ShiftJobSummary["status"]): string {
  switch (status) {
    case "completed":
      return dot("green", "Completed");
    case "blocked":
      return dot("red", "Blocked");
    case "running":
      return dot("yellow", "Running");
    case "ready_to_publish":
      return dot("yellow", "Ready to publish");
    case "publishing":
      return dot("yellow", "Publishing");
    case "superseded":
      return dot("white", "Superseded");
    case "queued":
      return dot("white", "Queued");
    case "unknown":
      return dot("white", "Unknown");
  }
}

function checkStatusBadge(status: RemoteCheckStatus | ShiftLocalVerificationStatus): string {
  switch (status) {
    case "passed":
      return dot("green", "Passed");
    case "pending":
      return dot("yellow", "Pending");
    case "failed":
      return dot("red", "Failed");
    case "unavailable":
      return dot("white", "Unavailable");
  }
}

function mavenOutcomeBadge(outcome: MavenOutcome | null | undefined): string {
  switch (outcome) {
    case "passed":
      return dot("green", "Passed");
    case "test_failure":
      return dot("red", "Failed");
    case "incompatible_test":
      return dot("white", "Incompatible");
    case "build_failure":
      return dot("red", "Build failure");
    case "infrastructure_error":
      return dot("red", "Infra error");
    case "missing_report":
      return dot("white", "Missing report");
    case "invalid_report":
      return dot("white", "Invalid report");
    default:
      return dot("white", "Unavailable");
  }
}

function suiteOutcomeBadge(
  suite: { code: number | null; timedOut: boolean } | null | undefined,
): string {
  if (!suite) return dot("white", "Unavailable");
  if (suite.timedOut) return dot("red", "Timed out");
  if (suite.code === 0) return dot("green", "Passed");
  if (suite.code !== null) return dot("red", "Failed");
  return dot("white", "Unavailable");
}

function classificationLabel(classification: ShiftFindingClassification): string {
  switch (classification) {
    case "confirmed_regression":
      return "Confirmed regression";
    case "build_failure":
      return "Build failure";
    case "infrastructure_failure":
      return "Infrastructure failure";
    case "ambiguous":
      return "Ambiguous";
    case "flaky":
      return "Flaky";
    case "no_regression":
      return "No regression";
    case "expected_change":
      return "Expected change";
    case "incompatible_test":
      return "Incompatible test";
    case "preexisting_or_invalid":
      return "Pre-existing / invalid";
    case "unknown":
      return "Unknown";
  }
}

function classificationBadge(classification: ShiftFindingClassification): string {
  switch (classification) {
    case "confirmed_regression":
    case "build_failure":
    case "infrastructure_failure":
      return dot("red", classificationLabel(classification));
    case "ambiguous":
    case "flaky":
      return dot("yellow", classificationLabel(classification));
    case "no_regression":
      return dot("green", classificationLabel(classification));
    default:
      return dot("white", classificationLabel(classification));
  }
}

function repairStatusBadge(status: ShiftRepairStatus): string {
  switch (status) {
    case "verified_locally":
      return dot("green", "Verified locally");
    case "failed":
      return dot("red", "Failed");
    case "unauthorized":
      return dot("white", "Unauthorized");
    case "unknown":
      return dot("white", "Unknown");
  }
}

// ---------------------------------------------------------------------------
// Failure grouping & humanization (conservative; never merges unrelated errors)
// ---------------------------------------------------------------------------

interface ErrorClassification {
  groupKey: string;
  title: string;
  description: string;
  steps: string[];
}

function extractErrorCode(causeSummary: string | null): string | null {
  if (!causeSummary) return null;
  const match = /\(([A-Z][A-Z0-9_]+)\)\s*$/.exec(causeSummary);
  return match?.[1] ?? null;
}

function classifyBlockedFailure(job: ShiftJobSummary): ErrorClassification {
  const stage = job.blockedDetail?.stage ?? "unknown";
  const errSummary = job.blockedDetail?.errorSummary ?? "";
  const causeSummary = job.blockedDetail?.causeSummary ?? "";
  const code = extractErrorCode(causeSummary);
  const combined = `${errSummary} ${causeSummary}`;

  if (code === "UND_ERR_CONNECT_TIMEOUT" && /api\.github\.com/i.test(combined)) {
    const timeoutMatch = /timeout:\s*(\d+)ms/i.exec(causeSummary);
    const timeoutText = timeoutMatch?.[1]
      ? ` after ${Math.round(Number(timeoutMatch[1]) / 1000)} seconds`
      : "";
    return {
      groupKey: `github-connect-timeout::${stage}`,
      title: "GitHub API connectivity timeout",
      description: `Tenet could not collect the required pull request information because connections to \`api.github.com\` timed out${timeoutText}.`,
      steps: [
        "Confirm GitHub API connectivity.",
        "Reconcile interrupted processes and containers.",
        "Retry the affected investigations.",
      ],
    };
  }
  if (code && (code === "ECONNRESET" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT")) {
    return {
      groupKey: `network-code::${code}::${stage}`,
      title: `Network failure (${code})`,
      description: `The \`${stage}\` stage failed with structured network error \`${code}\`.`,
      steps: [
        "Verify outbound connectivity to the target endpoint.",
        `Reconcile the interrupted \`${stage}\` stage.`,
        "Retry the affected investigations.",
      ],
    };
  }
  if (/missing_dependency|dependency/i.test(job.blockedReport ?? "") || /dependency/i.test(errSummary)) {
    return {
      groupKey: `missing-dependency::${stage}`,
      title: "Missing offline dependency",
      description: "Offline Maven dependency preparation failed for this revision.",
      steps: [
        "Verify the trusted offline Maven seed and pinned container image cover this revision.",
        "Retry after updating the dependency seed.",
      ],
    };
  }
  // Conservative fallback: do NOT group unrelated generic errors like bare "fetch failed".
  return {
    groupKey: `unique::${job.key}`,
    title: job.blockedDetail?.stage
      ? `Blocked during ${job.blockedDetail.stage}`
      : "Blocked investigation",
    description: errSummary || job.reason || "Investigation stopped before completion.",
    steps: [job.blockedDetail?.nextStep ?? "Inspect retained job logs and reconcile state before retrying."],
  };
}

interface BlockedGroup {
  classification: ErrorClassification;
  jobs: ShiftJobSummary[];
}

function groupBlockedJobs(jobs: readonly ShiftJobSummary[]): BlockedGroup[] {
  const byKey = new Map<string, BlockedGroup>();
  for (const job of jobs) {
    const classification = classifyBlockedFailure(job);
    const existing = byKey.get(classification.groupKey);
    if (existing) existing.jobs.push(job);
    else byKey.set(classification.groupKey, { classification, jobs: [job] });
  }
  return [...byKey.values()].sort((a, b) => {
    if (b.jobs.length !== a.jobs.length) return b.jobs.length - a.jobs.length;
    return a.classification.title.localeCompare(b.classification.title, "en");
  });
}

// ---------------------------------------------------------------------------
// Section 1 & 2: Header & Executive Overview
// ---------------------------------------------------------------------------

function renderHeaderAndOverview(summary: ShiftSummary): string[] {
  const o = summary.overview;
  const repoLabel = summary.repository ? safeText(summary.repository) : "unknown repository";
  const windowText = formatShiftWindow(
    summary.shiftStartUtc,
    summary.shiftEndUtc,
    summary.metadata.timeZone,
  );
  const duration = formatDurationShort(summary.elapsedMs);
  const headers = [
    "Investigated",
    "Completed",
    "Blocked",
    "Regressions",
    "Verified repairs",
    "Proposals ready",
  ];
  const values = [
    `**${formatNumber(o.investigationsTotal)}**`,
    o.completed > 0 ? dot("green", formatNumber(o.completed)) : "0",
    o.blocked > 0 ? dot("red", formatNumber(o.blocked)) : "0",
    o.confirmedRegressions > 0 ? dot("red", formatNumber(o.confirmedRegressions)) : "0",
    o.locallyVerifiedRepairs > 0 ? dot("green", formatNumber(o.locallyVerifiedRepairs)) : "0",
    o.proposalsReady > 0 ? dot("green", formatNumber(o.proposalsReady)) : "0",
  ];
  if (o.ambiguousFindings > 0) {
    headers.push("Ambiguous");
    values.push(dot("yellow", formatNumber(o.ambiguousFindings)));
  }
  if (o.superseded > 0) {
    headers.push("Superseded");
    values.push(formatNumber(o.superseded));
  }
  if (o.inProgress > 0) {
    headers.push("In progress");
    values.push(dot("yellow", formatNumber(o.inProgress)));
  }

  return [
    "# Tenet · Morning Report",
    "",
    `${shiftStatusBadge(o.status)} · ${codeSpan(repoLabel)}`,
    "",
    `${windowText} · ${duration}`,
    "",
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => ":---:").join(" | ")} |`,
    `| ${values.join(" | ")} |`,
  ];
}

// ---------------------------------------------------------------------------
// Section 3: Executive alerts (max 2, natural language, evidence-backed)
// ---------------------------------------------------------------------------

function buildAlerts(summary: ShiftSummary): string[] {
  const alerts: string[] = [];
  const o = summary.overview;

  if (summary.events.logTruncated) {
    alerts.push(
      "> [!WARNING]\n> The monitor event log exceeded the read limit and could not be fully parsed. Polling totals and idle status cannot be confirmed.",
    );
  } else if (summary.idleOnly) {
    alerts.push(
      "> [!NOTE]\n> No eligible pull requests were investigated during this shift. Idle monitoring is not claimed as proof of regression coverage.",
    );
  } else if (o.status === "interrupted") {
    const detail = summary.reconciliationError
      ? ` Reconciliation failed: ${safeText(summary.reconciliationError)}.`
      : " Unreconciled state remains from the last run.";
    alerts.push(`> [!CAUTION]\n> This shift stopped in an interrupted state.${detail}`);
  } else if (o.confirmedRegressions > 0) {
    const regJobs = summary.jobs.filter(
      (job) => (hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 0) > 0,
    );
    const prNames = regJobs.map((j) => `**${prDisplayLabel(j)}**`).join(", ");
    const existingPassed =
      regJobs.length > 0 &&
      regJobs.every(
        (j) =>
          j.verification.local.existingSuitesBase === "passed" &&
          j.verification.local.existingSuitesCandidate === "passed",
      );
    const missedClause = existingPassed ? " that existing tests missed" : "";
    const regPhrase = pluralize(o.confirmedRegressions, "confirmed regression");
    const repairSentence =
      o.locallyVerifiedRepairs > 0
        ? o.proposalsPublished > 0
          ? o.proposalsReady === o.proposalsPublished
            ? " A verified repair proposal is ready for manual review."
            : " A repair was generated, verified locally and published to a separate branch. Remote verification remains incomplete."
          : " A repair was generated and verified locally, but has not been published."
        : " Review the findings before merging.";
    alerts.push(
      `> [!IMPORTANT]\n> Tenet discovered ${regPhrase} in ${prNames}${missedClause}.${repairSentence}`,
    );
  } else if (o.status === "failed") {
    alerts.push(
      `> [!CAUTION]\n> None of the ${pluralize(o.blocked, "investigation")} completed. The repository was not verified for regressions during this shift.`,
    );
  } else if (o.status === "completed" && o.ambiguousFindings === 0 && o.blocked === 0) {
    alerts.push(
      `> [!NOTE]\n> All ${pluralize(o.completed, "investigation")} completed with no confirmed regressions observed.`,
    );
  }

  if (alerts.length < MAX_ALERTS && o.blocked > 0 && o.status !== "failed") {
    const blockedJobs = summary.jobs.filter((job) => job.status === "blocked");
    const groups = groupBlockedJobs(blockedJobs);
    const singleGroup = groups.length === 1 ? groups[0] : undefined;
    const subject =
      o.blocked === 1
        ? "One investigation was blocked"
        : `${formatNumber(o.blocked)} investigations were blocked`;
    const causeClause =
      singleGroup && singleGroup.classification.title === "GitHub API connectivity timeout"
        ? " by GitHub API connectivity timeouts"
        : "";
    const tail =
      o.blocked === 1
        ? "It requires reconciliation before retrying."
        : o.blocked === 2
          ? "Both require reconciliation before retrying."
          : "All require reconciliation before retrying.";
    alerts.push(`> [!WARNING]\n> ${subject}${causeClause}. ${tail}`);
  }

  return alerts.slice(0, MAX_ALERTS);
}

// ---------------------------------------------------------------------------
// Section 4: Action Required (concise prioritized table, grouped causes)
// ---------------------------------------------------------------------------

function priorityBadge(priority: ShiftActionItem["priority"]): string {
  if (priority === "high") return dot("red", "High");
  if (priority === "medium") return dot("yellow", "Medium");
  return dot("white", "Low");
}

function actionLabel(kind: ShiftActionItem["kind"]): string {
  switch (kind) {
    case "review_proposal":
      return "Review proposed repair";
    case "review_regression":
      return "Review regression";
    case "human_review":
      return "Review intent";
    case "retry_blocked":
      return "Reconcile and retry";
    case "reconcile_interrupted":
      return "Reconcile interrupted run";
    case "resolve_publication":
      return "Resolve publication";
  }
}

interface GroupedActionRow {
  priority: ShiftActionItem["priority"];
  action: string;
  reason: string;
  prLinks: string[];
  sortKey: string;
}

function buildActionRows(summary: ShiftSummary): { rows: GroupedActionRow[]; hasProposal: boolean } {
  const rank = { high: 0, medium: 1, low: 2 } as const;
  const jobsBySubject = new Map<string, ShiftJobSummary>();
  for (const job of summary.jobs) {
    jobsBySubject.set(jobIdentifier(job), job);
  }

  const hasProposal = summary.actionsRequired.some((item) => item.kind === "review_proposal");
  const groups = new Map<string, GroupedActionRow>();

  for (const item of summary.actionsRequired) {
    const job = jobsBySubject.get(item.subject);
    // Always link to the actual PR here (never label a proposal URL as the original PR URL).
    const prText = job ? mdLink(prShortLabel(job), job.links.prUrl) : mdLink(item.subject, null);

    let reason: string;
    if (item.kind === "retry_blocked" && job) {
      const cls = classifyBlockedFailure(job);
      reason = cls.title;
    } else if (item.kind === "review_proposal" && job?.proposal) {
      const rc = job.proposal.remoteChecks?.status ?? "unavailable";
      const regCount = hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 0;
      const rcPhrase =
        rc === "pending"
          ? "remote checks pending"
          : rc === "failed"
            ? "remote checks failed"
            : rc === "passed" && job.proposal.ready === true
              ? "remote checks passed"
              : "remote checks unavailable";
      reason = regCount > 0 ? `Confirmed regression, ${rcPhrase}` : `Proposal published, ${rcPhrase}`;
    } else if (item.kind === "review_regression" && job) {
      const count = hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 1;
      reason = pluralize(count, "confirmed regression");
    } else if (item.kind === "human_review" && job) {
      const count = hasOwnValue(job.findings?.byClassification, "ambiguous") ?? 1;
      reason = `${pluralize(count, "ambiguous finding")} need intent review`;
    } else if (item.kind === "resolve_publication") {
      reason = job?.proposal?.blockerReason
        ? `Proposal blocked: ${conciseExcerpt(job.proposal.blockerReason, 80)}`
        : "Publication blocked";
    } else {
      reason = "Reconciliation required";
    }

    const action = actionLabel(item.kind);
    const groupKey = `${item.priority}::${action}::${reason}`;
    const existing = groups.get(groupKey);
    if (existing) {
      if (!existing.prLinks.includes(prText)) existing.prLinks.push(prText);
    } else {
      groups.set(groupKey, {
        priority: item.priority,
        action,
        reason,
        prLinks: [prText],
        sortKey: item.subject,
      });
    }
  }

  const rows = [...groups.values()].sort((a, b) => {
    const p = rank[a.priority] - rank[b.priority];
    if (p !== 0) return p;
    return a.sortKey.localeCompare(b.sortKey, "en");
  });
  return { rows, hasProposal };
}

function renderActionSection(summary: ShiftSummary): string[] {
  const { rows, hasProposal } = buildActionRows(summary);
  if (rows.length === 0) {
    return ["## Action Required", "", "No human action is required for this shift."];
  }
  const lines = [
    "## Action Required",
    "",
    "| Priority | Pull request | Action | Reason |",
    "| :--- | :--- | :--- | :--- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${priorityBadge(row.priority)} | ${row.prLinks.join(", ")} | ${safeText(row.action)} | ${safeText(row.reason)} |`,
    );
  }
  if (hasProposal) {
    lines.push("", "*All proposals require manual approval. Auto-merge is disabled.*");
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Section 5: Investigation Summary (consolidated table, ordered deterministically)
// ---------------------------------------------------------------------------

function summaryFindingCell(job: ShiftJobSummary): string {
  if (job.status === "blocked" || !job.findings) return "—";
  const reg = hasOwnValue(job.findings.byClassification, "confirmed_regression") ?? 0;
  const amb = hasOwnValue(job.findings.byClassification, "ambiguous") ?? 0;
  if (reg > 0) return dot("red", pluralize(reg, "regression"));
  if (amb > 0) return dot("yellow", pluralize(amb, "ambiguous"));
  if (job.findings.total === 0) return "None";
  return `${formatNumber(job.findings.total)} reviewed`;
}

function summaryRepairCell(job: ShiftJobSummary): string {
  if (!job.repair) return "—";
  return repairStatusBadge(job.repair.status);
}

function summaryRemoteCell(job: ShiftJobSummary): string {
  if (job.status === "blocked") return "—";
  if (job.proposal?.remoteChecks) {
    return checkStatusBadge(job.proposal.remoteChecks.status);
  }
  if (job.repair) return dot("white", "Unavailable");
  return "—";
}

function investigationSortRank(job: ShiftJobSummary): number {
  const reg = hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 0;
  const amb = hasOwnValue(job.findings?.byClassification, "ambiguous") ?? 0;
  if (job.status === "completed" && reg > 0) return 0;
  if (job.status === "completed" && amb > 0) return 1;
  if (job.status === "blocked" || job.interrupted) return 2;
  if (job.status === "completed") return 3;
  if (job.status === "superseded") return 4;
  return 5;
}

function renderInvestigationSummary(jobs: readonly ShiftJobSummary[]): string[] {
  const ordered = [...jobs].sort((a, b) => {
    const r = investigationSortRank(a) - investigationSortRank(b);
    if (r !== 0) return r;
    const repo = (a.repository ?? "").localeCompare(b.repository ?? "", "en");
    if (repo !== 0) return repo;
    return (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER);
  });

  const lines = [
    "## Investigation Summary",
    "",
    "| Pull request | Investigation | Findings | Repair | Remote verification |",
    "| :--- | :--- | :--- | :--- | :--- |",
  ];
  for (const job of ordered) {
    const prLink = mdLink(prShortLabel(job), job.links.prUrl);
    const title = job.prTitle ? ` · ${safeText(conciseExcerpt(job.prTitle, 48))}` : "";
    lines.push(
      `| ${prLink}${title} | ${jobStatusBadge(job.status)} | ${summaryFindingCell(job)} | ${summaryRepairCell(job)} | ${summaryRemoteCell(job)} |`,
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Section 6: Findings & Repairs (with 3-way behavioral verification matrix)
// ---------------------------------------------------------------------------

function renderBehavioralMatrix(job: ShiftJobSummary): string[] {
  const hasRepair = job.repair !== null;
  const threeWay = job.repair?.threeWayProof ?? null;
  const lines: string[] = ["#### Behavioral verification", ""];

  if (hasRepair) {
    lines.push(
      "| Test | Base | Candidate | Repair |",
      "| :--- | :---: | :---: | :---: |",
    );
    const repairSuiteCell = job.repair?.existingSuite
      ? job.repair.existingSuite.passed
        ? dot("green", "Passed")
        : dot("red", "Failed")
      : dot("white", "Not run");
    lines.push(
      `| Existing test suite | ${suiteOutcomeBadge(job.existingSuites?.base)} | ${suiteOutcomeBadge(job.existingSuites?.candidate)} | ${repairSuiteCell} |`,
    );
    if (job.findingDetails.length === 1 && job.findingDetails[0]?.differential) {
      const diff = job.findingDetails[0].differential;
      const repCell = threeWay
        ? mavenOutcomeBadge(threeWay.repairedCandidate)
        : dot("white", "Not run");
      lines.push(
        `| Generated regression test | ${mavenOutcomeBadge(diff.base)} | ${mavenOutcomeBadge(diff.candidate)} | ${repCell} |`,
      );
      if (diff.rerunMatched === true) {
        const sig = diff.failureSignature
          ? ` · Failure signature ${codeSpan(diff.failureSignature.slice(0, 12))}`
          : "";
        lines.push("", `**Regression reproduced consistently**${sig}`);
      }
    } else if (job.findingDetails.length > 1) {
      for (const f of job.findingDetails) {
        if (!f.differential) continue;
        lines.push(
          `| ${tableCodeSpan(f.scenarioId)} | ${mavenOutcomeBadge(f.differential.base)} | ${mavenOutcomeBadge(f.differential.candidate)} | ${threeWay ? dot("white", "Per-finding N/A") : dot("white", "Not run")} |`,
        );
      }
    }
  } else {
    lines.push(
      "| Test | Base | Candidate |",
      "| :--- | :---: | :---: |",
      `| Existing test suite | ${suiteOutcomeBadge(job.existingSuites?.base)} | ${suiteOutcomeBadge(job.existingSuites?.candidate)} |`,
    );
    for (const f of job.findingDetails) {
      if (!f.differential) continue;
      const label =
        job.findingDetails.length === 1
          ? "Generated test"
          : tableCodeSpan(f.scenarioId);
      lines.push(
        `| ${label} | ${mavenOutcomeBadge(f.differential.base)} | ${mavenOutcomeBadge(f.differential.candidate)} |`,
      );
    }
  }
  return lines;
}

function renderMergeReadiness(job: ShiftJobSummary): string[] {
  const rows: string[] = [];
  const r = job.repair;
  const p = job.proposal;

  if (r) {
    rows.push(
      `| Differential proof | ${
        r.threeWayProof
          ? r.threeWayProof.passed
            ? dot("green", "Passed")
            : dot("red", "Failed")
          : dot("white", "Not run")
      } | ${
        r.threeWayProof
          ? r.threeWayProof.signatureMatched === true
            ? "Three-way verification"
            : "Signature not matched"
          : "No three-way proof recorded"
      } |`,
    );
    rows.push(
      `| Existing repair suite | ${
        r.existingSuite
          ? r.existingSuite.passed
            ? dot("green", "Passed")
            : dot("red", "Failed")
          : dot("white", "Unavailable")
      } | ${
        r.existingSuite
          ? `${pluralize(r.existingSuite.testCount ?? 0, "test")}, ${pluralize(r.existingSuite.failureCount ?? 0, "failure")}`
          : "Not recorded"
      } |`,
    );
    if (r.reviewerRecommendation) {
      const conf = formatConfidence(r.reviewerConfidence);
      rows.push(
        `| Agent review | ${
          r.reviewerRecommendation === "approve"
            ? dot("green", "Approved")
            : dot("red", "Rejected")
        } | ${conf ?? "Agent recommendation"} |`,
      );
    }
  }

  if (p?.remoteChecks) {
    const rc = p.remoteChecks;
    const details =
      rc.missingChecks.length > 0
        ? `Awaiting ${rc.missingChecks.map((c) => tableCodeSpan(c)).join(", ")}`
        : rc.failedChecks.length > 0
          ? `Failed: ${rc.failedChecks.map((c) => tableCodeSpan(c)).join(", ")}`
          : rc.pendingChecks.length > 0
            ? `In progress: ${rc.pendingChecks.map((c) => tableCodeSpan(c)).join(", ")}`
            : rc.reasons.length > 0
              ? safeText(rc.reasons[0] ?? "")
              : rc.status === "passed"
                ? "All required checks passed"
                : "Not reported";
    rows.push(`| Proposal branch CI | ${checkStatusBadge(rc.status)} | ${details} |`);
  } else if (r) {
    rows.push(`| Proposal branch CI | ${dot("white", "Unavailable")} | Proposal not published |`);
  }

  const sonarStatus = job.verification.sonarQube.status;
  const sonarDetail =
    sonarStatus === "unavailable"
      ? "No gate reported"
      : job.verification.sonarQube.reason
        ? safeText(job.verification.sonarQube.reason)
        : sonarStatus === "passed"
          ? "Quality gate passed"
          : sonarStatus === "pending"
            ? "Awaiting analysis"
            : "Quality gate failed";
  rows.push(`| SonarQube quality gate | ${checkStatusBadge(sonarStatus)} | ${sonarDetail} |`);

  const lines = [
    "#### Merge readiness",
    "",
    "| Check | Result | Details |",
    "| :--- | :--- | :--- |",
    ...rows,
  ];

  if (p && p.ready === true && p.remoteChecks?.status === "passed") {
    lines.push("", "> [!NOTE]\n> **Ready for manual review.** All configured checks passed; human approval is required before merging.");
  } else if (p || r) {
    const remoteState = p?.remoteChecks?.status ?? "unavailable";
    const message =
      remoteState === "failed"
        ? "**Not ready to merge.** Proposal branch checks failed; resolve failures before manual review."
        : remoteState === "pending"
          ? "**Not ready to merge.** Complete the required remote checks before manually merging the proposal."
          : "**Not ready to merge.** Verification is incomplete; remote checks and quality gate have not passed.";
    lines.push("", `> [!CAUTION]\n> ${message}`);
  }
  return lines;
}

function collectReadableArtifacts(job: ShiftJobSummary): string[] {
  const mapping: Array<[string, string]> = [
    ["investigation", "Investigation evidence"],
    ["repairSummary", "Repair summary"],
    ["patch", "Patch diff"],
    ["proposalReceipt", "Proposal receipt"],
    ["proposalBlocker", "Proposal blocker"],
    ["publicationReceipt", "Publication receipt"],
    ["publicationBlocker", "Publication blocker"],
    ["errors", "Error logs"],
    ["identity", "Identity"],
  ];
  const links: string[] = [];
  for (const [key, label] of mapping) {
    const rel = hasOwnValue(job.relativeEvidencePaths, key);
    if (rel) links.push(mdFileLink(label, rel));
  }
  return links;
}

function renderFindingSection(job: ShiftJobSummary): string[] {
  const prHeader = mdLink(prShortLabel(job), job.links.prUrl);
  const titlePart = job.prTitle ? ` · ${safeText(job.prTitle)}` : "";
  const lines: string[] = [`### ${prHeader}${titlePart}`];

  const primary = job.findingDetails[0];
  if (primary) {
    const conf = formatConfidence(primary.confidence);
    const meta = [
      boldBadgeLabel(classificationBadge(primary.classification)),
      ...(conf ? [conf] : []),
      `${codeSpan(shortSha(job.baseSha))} → ${codeSpan(shortSha(job.headSha))}`,
    ].join(" · ");
    lines.push("", meta);

    if (primary.rootCause) {
      lines.push("", "#### What went wrong?", "", renderProse(conciseExcerpt(primary.rootCause, 360)));
      if (
        job.verification.local.existingSuitesBase === "passed" &&
        job.verification.local.existingSuitesCandidate === "passed" &&
        primary.classification === "confirmed_regression"
      ) {
        lines.push(
          "",
          "The existing test suite passed on both revisions. Tenet identified the regression through a generated differential test.",
        );
      }
    }

    const detailRows: string[] = [];
    if (primary.codeLocations.length > 0) {
      detailRows.push(
        `| Affected file | ${primary.codeLocations.map((loc) => tableCodeSpan(basename(loc))).join(", ")} |`,
      );
    }
    if (primary.minimalInput) {
      detailRows.push(`| Affected inputs | ${renderProse(primary.minimalInput)} |`);
    }
    if (primary.differential) {
      detailRows.push(
        `| Observed result | Base ${mavenOutcomeBadge(primary.differential.base)}, candidate ${mavenOutcomeBadge(primary.differential.candidate)} |`,
      );
    }
    const issueRefs = Object.keys(job.links.issueUrls);
    if (issueRefs.length > 0) {
      const refLinks = issueRefs.map((num) => mdLink(`Issue #${num}`, hasOwnValue(job.links.issueUrls, num) ?? null));
      detailRows.push(`| Requirement | ${refLinks.join(", ")} |`);
    }
    if (detailRows.length > 0) {
      lines.push("", "| Property | Details |", "| :--- | :--- |", ...detailRows);
    }
  } else {
    lines.push("", `${codeSpan(shortSha(job.baseSha))} → ${codeSpan(shortSha(job.headSha))}`);
  }

  // Additional findings when multiple exist for one PR.
  for (const extra of job.findingDetails.slice(1)) {
    const conf = formatConfidence(extra.confidence);
    lines.push(
      "",
      `- ${classificationBadge(extra.classification)} (${codeSpan(extra.scenarioId)}${conf ? ` · ${conf}` : ""})${
        extra.rootCause ? ` — ${renderProse(conciseExcerpt(extra.rootCause, 240))}` : ""
      }`,
    );
  }

  // Behavioral verification matrix (base / candidate / repair).
  if (job.existingSuites || job.findingDetails.some((f) => f.differential)) {
    lines.push("", ...renderBehavioralMatrix(job));
  }

  // Proposed repair subsection.
  if (job.repair || job.proposal) {
    lines.push("", "#### Proposed repair", "");
    if (job.repair) {
      const r = job.repair;
      const attemptText = pluralize(r.attemptsCount, "attempt");
      const reviewerText = r.reviewerRecommendation
        ? ` · Agent reviewer ${r.reviewerRecommendation === "approve" ? "approved" : "rejected"}${
            formatConfidence(r.reviewerConfidence) ? ` (${formatConfidence(r.reviewerConfidence)})` : ""
          }`
        : "";
      lines.push(`${boldBadgeLabel(repairStatusBadge(r.status))} · ${attemptText}${reviewerText}`);
      if (r.reason) lines.push("", renderProse(r.reason));
    }
    const actionLinks: string[] = [];
    if (job.links.proposalUrl) actionLinks.push(mdLink("View repair branch", job.links.proposalUrl));
    const patchRel = hasOwnValue(job.relativeEvidencePaths, "patch");
    if (patchRel) actionLinks.push(mdFileLink("View patch", patchRel));
    if (job.links.commentUrl) actionLinks.push(mdLink("View PR comment", job.links.commentUrl));
    if (actionLinks.length > 0) lines.push("", actionLinks.join(" · "));
    if (job.proposal?.commentError) {
      lines.push("", `Comment error: ${renderProse(job.proposal.commentError)}`);
    }
    if (job.proposal?.blockerReason) {
      lines.push("", `Proposal blocker: ${renderProse(job.proposal.blockerReason)}`);
    }
  }

  // Merge readiness & remote verification table.
  if (job.repair || job.proposal) {
    lines.push("", ...renderMergeReadiness(job));
  }

  // Collapsible technical evidence & diagnostics.
  const techLines: string[] = [];
  if (job.investigationId) techLines.push(`- **Investigation ID:** ${codeSpan(job.investigationId)}`);
  if (job.baseSha || job.headSha) {
    techLines.push(`- **Commits:** base ${codeSpan(job.baseSha ?? "unknown")} · head ${codeSpan(job.headSha ?? "unknown")}`);
  }
  if (job.scenarios) {
    techLines.push(`- **Scenarios:** ${job.scenarios.selectedCount} selected, ${job.scenarios.omittedCount} omitted`);
  }
  if (job.prepare) {
    techLines.push(`- **Environment prep:** ${safeText(job.prepare.status)}${job.prepare.reason ? ` (${safeText(job.prepare.reason)})` : ""}`);
  }
  for (const f of job.findingDetails) {
    techLines.push(`- **Scenario:** ${codeSpan(f.scenarioId)}`);
    if (f.testPath) techLines.push(`  - Generated test: ${codeSpan(f.testPath)}`);
    if (f.codeLocations.length > 0) {
      techLines.push(`  - Code locations: ${f.codeLocations.map((l) => codeSpan(l)).join(", ")}`);
    }
    if (f.differential?.failureSignature) {
      techLines.push(`  - Failure signature: ${codeSpan(f.differential.failureSignature)}`);
    }
    for (const q of f.supportingEvidence.slice(0, 2)) {
      techLines.push(`  - Quote (${codeSpan(q.evidenceRef)}): ${renderProse(q.quote)}`);
    }
  }
  if (job.repair?.patchSha256) {
    techLines.push(`- **Patch SHA-256:** ${codeSpan(job.repair.patchSha256)}`);
  }
  if (job.proposal?.proposalBranch) {
    techLines.push(`- **Proposal branch:** ${codeSpan(job.proposal.proposalBranch)}`);
  }
  if (job.proposal?.commitSha) {
    techLines.push(`- **Proposal commit:** ${codeSpan(job.proposal.commitSha)}`);
  }
  if (job.verification.remoteCi.prHeadAtCollect) {
    const prHead = job.verification.remoteCi.prHeadAtCollect;
    const obs = prHead.observedChecks.map((c) => `${codeSpan(c.name)} (${safeText(c.status)}${c.conclusion ? `/${safeText(c.conclusion)}` : ""})`).join(", ");
    techLines.push(`- **Original PR head CI (at collect, ${codeSpan(shortSha(prHead.headSha))}):** ${safeText(prHead.status)}${obs ? ` — ${obs}` : ""}`);
  }
  const artifacts = collectReadableArtifacts(job);
  if (artifacts.length > 0) {
    techLines.push(`- **Artifacts:** ${artifacts.join(" · ")}`);
  }

  if (techLines.length > 0) {
    lines.push(
      "",
      "<details>",
      "<summary><strong>Evidence, implementation details and artifacts</strong></summary>",
      "",
      ...techLines,
      "",
      "</details>",
    );
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Section 7: Blocked Investigations (conservatively grouped by cause)
// ---------------------------------------------------------------------------

function renderBlockedSection(jobs: readonly ShiftJobSummary[]): string[] {
  const groups = groupBlockedJobs(jobs);
  const lines = ["## Blocked Investigations"];

  for (const group of groups) {
    const affectedText = pluralize(group.jobs.length, "affected investigation");
    lines.push(
      "",
      `${dot("red", `**${safeText(group.classification.title)}**`)} · ${affectedText}`,
      "",
      renderProse(group.classification.description),
      "",
      "| Pull request | Revision | Failed stage | Recovery |",
      "| :--- | :--- | :--- | :--- |",
    );
    for (const job of group.jobs) {
      const pr = mdLink(prShortLabel(job), job.links.prUrl);
      const rev = tableCodeSpan(shortSha(job.headSha));
      const stage = job.blockedDetail?.stage ? tableCodeSpan(job.blockedDetail.stage) : "—";
      const recovery = job.unclosedStartedStages.length > 0 || job.publicationReconciliation
        ? "Reconciliation required"
        : "Retry after fix";
      lines.push(`| ${pr} | ${rev} | ${stage} | ${recovery} |`);
    }
    lines.push("", "**Next steps**", "");
    for (const step of group.classification.steps) {
      lines.push(`- [ ] ${renderProse(step)}`);
    }

    const diagLines: string[] = [];
    for (const job of group.jobs) {
      diagLines.push(`**${codeSpan(jobIdentifier(job))}**`);
      if (job.blockedDetail?.errorSummary) {
        const raw = job.blockedDetail.causeSummary
          ? `${job.blockedDetail.errorSummary}\n${job.blockedDetail.causeSummary}`
          : job.blockedDetail.errorSummary;
        diagLines.push("```text", raw.replaceAll("```", "` ` `"), "```");
      }
      if (job.reason && job.reason !== job.blockedDetail?.errorSummary) {
        diagLines.push(`- Status reason: ${safeText(job.reason)}`);
      }
      if (job.blockedReport) diagLines.push(`- Blocked report: ${codeSpan(job.blockedReport)}`);
      if (job.publicationOutcome) diagLines.push(`- Publication outcome: ${safeText(job.publicationOutcome)}`);
      if (job.publicationReason) diagLines.push(`- Publication reason: ${safeText(job.publicationReason)}`);
      if (job.publication.blockerReason) diagLines.push(`- Publication blocker: ${safeText(job.publication.blockerReason)}`);
      if (job.proposal?.blockerReason) diagLines.push(`- Proposal blocker: ${safeText(job.proposal.blockerReason)}`);
      if (job.unclosedStartedStages.length > 0) {
        diagLines.push(`- Unclosed stages: ${job.unclosedStartedStages.map(codeSpan).join(", ")}`);
      }
      const artifacts = collectReadableArtifacts(job);
      if (artifacts.length > 0) diagLines.push(`- Artifacts: ${artifacts.join(" · ")}`);
      diagLines.push("");
    }

    lines.push(
      "",
      "<details>",
      "<summary>Diagnostic details</summary>",
      "",
      ...diagLines,
      "</details>",
    );
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Section 8: Operational Health (explicit polling semantics, separate from shift status)
// ---------------------------------------------------------------------------

function deriveOperationalHealth(summary: ShiftSummary): {
  badge: string;
  note: string;
} {
  const r = summary.recovery;
  if (summary.events.logTruncated || summary.reconciliationError || r.reconciliationFailures > 0) {
    return { badge: dot("red", "**Unhealthy**"), note: "Event log truncation or reconciliation failure occurred." };
  }
  if (
    r.pollFailuresTotal > 0 ||
    r.unclosedStartedStages > 0 ||
    r.jobsNeedingPublicationReconciliation > 0 ||
    summary.events.skippedMalformedLines > 0
  ) {
    const shutdown = summary.activeKey
      ? "Monitor still has an active worker."
      : "Monitor exited cleanly with no active workers.";
    return { badge: dot("yellow", "**Degraded**"), note: shutdown };
  }
  return { badge: dot("green", "**Healthy**"), note: "No polling or reconciliation issues recorded." };
}

function renderOperationalHealth(summary: ShiftSummary): string[] {
  const r = summary.recovery;
  const u = summary.usage;
  const health = deriveOperationalHealth(summary);
  const costNote =
    u.costStatus === "unknown"
      ? "*Provider cost unavailable.*"
      : u.costStatus === "actual" && u.knownCostUsd !== null
        ? `*Provider cost: $${u.knownCostUsd.toFixed(4)}.*`
        : u.costStatus === "estimated" && u.estimatedCostUsd !== null
          ? `*Estimated provider cost: ~$${u.estimatedCostUsd.toFixed(4)}.*`
          : "*Provider cost partially available.*";

  const stageUsage = Object.entries(u.byStage)
    .sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([stage, bucket]) => `${codeSpan(stage)}: ${formatNumber(bucket.totalTokens)}`)
    .join(", ");
  const guardSkipped = summary.skippedEntries.filter((e) => e.reason === "guard_file").length;

  return [
    "## Operational Health",
    "",
    `${health.badge} · ${health.note}`,
    "",
    "| Monitoring | Count | Agent usage | Count |",
    "| :--- | ---: | :--- | ---: |",
    `| Successful polls | ${formatNumber(summary.events.polls)} | Model calls | ${formatNumber(u.calls)} |`,
    `| Failed polls | ${formatNumber(summary.events.pollFailures)} | Input tokens | ${formatNumber(u.inputTokens)} |`,
    `| Recovered polls | ${formatNumber(r.pollFailuresRecovered)} | Output tokens | ${formatNumber(u.outputTokens)} |`,
    `| Resumed jobs | ${formatNumber(r.jobsWithResumedAttempts)} | Reasoning tokens | ${formatNumber(u.reasoningTokens)} |`,
    `| Unclosed stages | ${formatNumber(r.unclosedStartedStages)} | Total tokens | ${formatNumber(u.totalTokens)} |`,
    "",
    costNote,
    "",
    "<details>",
    "<summary>Operational details</summary>",
    "",
    `- **Elapsed (exact):** ${formatElapsed(summary.elapsedMs)}`,
    `- **Poll attempts:** ${formatNumber(summary.events.polling)} total (${formatNumber(summary.events.polls)} succeeded, ${formatNumber(summary.events.pollFailures)} failed; ${formatNumber(r.pollFailuresUnrecovered)} unrecovered)`,
    `- **Events:** ${formatNumber(summary.events.total)} total (${formatNumber(summary.events.activeWork)} active work, ${formatNumber(summary.events.unknown)} unknown, ${formatNumber(summary.events.skippedMalformedLines)} malformed skipped)`,
    `- **Recovery:** ${pluralize(r.resumedAttempts, "resumed attempt")} across ${pluralize(r.jobsWithResumedAttempts, "job")}; ${pluralize(r.jobsNeedingPublicationReconciliation, "job")} needing publication reconciliation; ${pluralize(r.reconciliationFailures, "reconciliation failure")}`,
    `- **Per-stage tokens:** ${stageUsage || "none recorded"}`,
    `- **Cost accounting:** ${safeText(u.costStatus)} (known USD: ${u.knownCostUsd === null ? "unavailable" : `$${u.knownCostUsd}`}, estimated USD: ${u.estimatedCostUsd === null ? "unavailable" : `$${u.estimatedCostUsd}`}, dollar cap enforced: ${codeSpan("false")})`,
    ...(guardSkipped > 0
      ? [`- **Internal exclusions:** ${pluralize(guardSkipped, "guard file")} (${codeSpan(".tenet-guard")})`]
      : []),
    ...(summary.warnings.length > 0
      ? ["- **Warnings:**", ...summary.warnings.map((w) => `  - ${safeText(w)}`)]
      : []),
    "",
    "</details>",
  ];
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function renderMarkdown(summary: ShiftSummary): string {
  const topBlocks: string[][] = [renderHeaderAndOverview(summary)];
  const alerts = buildAlerts(summary);
  if (alerts.length > 0) topBlocks.push(alerts);

  const sections: string[][] = [[topBlocks.map((b) => b.join("\n")).join("\n\n")]];

  sections.push(renderActionSection(summary));

  if (summary.jobs.length > 0) {
    sections.push(renderInvestigationSummary(summary.jobs));
  }

  const actionableCompleted = summary.jobs.filter((job) => {
    if (job.status !== "completed") return false;
    const reg = hasOwnValue(job.findings?.byClassification, "confirmed_regression") ?? 0;
    const amb = hasOwnValue(job.findings?.byClassification, "ambiguous") ?? 0;
    return reg > 0 || amb > 0 || job.repair !== null || job.proposal !== null;
  });
  const cleanCompleted = summary.jobs.filter(
    (job) => job.status === "completed" && !actionableCompleted.includes(job),
  );
  const blockedJobs = summary.jobs.filter((job) => job.status === "blocked");
  const otherJobs = summary.jobs.filter(
    (job) => job.status !== "completed" && job.status !== "blocked",
  );

  if (actionableCompleted.length > 0 || cleanCompleted.length > 0) {
    const frLines = ["## Findings & Repairs"];
    for (const job of actionableCompleted) {
      frLines.push("", ...renderFindingSection(job));
    }
    if (cleanCompleted.length > 0) {
      const label =
        cleanCompleted.length === 1
          ? "1 completed investigation with no actionable findings"
          : `${formatNumber(cleanCompleted.length)} completed investigations with no actionable findings`;
      frLines.push("", "<details>", `<summary>${label}</summary>`, "");
      for (const job of cleanCompleted) {
        frLines.push(...renderFindingSection(job), "");
      }
      frLines.push("</details>");
    }
    sections.push(frLines);
  }

  if (blockedJobs.length > 0) {
    sections.push(renderBlockedSection(blockedJobs));
  }

  if (otherJobs.length > 0) {
    const otherLines = ["## Other Investigations"];
    for (const job of otherJobs) {
      otherLines.push("", `### ${mdLink(prShortLabel(job), job.links.prUrl)} — ${safeText(job.status)}`);
      otherLines.push(`${jobStatusBadge(job.status)} · ${codeSpan(shortSha(job.baseSha))} → ${codeSpan(shortSha(job.headSha))}`);
      if (job.supersededFrom) otherLines.push(`- **Superseded from:** ${codeSpan(job.supersededFrom)}`);
      if (job.reason) otherLines.push(`- **Reason:** ${safeText(job.reason)}`);
      if (job.publicationOutcome) otherLines.push(`- **Publication outcome:** ${safeText(job.publicationOutcome)}`);
      if (job.publicationReason) otherLines.push(`- **Publication reason:** ${safeText(job.publicationReason)}`);
      if (job.blockedReport) otherLines.push(`- **Blocked report:** ${codeSpan(job.blockedReport)}`);
      if (job.unclosedStartedStages.length > 0) {
        otherLines.push(`- **Unclosed stages:** ${job.unclosedStartedStages.map(codeSpan).join(", ")}`);
      }
      if (job.publicationReconciliation) {
        otherLines.push(`- **Publication reconciliation required:** ${dot("yellow", "Yes")}`);
      }
      if (job.repair || job.proposal) {
        otherLines.push("", ...renderMergeReadiness(job));
      }
      const artifacts = collectReadableArtifacts(job);
      if (artifacts.length > 0) otherLines.push("", `Artifacts: ${artifacts.join(" · ")}`);
    }
    sections.push(otherLines);
  }

  sections.push(renderOperationalHealth(summary));

  const footerLinks = [mdFileLink("Structured report", "./shift-summary.json")];
  if (summary.relativeEventLogPath) {
    footerLinks.push(mdFileLink("Event logs", summary.relativeEventLogPath));
  }
  const footer = [
    "*Generated by Tenet · Autonomous overnight regression investigation*",
    "",
    footerLinks.join(" · "),
  ];

  const body = sections.map((block) => block.join("\n")).join("\n\n---\n\n");
  return `${body}\n\n---\n\n${footer.join("\n")}\n`;
}
