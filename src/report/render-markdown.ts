import type { ShiftJobSummary } from "./job-artifacts.js";
import type { ShiftSummary } from "./shift-report.js";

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

export function formatElapsed(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return `${parts.join(" ")} (${safeMs} ms)`;
}

function formatSuite(suite: { code: number | null; timedOut: boolean } | null): string {
  if (!suite) return "unavailable";
  return `exit ${suite.code === null ? "unavailable" : suite.code} (timeout: ${suite.timedOut ? "yes" : "no"})`;
}

function appendRepairLines(lines: string[], repair: NonNullable<ShiftJobSummary["repair"]>): void {
  const remote = repair.remoteChecks ? repair.remoteChecks.status : "unavailable";
  const winning = repair.winningAttempt !== null ? `, winning attempt: ${repair.winningAttempt}` : "";
  lines.push(
    `- Repair: **${safeText(repair.status)}** (local verification: **${safeText(repair.localVerification)}**, remote checks: **${remote}**, attempts: ${repair.attemptsCount}${winning}, auto-merge: false)`,
  );
  if (repair.patchSha256) lines.push(`  - Repair patch SHA-256: ${codeSpan(repair.patchSha256)}`);
  if (repair.reason) lines.push(`  - Repair note: ${safeText(repair.reason)}`);
}

function appendProposalLines(lines: string[], proposal: NonNullable<ShiftJobSummary["proposal"]>): void {
  const rcStatus = proposal.remoteChecks?.status ?? "unavailable";
  const readyText =
    proposal.ready === true ? "ready (human review required)" : "not verified ready";
  lines.push(
    `- Proposal: ${proposal.proposalBranch ? codeSpan(proposal.proposalBranch) : "unavailable"} — remote checks: **${rcStatus}**, ${readyText}, auto-merge: false`,
  );
  if (proposal.url) lines.push(`  - Proposal URL: ${codeSpan(proposal.url)}`);
  if (proposal.commitSha) lines.push(`  - Proposal commit: ${codeSpan(proposal.commitSha)}`);
  if (proposal.commentId !== null) lines.push(`  - Proposal comment: comment #${proposal.commentId}`);
  if (proposal.commentError) lines.push(`  - Proposal comment error: ${safeText(proposal.commentError)}`);
  if (proposal.blockerReason) lines.push(`  - Proposal blocker: ${safeText(proposal.blockerReason)}`);
}

function appendFindingsLines(lines: string[], findings: NonNullable<ShiftJobSummary["findings"]>): void {
  const counts = Object.entries(findings.byClassification)
    .map(([k, v]) => `${safeText(k)}=${v}`)
    .join(", ");
  lines.push(`- Findings: ${findings.total}${counts ? ` (${counts})` : ""}`);
  for (const item of findings.humanReviewItems) {
    lines.push(
      `  - Human review required: scenario ${safeText(item.scenarioId)} (**${safeText(item.classification)}**) — ${safeText(item.action)}`,
    );
  }
}

function appendStatusDetailLines(lines: string[], job: ShiftJobSummary): void {
  if (job.reason) lines.push(`- Status reason: ${safeText(job.reason)}`);
  if (job.blockedReport) lines.push(`- Blocked report: ${codeSpan(job.blockedReport)}`);
  if (job.publicationOutcome) lines.push(`- Publication outcome: **${safeText(job.publicationOutcome)}**`);
  if (job.publicationReason) lines.push(`- Publication reason: ${safeText(job.publicationReason)}`);
  if (job.supersededFrom) lines.push(`- Superseded from: **${safeText(job.supersededFrom)}**`);
  if (job.unclosedStartedStages.length > 0) {
    lines.push(`- Unclosed started stages (interrupted): ${job.unclosedStartedStages.map(safeText).join(", ")}`);
  }
  if (job.publicationReconciliation) {
    lines.push("- Publication reconciliation required: **yes**");
  }
}

export function renderJobMarkdown(job: ShiftJobSummary): string[] {
  const lines = [
    `### ${codeSpan(job.key)} — ${safeText(job.status)}`,
    `- PR: ${job.repository ? safeText(job.repository) : "unknown"}#${job.number ?? "?"} (base: ${codeSpan(job.baseSha ?? "unknown")}, head: ${codeSpan(job.headSha ?? "unknown")})`,
    `- Investigation ID: ${job.investigationId ? codeSpan(job.investigationId) : "unavailable"}`,
    `- Attempts: ${job.attempts.count} (resumed: ${job.attempts.resumedCount}; Omega run IDs: ${job.attempts.omegaRunIds.length ? job.attempts.omegaRunIds.map(codeSpan).join(", ") : "none"})`,
    `- CI / remote check state: **${job.ciOrGateState}**`,
    `- Quality gate state: **${job.qualityGateStatus}**`,
  ];
  appendStatusDetailLines(lines, job);
  if (job.prepare) {
    lines.push(
      `- Dependency preparation: **${safeText(job.prepare.status)}**${job.prepare.reason ? ` (${safeText(job.prepare.reason)})` : ""}`,
    );
  }
  if (job.scenarios) {
    lines.push(`- Scenarios: ${job.scenarios.selectedCount} selected, ${job.scenarios.omittedCount} omitted`);
  }
  if (job.existingSuites) {
    const generated =
      job.existingSuites.generatedOutcomesCount !== null
        ? `; generated outcomes: ${job.existingSuites.generatedOutcomesCount}`
        : "";
    lines.push(
      `- Existing Maven suites (local, separate from remote CI/quality gates): base ${formatSuite(job.existingSuites.base)}; candidate ${formatSuite(job.existingSuites.candidate)}${generated}`,
    );
  }
  if (job.findings) appendFindingsLines(lines, job.findings);
  if (job.publication.status !== "none") {
    const blocker = job.publication.blockerReason ? ` (${safeText(job.publication.blockerReason)})` : "";
    const comment = job.publication.id !== null ? ` — comment #${job.publication.id}` : "";
    lines.push(`- Publication: **${job.publication.status}**${blocker}${comment}`);
  }
  if (job.repair) appendRepairLines(lines, job.repair);
  if (job.proposal) appendProposalLines(lines, job.proposal);
  if (job.errors.count > 0) {
    lines.push(`- Errors: ${job.errors.count}`);
    for (const err of job.errors.summaries) {
      lines.push(`  - ${safeText(err)}`);
    }
  }
  if (job.evidencePaths.length > 0) {
    lines.push(`- Evidence paths: ${job.evidencePaths.map(codeSpan).join(", ")}`);
  }
  lines.push("");
  return lines;
}

export function renderMarkdown(summary: ShiftSummary): string {
  const lines = [
    "# Tenet Morning Shift Report",
    "",
    `- Repository: ${summary.repository ? safeText(summary.repository) : "unknown"}`,
    `- Shift start (UTC): ${summary.shiftStartUtc ?? "none recorded"}`,
    `- Shift end (UTC): ${summary.shiftEndUtc ?? "none recorded"}`,
    `- Elapsed unattended runtime: ${formatElapsed(summary.elapsedMs)}`,
    `- Events (from \`monitor-events.jsonl\`): ${summary.events.total} total (${summary.events.polling} polling, ${summary.events.activeWork} active work, ${summary.events.unknown} unknown, ${summary.events.skippedMalformedLines} malformed skipped)`,
    `- Active investigations started: ${summary.events.investigationsStarted}`,
    `- Interrupted state detected: **${summary.interrupted ? "yes" : "no"}**`,
  ];

  if (summary.activeKey) {
    lines.push(`- Active job key: ${codeSpan(summary.activeKey)}`);
  }
  if (summary.reconciliationError) {
    lines.push(`- Reconciliation error: ${safeText(summary.reconciliationError)}`);
  }
  if (summary.events.logTruncated) {
    lines.push(
      "",
      "> **Warning (event log truncated/oversized):** `monitor-events.jsonl` exceeded the read limit and could not be parsed. Shift idle-only status cannot be confirmed.",
    );
  } else if (summary.idleOnly) {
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
      lines.push(...renderJobMarkdown(job));
    }
  }

  lines.push(
    "## Model Usage and Cost",
    `- Calls: ${summary.usage.calls} (failed: ${summary.usage.failedCalls}, without usage: ${summary.usage.callsWithoutUsage})`,
    `- Tokens: input=${summary.usage.inputTokens}, output=${summary.usage.outputTokens}, reasoning=${summary.usage.reasoningTokens}, total=${summary.usage.totalTokens}`,
    `- Cost status: **${summary.usage.costStatus}**`,
    `- Known cost (USD): ${summary.usage.knownCostUsd === null ? "unknown" : summary.usage.knownCostUsd}`,
    `- Estimated cost (USD): ${summary.usage.estimatedCostUsd === null ? "unavailable" : summary.usage.estimatedCostUsd}`,
    `- Dollar cap enforced: **false** — ${safeText(summary.usage.costNote)}`,
  );

  if (summary.warnings.length > 0) {
    lines.push("", "## Warnings");
    for (const warning of summary.warnings) {
      lines.push(`- ${safeText(warning)}`);
    }
  }

  return lines.join("\n") + "\n";
}
