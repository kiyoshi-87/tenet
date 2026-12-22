import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { MavenOutcome } from "../contracts/index.js";
import {
  acquireFlock,
  durableWrite,
  isSameRegularFile,
  SHA1_HEX_PATTERN,
  SHA256_HEX_PATTERN,
  syncDirectory,
} from "../storage/fs.js";
import { redactSecrets } from "../diagnostics/failure.js";
import { FINDING_CLASSIFICATIONS, isValidExecutionPair, type Finding } from "../investigation/investigator.js";
import { isTenetProposalBranch } from "./proposal-api.js";
import type { RemoteCheckEvaluation } from "./remote-checks.js";

export interface RepairProposalReport {
  proposalBranch: string;
  commitSha: string;
  patchSha256: string;
  url: string;
  localVerification: "passed";
  remoteChecks: RemoteCheckEvaluation;
  autoMerge: false;
  contributorBranchModified: false;
}

interface ReportIdentity {
  repository: string;
  number: number;
  baseSha: string;
  headSha: string;
  investigationId: string;
  issueNumbers: number[];
  issueReferencesTruncated: boolean;
  image: string;
}
export interface ReportInput extends ReportIdentity {
  suiteBase: { code: number | null; timedOut: boolean };
  suiteCandidate: { code: number | null; timedOut: boolean };
  findings?: Finding[];
  repairProposal?: RepairProposalReport;
  outcomes: Array<{
    path: string;
    sha256: string;
    base: MavenOutcome;
    candidate: MavenOutcome;
    scenarioId?: string;
    citedIssueNumbers?: number[];
    citesPrBody?: boolean;
  }>;
}
export interface BlockedReportInput extends ReportIdentity {
  status: "blocked";
  reason:
    | "missing_dependency"
    | "infrastructure_error"
    | "validation_failed"
    | "preparation_error"
    | "worker_failure"
    | "stage_timeout"
    | "investigation_timeout";
}
type AnyReportInput = ReportInput | BlockedReportInput;
export interface PublicationLineage {
  attemptId?: string;
  omegaRunId?: string;
}
export interface CommentApi {
  actor(): Promise<number>;
  current(): Promise<{
    state: string;
    draft: boolean;
    baseSha: string;
    headSha: string;
  }>;
  comments(): Promise<Array<{ id: number; authorId: number; body: string }>>;
  create(body: string): Promise<{ id: number }>;
  update(id: number, body: string): Promise<{ id: number }>;
}
const outcomes = new Set<MavenOutcome>([
  "passed",
  "test_failure",
  "incompatible_test",
  "build_failure",
  "infrastructure_error",
  "missing_report",
  "invalid_report",
]);

const REMOTE_CHECK_STATUSES = new Set(["passed", "pending", "unavailable", "failed"]);

function isValidProposalUrl(
  url: string,
  repository: string,
  baseSha: string,
  headSha: string,
  proposalBranch: string,
): boolean {
  const allowed = [
    `https://github.com/${repository}/tree/${proposalBranch}`,
    `https://github.com/${repository}/compare/${baseSha}...${proposalBranch}`,
    `https://github.com/${repository}/compare/${headSha}...${proposalBranch}`,
  ];
  return allowed.includes(url);
}

function validateRepairProposal(
  proposal: RepairProposalReport,
  input: ReportInput,
): void {
  if (
    !proposal ||
    !isTenetProposalBranch(proposal.proposalBranch) ||
    proposal.proposalBranch.startsWith("refs/heads/") ||
    !SHA1_HEX_PATTERN.test(proposal.commitSha) ||
    !SHA256_HEX_PATTERN.test(proposal.patchSha256) ||
    !isValidProposalUrl(
      proposal.url,
      input.repository,
      input.baseSha,
      input.headSha,
      proposal.proposalBranch,
    ) ||
    proposal.localVerification !== "passed" ||
    proposal.autoMerge !== false ||
    proposal.contributorBranchModified !== false ||
    !proposal.remoteChecks ||
    !REMOTE_CHECK_STATUSES.has(proposal.remoteChecks.status) ||
    !REMOTE_CHECK_STATUSES.has(proposal.remoteChecks.qualityGateStatus) ||
    !Array.isArray(proposal.remoteChecks.missingChecks) ||
    proposal.remoteChecks.missingChecks.some((item) => typeof item !== "string") ||
    !Array.isArray(proposal.remoteChecks.failedChecks) ||
    proposal.remoteChecks.failedChecks.some((item) => typeof item !== "string") ||
    !Array.isArray(proposal.remoteChecks.pendingChecks) ||
    proposal.remoteChecks.pendingChecks.some((item) => typeof item !== "string") ||
    !Array.isArray(proposal.remoteChecks.reasons) ||
    proposal.remoteChecks.reasons.some((item) => typeof item !== "string")
  ) {
    throw new Error("Invalid repair proposal report");
  }
}

function renderRepairProposalLines(
  proposal: RepairProposalReport,
  safe: (value: string) => string,
): string[] {
  const rc = proposal.remoteChecks;
  let statusLine: string;
  if (rc.status === "passed") {
    statusLine =
      "- Remote checks: **passed** (all required checks and configured quality gate passed; human review is required before merging).";
  } else if (rc.status === "pending") {
    statusLine =
      "- Remote checks: **pending** — pending remote checks / not verified ready.";
  } else if (rc.status === "failed") {
    statusLine = "- Remote checks: **failed** — not verified ready.";
  } else {
    statusLine =
      "- Remote checks: **unavailable** — not verified ready (missing or unavailable checks are not passes).";
  }
  const lines = [
    "",
    "### Repair proposal",
    `- Proposal branch: \`${proposal.proposalBranch}\` ([view proposal](${proposal.url}))`,
    `- Proposal commit: \`${proposal.commitSha}\`; patch SHA-256: \`${proposal.patchSha256}\``,
    `- Local verification: **${proposal.localVerification}**; quality gate: **${rc.qualityGateStatus}**`,
    statusLine,
    "- Contributor branch was not modified; auto-merge is disabled.",
  ];
  if (rc.missingChecks.length > 0) {
    lines.push(`- Missing checks: ${rc.missingChecks.map(safe).join(", ")}`);
  }
  if (rc.failedChecks.length > 0) {
    lines.push(`- Failed checks: ${rc.failedChecks.map(safe).join(", ")}`);
  }
  if (rc.pendingChecks.length > 0) {
    lines.push(`- Pending checks: ${rc.pendingChecks.map(safe).join(", ")}`);
  }
  if (rc.reasons.length > 0) {
    lines.push(`- Check details: ${rc.reasons.map(safe).join("; ")}`);
  }
  return lines;
}

export function renderReport(input: AnyReportInput): string {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
    !Number.isSafeInteger(input.number) ||
    input.number < 1 ||
    !SHA1_HEX_PATTERN.test(input.baseSha) ||
    !SHA1_HEX_PATTERN.test(input.headSha) ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(input.investigationId)
  )
    throw new Error("Invalid report identity");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*@sha256:[a-f0-9]{64}$/.test(input.image))
    throw new Error("Invalid execution image");
  if (
    !Array.isArray(input.issueNumbers) ||
    input.issueNumbers.length > 10 ||
    input.issueNumbers.some((id) => !Number.isSafeInteger(id) || id < 1) ||
    typeof input.issueReferencesTruncated !== "boolean"
  )
    throw new Error("Invalid intent references");
  const marker = createHash("sha256")
    .update(
      JSON.stringify([
        input.repository,
        input.number,
        input.baseSha,
        input.headSha,
        input.investigationId,
      ]),
    )
    .digest("hex");
  if ("status" in input) {
    if (
      input.status !== "blocked" ||
      ![
        "missing_dependency",
        "infrastructure_error",
        "validation_failed",
        "preparation_error",
        "worker_failure",
        "stage_timeout",
        "investigation_timeout",
      ].includes(input.reason)
    )
      throw new Error("Invalid blocked reason");
    return [
      `<!-- tenet-investigation:${marker} -->`,
      "## Tenet investigation — blocked",
      `Pinned base: \`${input.baseSha}\`  `,
      `Pinned PR head: \`${input.headSha}\``,
      "",
      ...(["worker_failure", "stage_timeout", "investigation_timeout"].includes(input.reason)
        ? [`Investigation stopped: **${input.reason === "worker_failure" ? "worker failed" : input.reason === "stage_timeout" ? "stage timeout" : "investigation timeout"}**.`, "The investigation is incomplete; this is not a regression finding. Review the retained local evidence and failure details before deciding how to proceed."]
        : [`Dependency preparation outcome: **${input.reason}**.`, "No generated tests were run. This is not a regression finding; the investigation needs a prepared offline Maven cache and a successful validation of both revisions before it can continue."]),
      "",
      ["worker_failure", "stage_timeout", "investigation_timeout"].includes(input.reason)
        ? "Review the retained investigation artifacts and logs with the operator before retrying the pinned revisions."
        : "Reproduction: use the pinned revisions and the same restricted offline Maven/JDK image and dependency cache. Contact the operator for local preparation evidence and configuration.",
    ].join("\n");
  }
  if (!Array.isArray(input.outcomes) || input.outcomes.length > 20)
    throw new Error("Invalid generated-test outcomes");
  for (const suite of [input.suiteBase, input.suiteCandidate]) {
    if (
      typeof suite.timedOut !== "boolean" ||
      !(suite.code === null || Number.isSafeInteger(suite.code))
    )
      throw new Error("Invalid suite outcome");
  }
  for (const outcome of input.outcomes) {
    if (
      !/^src\/test\/java\/(?:[A-Za-z_$][\w$]*\/)*[A-Za-z_$][\w$]*\.java$/.test(
        outcome.path,
      ) ||
      !SHA256_HEX_PATTERN.test(outcome.sha256) ||
      !outcomes.has(outcome.base) ||
      !outcomes.has(outcome.candidate) ||
      (outcome.scenarioId !== undefined &&
        !/^[A-Za-z0-9_-]{1,64}$/.test(outcome.scenarioId)) ||
      (outcome.citesPrBody !== undefined &&
        typeof outcome.citesPrBody !== "boolean") ||
      (outcome.citedIssueNumbers !== undefined &&
        (!Array.isArray(outcome.citedIssueNumbers) ||
          outcome.citedIssueNumbers.some(
            (id) => !input.issueNumbers.includes(id),
          )))
    )
      throw new Error("Invalid generated-test outcome");
  }
  if (
    input.findings !== undefined &&
    (!Array.isArray(input.findings) ||
      input.findings.length !== input.outcomes.length ||
      input.findings.some(
        (finding) =>
          !finding ||
          !FINDING_CLASSIFICATIONS.includes(finding.classification) ||
          !input.outcomes.some(
            (outcome) =>
              outcome.path === finding.path &&
              outcome.scenarioId === finding.scenarioId,
          ) ||
          typeof finding.rootCause !== "string" ||
          typeof finding.minimalInput !== "string" ||
          typeof finding.action !== "string" ||
          typeof finding.confidence !== "number" ||
          !Number.isFinite(finding.confidence) ||
          finding.confidence < 0 ||
          finding.confidence > 1 ||
          !Array.isArray(finding.codeLocations) ||
          !Array.isArray(finding.supportingEvidence) ||
          !Array.isArray(finding.contradictingEvidence) ||
          !isValidExecutionPair(finding.outcome) ||
          (finding.outcome.rerun !== undefined &&
            !isValidExecutionPair(finding.outcome.rerun)),
      ))
  )
    throw new Error("Invalid investigation findings");
  if (input.repairProposal !== undefined) {
    validateRepairProposal(input.repairProposal, input);
  }
  const safe = (value: string) => redactSecrets(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\`*_\[\]{}()#!|@]/g, "\\$&").replace(/[\r\n]+/g, " ");
  const suite = (value: ReportInput["suiteBase"]) =>
    `exit ${value.code === null ? "unavailable" : value.code}; timeout ${value.timedOut ? "yes" : "no"}`;
  return [
    `<!-- tenet-investigation:${marker} -->`,
    input.findings
      ? "## Tenet investigation — classified findings"
      : "## Tenet investigation — preliminary evidence",
    `Pinned base: \`${input.baseSha}\`  `,
    `Pinned PR head: \`${input.headSha}\``,
    "",
    "### Linked issues",
    ...(input.issueNumbers.length
      ? input.issueNumbers.map(
          (id) =>
            `- Linked issue #${id} was accessible; its relevance to intent has not been established.`,
        )
      : ["- No accessible linked issue evidence was collected."]),
    ...(input.issueReferencesTruncated
      ? [
          "- Additional linked issue references were not collected because the limit was reached.",
        ]
      : []),
    "",
    "### Existing Maven suites",
    `- Base: ${suite(input.suiteBase)}`,
    `- Integrated candidate: ${suite(input.suiteCandidate)}`,
    "",
    "### Generated tests",
    ...(input.outcomes.length
      ? input.outcomes.map((entry) => {
          const refs = [
            ...(entry.citesPrBody ? ["PR description"] : []),
            ...(entry.citedIssueNumbers ?? []).map((id) => `issue #${id}`),
          ];
          const scenario = entry.scenarioId
            ? `; scenario \`${entry.scenarioId}\``
            : "";
          const evidence = refs.length
            ? `analyst cited ${refs.join(", ")}; relevance is unverified`
            : "no validated intent reference";
          return `- \`${entry.path}\` (SHA-256 \`${entry.sha256}\`): base **${entry.base}**; candidate **${entry.candidate}**${scenario}; ${evidence}.`;
        })
      : ["- No generated-test results available."]),
    "",
    ...(input.findings ? [
      "### Investigation findings",
      ...input.findings.flatMap((finding) => [
        `- Scenario ${safe(finding.scenarioId)}: **${finding.classification}**; confidence ${finding.confidence}.`,
        `  - Minimal input: ${safe(finding.minimalInput)}. Root-cause assessment: ${safe(finding.rootCause)}.`,
        `  - Suggested action: ${safe(finding.action)}.`,
        ...(finding.outcome.failureSummary ? [`  - Candidate failure: ${safe(finding.outcome.failureSummary)}.`] : []),
        `  - Code locations (model assessment, not independently verified): ${finding.codeLocations.length ? finding.codeLocations.map(safe).join(", ") : "not identified"}.`,
        ...finding.supportingEvidence.map((item) => `  - Supporting intent (${safe(item.evidenceRef)}): “${safe(item.quote)}” — ${safe(item.relevance)}.`),
        ...finding.contradictingEvidence.map((item) => `  - Contradicting intent (${safe(item.evidenceRef)}): “${safe(item.quote)}” — ${safe(item.relevance)}.`),
        ...(finding.outcome.rerun ? [`  - Confirmation rerun: base **${finding.outcome.rerun.base}**; candidate **${finding.outcome.rerun.candidate}**.`] : ["  - No confirmation rerun recorded."]),
      ]),
      "Intent relevance and root cause are model assessments; review the cited evidence. Deterministic gates require matching reruns and relevant explicit intent before confirmation.",
    ] : ["These are preliminary execution outcomes, not confirmed regressions. A passing result does not establish full coverage; failing or incompatible tests require investigation and intent evidence. The existing suites and generated tests were run separately."]),
    "Passing selected tests does not prove that no regressions exist. Existing suites and generated tests were run separately.",
    ...(input.repairProposal ? renderRepairProposalLines(input.repairProposal, safe) : []),
    "",
    "### Reproduction",
    `Use the pinned revisions above, integrate the head into the base, and inject the identical frozen tests identified by their SHA-256 hashes. In separate restricted containers using \`${input.image}\` and the prepared read-only Maven cache mounted at \`/cache\`, run \`mvn --offline --batch-mode -Dmaven.repo.local=/cache test\` for each revision. Contact the operator for the frozen test bytes and retained local evidence.`,
  ].join("\n");
}

const PUBLICATION_LOCK_TAG = "tenet-publication-guarded-lock-v1\n";

type PublicationIntent = {
  marker?: unknown;
  authorId?: unknown;
  investigationId?: unknown;
  digest?: unknown;
  phase?: unknown;
  targetId?: unknown;
  expectedBase?: unknown;
  expectedHead?: unknown;
};

type RemoteComment = { id: number; authorId: number; body: string };

function acquirePublicationLock(directory: string): {
  ownsLock(): boolean;
  requireLock(): void;
  release(): void;
} {
  const lockPath = join(directory, "publication.lock");
  // The guard is never unlinked: all new publishers lock the same inode. flock
  // locks the inherited open file description, which remains held by this
  // process after the helper exits and is released by the kernel on death.
  // Old publishers know only publication.lock, so keep that lock as well.
  const guardPath = join(directory, "publication.guard");
  let guard: number | undefined;
  let fd: number | undefined;
  try {
    guard = openSync(guardPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    if (!isSameRegularFile(guard, guardPath)) throw new Error("Publication guard ownership uncertain");
    acquireFlock(guard, "Publication locked or guard unavailable; manual reconciliation required");
    if (!isSameRegularFile(guard, guardPath)) throw new Error("Publication guard ownership uncertain");
    fsyncSync(guard);
    syncDirectory(directory);
    if (existsSync(lockPath)) {
      // A legacy or partially written lock cannot be attributed to this
      // protocol and must never be reclaimed automatically.
      const old = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!isSameRegularFile(old, lockPath) || fstatSync(old).size !== Buffer.byteLength(PUBLICATION_LOCK_TAG) || readFileSync(old, "utf8") !== PUBLICATION_LOCK_TAG)
          throw new Error("Publication locked; manual reconciliation required");
        unlinkSync(lockPath);
      } finally { closeSync(old); }
    }
    fd = openSync(lockPath, "wx", 0o600);
    writeFileSync(fd, PUBLICATION_LOCK_TAG);
    fsyncSync(fd);
    syncDirectory(directory);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (guard !== undefined) closeSync(guard);
    throw error;
  }
  const lockFd = fd;
  const guardFd = guard;
  const ownsLock = () => {
    try {
      return isSameRegularFile(lockFd, lockPath) && isSameRegularFile(guardFd, guardPath);
    } catch { return false; }
  };
  return {
    ownsLock,
    requireLock() {
      if (!ownsLock()) throw new Error("Publication lock ownership lost; manual reconciliation required");
    },
    release() {
      try {
        if (ownsLock()) unlinkSync(lockPath);
      } finally { closeSync(lockFd); closeSync(guardFd); }
    },
  };
}

function readPublicationIntent(
  intentPath: string,
  marker: string,
  authorId: number,
  input: AnyReportInput,
): { previous?: PublicationIntent; legacyIntent: boolean } {
  if (!existsSync(intentPath)) return { legacyIntent: false };
  const previous = JSON.parse(readFileSync(intentPath, "utf8")) as PublicationIntent;
  if (
    !previous ||
    previous.marker !== marker ||
    previous.authorId !== authorId ||
    (previous.investigationId !== undefined && previous.investigationId !== input.investigationId)
  )
    throw new Error("Publication identity mismatch");
  // The old format was written before every remote operation, so it is
  // indistinguishable from an in-flight write even when a receipt exists.
  const legacyIntent = previous.phase === undefined && previous.targetId === undefined;
  if (
    typeof previous.digest !== "string" ||
    !SHA256_HEX_PATTERN.test(previous.digest) ||
    previous.expectedBase !== input.baseSha ||
    previous.expectedHead !== input.headSha ||
    (!legacyIntent &&
      ((previous.phase !== "ready" && previous.phase !== "pending") ||
        !(previous.targetId === null || (Number.isSafeInteger(previous.targetId) && (previous.targetId as number) > 0))))
  )
    throw new Error("Unrecognized publication intent; manual reconciliation required");
  return { previous, legacyIntent };
}

function reconcileExistingComment(
  comments: RemoteComment[],
  marker: string,
  authorId: number,
  previous: PublicationIntent | undefined,
  legacyIntent: boolean,
): { existing?: RemoteComment; resolvedPending: boolean } {
  if (
    !Array.isArray(comments) ||
    comments.some(
      (comment) =>
        !comment ||
        !Number.isSafeInteger(comment.id) ||
        comment.id < 1 ||
        !Number.isSafeInteger(comment.authorId) ||
        comment.authorId < 1 ||
        typeof comment.body !== "string",
    )
  )
    throw new Error("Invalid remote comment state");
  const matches = comments.filter(
    (comment) =>
      comment.authorId === authorId &&
      comment.body.split("\n", 1)[0] === marker,
  );
  if (matches.length > 1)
    throw new Error("Duplicate report comments require manual reconciliation");
  const existing = matches[0];
  if (
    previous?.phase === "ready" &&
    previous.targetId !== null &&
    (!existing ||
      existing.id !== previous.targetId ||
      createHash("sha256").update(existing.body).digest("hex") !== previous.digest)
  )
    throw new Error("Remote publication state differs from receipt; manual reconciliation required");
  if (previous?.phase === "pending" || legacyIntent) {
    if (
      !existing ||
      (!legacyIntent && previous?.targetId !== null && existing.id !== previous?.targetId) ||
      createHash("sha256").update(existing.body).digest("hex") !== previous?.digest
    )
      throw new Error("Uncertain publication write; manual reconciliation required");
    return { existing, resolvedPending: true };
  }
  return { existing, resolvedPending: false };
}

/** Reconcile before every write; interrupted or ambiguous state fails closed. */
export async function upsertReport(
  directory: string,
  input: AnyReportInput,
  api: CommentApi,
  authorId: number,
  lineage?: PublicationLineage,
  options?: { reconcileOnly?: boolean },
): Promise<{ id: number; action: "created" | "updated" | "unchanged" }> {
  if (!Number.isSafeInteger(authorId) || authorId < 1)
    throw new Error("Invalid publication identity");
  const body = renderReport(input);
  const marker = body.split("\n", 1)[0]!;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const intentPath = join(directory, "publication-intent.json");
  const blockerPath = join(directory, "publication-blocker.json");
  const digest = createHash("sha256").update(body).digest("hex");
  const lineageFields = {
    investigationId: input.investigationId,
    ...(lineage?.attemptId ? { attemptId: lineage.attemptId } : {}),
    ...(lineage?.omegaRunId ? { omegaRunId: lineage.omegaRunId } : {}),
  };
  const block = (reason: string) => {
    durableWrite(blockerPath, JSON.stringify({ ...lineageFields, reason, marker, authorId }));
  };
  // Lock contenders do not own the directory, so never write publication-blocker.json
  // before lock acquisition succeeds.
  const lock = acquirePublicationLock(directory);
  const saveIntent = (phase: "ready" | "pending", targetDigest: string, targetId: number | null) => {
    lock.requireLock();
    durableWrite(
      intentPath,
      JSON.stringify({
        ...lineageFields,
        marker,
        authorId,
        digest: targetDigest,
        expectedBase: input.baseSha,
        expectedHead: input.headSha,
        phase,
        targetId,
      }),
    );
  };
  const saveReceipt = (id: number, action: "created" | "updated" | "unchanged") => {
    durableWrite(
      join(directory, "publication-receipt.json"),
      JSON.stringify({ ...lineageFields, id, digest, action }),
    );
  };
  try {
    lock.requireLock();
    const { previous, legacyIntent } = readPublicationIntent(intentPath, marker, authorId, input);
    const verify = async () => {
      const current = await api.current();
      if (
        current.state !== "open" ||
        current.draft !== false ||
        current.baseSha !== input.baseSha ||
        current.headSha !== input.headSha
      )
        throw new Error("PR revision is no longer current");
    };
    if ((await api.actor()) !== authorId)
      throw new Error("Publication author does not match authenticated user");
    if (!options?.reconcileOnly) await verify();
    lock.requireLock();
    const comments = await api.comments();
    lock.requireLock();
    const { existing, resolvedPending } = reconcileExistingComment(
      comments,
      marker,
      authorId,
      previous,
      legacyIntent,
    );
    if (resolvedPending && existing) {
      saveIntent("ready", previous!.digest as string, existing.id);
    }
    if (options?.reconcileOnly) {
      if (!previous || !existing || createHash("sha256").update(existing.body).digest("hex") !== previous.digest)
        throw new Error("Uncertain publication write; manual reconciliation required");
      lock.requireLock();
      durableWrite(join(directory, "publication-receipt.json"), JSON.stringify({ ...lineageFields, id: existing.id, digest: previous.digest, action: "unchanged" }));
      if (existsSync(blockerPath)) unlinkSync(blockerPath);
      return { id: existing.id, action: "unchanged" };
    }
    if (existing && existing.body === body) {
      lock.requireLock();
      saveReceipt(existing.id, "unchanged");
      saveIntent("ready", digest, existing.id);
      lock.requireLock();
      if (existsSync(blockerPath)) unlinkSync(blockerPath);
      return { id: existing.id, action: "unchanged" };
    }
    await verify();
    lock.requireLock();
    saveIntent("pending", digest, existing?.id ?? null);
    lock.requireLock();
    const result = existing
      ? await api.update(existing.id, body)
      : await api.create(body);
    if (
      !Number.isSafeInteger(result.id) ||
      result.id < 1 ||
      (existing && result.id !== existing.id)
    )
      throw new Error("Invalid publication receipt");
    lock.requireLock();
    const action = existing ? "updated" : "created";
    saveReceipt(result.id, action);
    saveIntent("ready", digest, result.id);
    lock.requireLock();
    if (existsSync(blockerPath)) unlinkSync(blockerPath);
    return { id: result.id, action };
  } catch (error) {
    try { block("Publication failed or state is uncertain; inspect operation error and reconcile before retrying"); } catch { /* Preserve the original failure. */ }
    throw error;
  } finally {
    lock.release();
  }
}
