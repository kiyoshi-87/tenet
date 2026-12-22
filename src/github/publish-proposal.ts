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
import { collectEnvSecrets, redactSecrets } from "../diagnostics/failure.js";
import { validatePatchPaths } from "../repair/patch.js";
import {
  MAX_ALLOWED_REPAIR_FILES,
  validateRepairPath,
  type RepairAuthorization,
} from "../repair/policy.js";
import type { RepairResult } from "../repair/repair.js";
import { compareWorkspaceNames } from "../sandbox/string-order.js";
import {
  acquireFlock,
  durableWrite,
  isSameRegularFile,
  openReadNoFollow,
  SHA1_HEX_PATTERN,
  SHA256_HEX_PATTERN,
  syncDirectory,
} from "../storage/fs.js";
import {
  PROPOSAL_BRANCH_PREFIX,
  isTenetProposalBranch,
  type ProposalApi,
  type ProposalTreeEntry,
} from "./proposal-api.js";
import {
  evaluateRemoteChecks,
  type CheckRunResult,
  type CommitStatusResult,
  type RemoteCheckEvaluation,
} from "./remote-checks.js";
import {
  upsertReport,
  type CommentApi,
  type PublicationLineage,
  type RepairProposalReport,
  type ReportInput,
} from "./report.js";

export { PROPOSAL_BRANCH_PREFIX, isTenetProposalBranch };

const PROPOSAL_LOCK_TAG = "tenet-proposal-guarded-lock-v1\n";
const MAX_PATCH_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface ProposalPublicationPolicy {
  repairAuthorization: RepairAuthorization;
  publishEnabled: boolean;
  repository: string;
  allowForkWrites?: boolean;
  requiredChecks?: readonly string[];
  requiredQualityGate?: string;
}

export interface ProposalRepairedFile {
  path: string;
  content: Buffer | string;
  mode?: "100644" | "100755";
}

export interface PublishProposalInput {
  directory: string;
  repository: string;
  number: number;
  baseSha: string;
  headSha: string;
  investigationId: string;
  repairResult: RepairResult;
  repairedFiles: readonly ProposalRepairedFile[];
  policy: ProposalPublicationPolicy;
  proposalApi: ProposalApi;
  commentApi?: CommentApi;
  authorId?: number;
  reportInput?: Omit<ReportInput, "repairProposal">;
  lineage?: PublicationLineage;
  reconcileOnly?: boolean;
}

export interface PublishProposalResult {
  action: "created" | "reconciled" | "unchanged";
  proposalBranch: string;
  commitSha: string;
  treeSha: string;
  patchSha256: string;
  url: string;
  localVerification: "passed";
  remoteChecks: RemoteCheckEvaluation;
  ready: boolean;
  autoMerge: false;
  contributorBranchModified: false;
  comment?: { id: number; action: "created" | "updated" | "unchanged" };
}

interface ProposalIntent {
  phase: "pending" | "ready";
  investigationId: string;
  repository: string;
  number: number;
  expectedBase: string;
  expectedHead: string;
  proposalBranch: string;
  targetCommitSha: string;
  treeSha: string;
  patchSha256: string;
  allowedFiles: string[];
  provenanceMarker: string;
  attemptId?: string;
  omegaRunId?: string;
}

interface ValidatedFile {
  path: string;
  bytes: Buffer;
  mode: "100644" | "100755";
}

function parseUtcTimestamp(value: string | undefined): number | undefined {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  const normalized = new Date(ms).toISOString();
  if (!normalized.startsWith(value.slice(0, 19))) return undefined;
  return ms;
}

/** Build a deterministic, unmistakable proposal branch name for a pinned revision and patch. */
export function proposalBranchName(input: {
  number: number;
  baseSha: string;
  headSha: string;
  patchSha256: string;
}): string {
  if (
    !Number.isSafeInteger(input.number) ||
    input.number < 1 ||
    !SHA1_HEX_PATTERN.test(input.baseSha) ||
    !SHA1_HEX_PATTERN.test(input.headSha) ||
    !SHA256_HEX_PATTERN.test(input.patchSha256)
  ) {
    throw new Error("Invalid proposal branch identity");
  }
  const branch = `${PROPOSAL_BRANCH_PREFIX}pr-${input.number}-${input.baseSha.slice(0, 7)}-${input.headSha.slice(0, 7)}-${input.patchSha256.slice(0, 12)}`;
  if (!isTenetProposalBranch(branch)) {
    throw new Error("Generated proposal branch name is invalid");
  }
  return branch;
}

/** Build a deterministic commit message with machine-readable Tenet provenance trailers. */
export function buildProposalCommitMessage(input: {
  repository: string;
  number: number;
  investigationId: string;
  baseSha: string;
  headSha: string;
  patchSha256: string;
  proposalBranch: string;
}): string {
  if (
    !REPO_PATTERN.test(input.repository) ||
    !Number.isSafeInteger(input.number) ||
    input.number < 1 ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(input.investigationId) ||
    !SHA1_HEX_PATTERN.test(input.baseSha) ||
    !SHA1_HEX_PATTERN.test(input.headSha) ||
    !SHA256_HEX_PATTERN.test(input.patchSha256) ||
    !isTenetProposalBranch(input.proposalBranch) ||
    input.proposalBranch.startsWith("refs/heads/")
  ) {
    throw new Error("Invalid proposal commit provenance metadata");
  }
  return [
    `Tenet repair proposal for #${input.number}`,
    "",
    "Automated locally verified repair proposal. Does not auto-merge or modify the contributor branch.",
    "",
    `Tenet-Repository: ${input.repository}`,
    `Tenet-PR: #${input.number}`,
    `Tenet-Investigation-Id: ${input.investigationId}`,
    `Tenet-Base-Sha: ${input.baseSha}`,
    `Tenet-Head-Sha: ${input.headSha}`,
    `Tenet-Patch-Sha256: ${input.patchSha256}`,
    `Tenet-Proposal-Branch: ${input.proposalBranch}`,
    "Tenet-Auto-Merge: false",
  ].join("\n");
}

function parseTrailers(message: string): Map<string, string> {
  const trailers = new Map<string, string>();
  for (const line of message.split(/\r?\n/)) {
    const match = /^(Tenet-[A-Za-z0-9-]+):\s*(.+)$/.exec(line);
    if (match && match[1] && match[2]) {
      trailers.set(match[1], match[2].trim());
    }
  }
  return trailers;
}

/** Check whether a commit message carries all required Tenet provenance trailers (and optional exact values). */
export function hasTenetProvenance(
  message: string,
  expected?: {
    investigationId?: string;
    baseSha?: string;
    headSha?: string;
    patchSha256?: string;
    proposalBranch?: string;
  },
): boolean {
  if (typeof message !== "string" || !message.trim()) return false;
  const trailers = parseTrailers(message);
  const investigationId = trailers.get("Tenet-Investigation-Id");
  const baseSha = trailers.get("Tenet-Base-Sha");
  const headSha = trailers.get("Tenet-Head-Sha");
  const patchSha256 = trailers.get("Tenet-Patch-Sha256");
  const proposalBranch = trailers.get("Tenet-Proposal-Branch");
  const autoMerge = trailers.get("Tenet-Auto-Merge");
  if (
    !investigationId ||
    !baseSha ||
    !headSha ||
    !patchSha256 ||
    !proposalBranch ||
    autoMerge !== "false"
  ) {
    return false;
  }
  if (!SHA1_HEX_PATTERN.test(baseSha) || !SHA1_HEX_PATTERN.test(headSha)) return false;
  if (!SHA256_HEX_PATTERN.test(patchSha256)) return false;
  if (!isTenetProposalBranch(proposalBranch)) return false;
  if (expected?.investigationId !== undefined && investigationId !== expected.investigationId) {
    return false;
  }
  if (expected?.baseSha !== undefined && baseSha !== expected.baseSha) return false;
  if (expected?.headSha !== undefined && headSha !== expected.headSha) return false;
  if (expected?.patchSha256 !== undefined && patchSha256 !== expected.patchSha256) return false;
  if (expected?.proposalBranch !== undefined && proposalBranch !== expected.proposalBranch) {
    return false;
  }
  return true;
}

function validatePolicyAndIdentity(input: PublishProposalInput): {
  allowedFiles: string[];
  patchPath: string;
  patchSha256: string;
} {
  if (
    !REPO_PATTERN.test(input.repository) ||
    input.repository.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(input.number) ||
    input.number < 1 ||
    !SHA1_HEX_PATTERN.test(input.baseSha) ||
    !SHA1_HEX_PATTERN.test(input.headSha) ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(input.investigationId)
  ) {
    throw new Error("Invalid proposal publication identity");
  }
  const { policy } = input;
  const auth = policy.repairAuthorization;
  if (!auth || auth.enabled !== true) {
    throw new Error("Repair authorization is disabled (report-only mode)");
  }
  if (auth.repository !== input.repository) {
    throw new Error("Repair authorization repository mismatch");
  }
  const authorizedAtMs = parseUtcTimestamp(auth.authorizedAt);
  const shiftStartedAtMs = parseUtcTimestamp(auth.shiftStartedAt);
  if (authorizedAtMs === undefined || shiftStartedAtMs === undefined) {
    throw new Error(
      "Repair authorization requires valid ISO-8601 UTC authorizedAt and shiftStartedAt timestamps",
    );
  }
  if (authorizedAtMs > shiftStartedAtMs) {
    throw new Error("Repair authorization must be granted before the shift starts");
  }
  if (
    !Array.isArray(auth.allowedFiles) ||
    auth.allowedFiles.length === 0 ||
    auth.allowedFiles.length > MAX_ALLOWED_REPAIR_FILES
  ) {
    throw new Error("Repair authorization allowlist must be non-empty and bounded");
  }
  const allowedFiles = [...new Set(auth.allowedFiles.map(validateRepairPath))].sort(
    compareWorkspaceNames,
  );
  if (policy.publishEnabled !== true) {
    throw new Error("Proposal publication is disabled (opt-in required)");
  }
  if (policy.repository !== input.repository) {
    throw new Error("Proposal publication repository mismatch");
  }
  if (input.repairResult.status !== "verified_locally") {
    throw new Error(
      `Proposal publication requires repair status verified_locally (got ${input.repairResult.status})`,
    );
  }
  if (input.repairResult.localVerification !== "passed") {
    throw new Error("Proposal publication requires passing local verification");
  }
  if (input.repairResult.investigationId !== input.investigationId) {
    throw new Error("Repair result investigation ID mismatch");
  }
  if (
    !input.repairResult.patchPath ||
    typeof input.repairResult.patchSha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(input.repairResult.patchSha256)
  ) {
    throw new Error("Proposal publication requires a verified patch path and SHA-256");
  }
  return {
    allowedFiles,
    patchPath: input.repairResult.patchPath,
    patchSha256: input.repairResult.patchSha256,
  };
}

function validatePatchAndFiles(
  patchPath: string,
  expectedPatchSha256: string,
  allowedFiles: readonly string[],
  repairedFiles: readonly ProposalRepairedFile[],
  extraSecrets: readonly string[],
): ValidatedFile[] {
  const fd = openReadNoFollow(patchPath);
  let patchBytes: Buffer;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) {
      throw new Error("Repair patch must be a regular file");
    }
    if (info.size === 0 || info.size > MAX_PATCH_BYTES) {
      throw new Error("Repair patch size is invalid or exceeds limit");
    }
    patchBytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  const actualPatchSha = createHash("sha256").update(patchBytes).digest("hex");
  if (actualPatchSha !== expectedPatchSha256) {
    throw new Error("Repair patch SHA-256 mismatch");
  }
  const patchText = patchBytes.toString("utf8");
  const touchedPatchFiles = validatePatchPaths(patchText, allowedFiles);
  if (redactSecrets(patchText, { extraSecrets, maxBytes: patchBytes.byteLength + 1024 }) !== patchText) {
    throw new Error("Repair patch contains potential secret material");
  }

  if (!Array.isArray(repairedFiles) || repairedFiles.length === 0) {
    throw new Error("Repaired files list must be non-empty");
  }
  const allowedSet = new Set(allowedFiles);
  const seen = new Set<string>();
  const validated: ValidatedFile[] = [];
  for (const entry of repairedFiles) {
    const path = validateRepairPath(entry.path);
    if (seen.has(path)) throw new Error(`Duplicate repaired file path: ${path}`);
    if (!allowedSet.has(path)) throw new Error(`Out-of-scope repaired file: ${path}`);
    const mode = entry.mode ?? "100644";
    if (mode !== "100644" && mode !== "100755") {
      throw new Error(`Disallowed file mode for ${path}: ${mode}`);
    }
    const bytes = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
      throw new Error(`Invalid repaired file content size for ${path}`);
    }
    if (bytes.includes(0)) {
      throw new Error(`Repaired file contains null byte: ${path}`);
    }
    const text = bytes.toString("utf8");
    if (redactSecrets(text, { extraSecrets, maxBytes: bytes.byteLength + 1024 }) !== text) {
      throw new Error(`Repaired file contains potential secret material: ${path}`);
    }
    seen.add(path);
    validated.push({ path, bytes, mode });
  }
  validated.sort((a, b) => compareWorkspaceNames(a.path, b.path));
  const validatedPaths = validated.map((file) => file.path);
  if (
    validatedPaths.length !== touchedPatchFiles.length ||
    validatedPaths.some((path, index) => path !== touchedPatchFiles[index])
  ) {
    throw new Error("Repaired files do not match the files touched by the verified patch");
  }
  return validated;
}

function acquireProposalLock(directory: string): {
  ownsLock(): boolean;
  requireLock(): void;
  release(): void;
} {
  const lockPath = join(directory, "proposal.lock");
  const guardPath = join(directory, "proposal.guard");
  let guard: number | undefined;
  let fd: number | undefined;
  try {
    guard = openSync(guardPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    if (!isSameRegularFile(guard, guardPath)) {
      throw new Error("Proposal guard ownership uncertain");
    }
    acquireFlock(guard, "Proposal locked or guard unavailable; manual reconciliation required");
    if (!isSameRegularFile(guard, guardPath)) {
      throw new Error("Proposal guard ownership uncertain");
    }
    fsyncSync(guard);
    syncDirectory(directory);
    if (existsSync(lockPath)) {
      const old = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (
          !isSameRegularFile(old, lockPath) ||
          fstatSync(old).size !== Buffer.byteLength(PROPOSAL_LOCK_TAG) ||
          readFileSync(old, "utf8") !== PROPOSAL_LOCK_TAG
        ) {
          throw new Error("Proposal locked; manual reconciliation required");
        }
        unlinkSync(lockPath);
      } finally {
        closeSync(old);
      }
    }
    fd = openSync(lockPath, "wx", 0o600);
    writeFileSync(fd, PROPOSAL_LOCK_TAG);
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
    } catch {
      return false;
    }
  };
  return {
    ownsLock,
    requireLock() {
      if (!ownsLock()) {
        throw new Error("Proposal lock ownership lost; manual reconciliation required");
      }
    },
    release() {
      try {
        if (ownsLock()) unlinkSync(lockPath);
      } finally {
        closeSync(lockFd);
        closeSync(guardFd);
      }
    },
  };
}

function readProposalIntent(
  intentPath: string,
  expected: {
    repository: string;
    number: number;
    investigationId: string;
    baseSha: string;
    headSha: string;
    proposalBranch: string;
    patchSha256: string;
  },
): ProposalIntent | undefined {
  if (!existsSync(intentPath)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(intentPath, "utf8")) as unknown;
  } catch {
    throw new Error("Unrecognized proposal intent; manual reconciliation required");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Unrecognized proposal intent; manual reconciliation required");
  }
  const intent = raw as Record<string, unknown>;
  if (
    (intent.phase !== "pending" && intent.phase !== "ready") ||
    intent.repository !== expected.repository ||
    intent.number !== expected.number ||
    intent.investigationId !== expected.investigationId ||
    intent.expectedBase !== expected.baseSha ||
    intent.expectedHead !== expected.headSha ||
    intent.proposalBranch !== expected.proposalBranch ||
    intent.patchSha256 !== expected.patchSha256 ||
    typeof intent.targetCommitSha !== "string" ||
    !SHA1_HEX_PATTERN.test(intent.targetCommitSha) ||
    typeof intent.treeSha !== "string" ||
    !SHA1_HEX_PATTERN.test(intent.treeSha) ||
    typeof intent.provenanceMarker !== "string" ||
    !Array.isArray(intent.allowedFiles)
  ) {
    throw new Error("Proposal intent identity mismatch; manual reconciliation required");
  }
  return raw as ProposalIntent;
}

function redactCheckEvaluation(
  evaluation: RemoteCheckEvaluation,
  extraSecrets: readonly string[],
): RemoteCheckEvaluation {
  const redact = (value: string) => redactSecrets(value, { extraSecrets });
  return {
    status: evaluation.status,
    qualityGateStatus: evaluation.qualityGateStatus,
    missingChecks: evaluation.missingChecks.map(redact),
    failedChecks: evaluation.failedChecks.map(redact),
    pendingChecks: evaluation.pendingChecks.map(redact),
    reasons: evaluation.reasons.map(redact),
  };
}

async function readChecksSafely(
  api: ProposalApi,
  commitSha: string,
  extraSecrets: readonly string[],
): Promise<{ checkRuns: CheckRunResult; commitStatus: CommitStatusResult }> {
  let checkRuns: CheckRunResult;
  try {
    checkRuns = await api.readCheckRuns(commitSha);
  } catch (error) {
    checkRuns = {
      available: false,
      reason: redactSecrets(error instanceof Error ? error.message : "Check-runs read failed", {
        extraSecrets,
      }),
      items: [],
    };
  }
  let commitStatus: CommitStatusResult;
  try {
    commitStatus = await api.readCommitStatus(commitSha);
  } catch (error) {
    commitStatus = {
      available: false,
      reason: redactSecrets(error instanceof Error ? error.message : "Commit status read failed", {
        extraSecrets,
      }),
      items: [],
    };
  }
  return { checkRuns, commitStatus };
}

/**
 * Publish an authorized, locally verified repair to a dedicated proposal branch
 * using GitHub's Git Data / Refs REST API (create-only, non-force), reconcile
 * uncertain branch or comment writes before retrying, evaluate remote checks on
 * the proposal commit, and optionally link the proposal in the PR comment.
 */
export async function publishRepairProposal(
  input: PublishProposalInput,
): Promise<PublishProposalResult> {
  const extraSecrets = collectEnvSecrets();
  const redact = (value: string) => redactSecrets(value, { extraSecrets });
  const { allowedFiles, patchPath, patchSha256 } = validatePolicyAndIdentity(input);
  const validatedFiles = validatePatchAndFiles(
    patchPath,
    patchSha256,
    allowedFiles,
    input.repairedFiles,
    extraSecrets,
  );
  const proposalBranch = proposalBranchName({
    number: input.number,
    baseSha: input.baseSha,
    headSha: input.headSha,
    patchSha256,
  });
  const commitMessage = buildProposalCommitMessage({
    repository: input.repository,
    number: input.number,
    investigationId: input.investigationId,
    baseSha: input.baseSha,
    headSha: input.headSha,
    patchSha256,
    proposalBranch,
  });
  const provenanceMarker = `Tenet-Investigation-Id: ${input.investigationId}; Tenet-Patch-Sha256: ${patchSha256}`;
  const proposalUrl = `https://github.com/${input.repository}/tree/${proposalBranch}`;
  const lineageFields = {
    investigationId: input.investigationId,
    ...(input.lineage?.attemptId ? { attemptId: input.lineage.attemptId } : {}),
    ...(input.lineage?.omegaRunId ? { omegaRunId: input.lineage.omegaRunId } : {}),
  };

  mkdirSync(input.directory, { recursive: true, mode: 0o700 });
  const intentPath = join(input.directory, "proposal-intent.json");
  const receiptPath = join(input.directory, "proposal-receipt.json");
  const blockerPath = join(input.directory, "proposal-blocker.json");

  // Lock contenders do not own the directory, so never write proposal-blocker.json
  // before lock acquisition succeeds.
  const lock = acquireProposalLock(input.directory);
  const writeBlocker = (reason: string) => {
    durableWrite(
      blockerPath,
      JSON.stringify({
        ...lineageFields,
        repository: input.repository,
        number: input.number,
        expectedBase: input.baseSha,
        expectedHead: input.headSha,
        proposalBranch,
        reason: redact(reason),
      }),
    );
  };
  const saveIntent = (phase: "pending" | "ready", targetCommitSha: string, treeSha: string) => {
    lock.requireLock();
    const record: ProposalIntent = {
      ...lineageFields,
      phase,
      repository: input.repository,
      number: input.number,
      expectedBase: input.baseSha,
      expectedHead: input.headSha,
      proposalBranch,
      targetCommitSha,
      treeSha,
      patchSha256,
      allowedFiles,
      provenanceMarker,
    };
    durableWrite(intentPath, JSON.stringify(record));
  };
  const saveReceipt = (params: {
    action: "created" | "reconciled" | "unchanged";
    commitSha: string;
    treeSha: string;
    remoteChecks: RemoteCheckEvaluation;
    ready: boolean;
  }) => {
    lock.requireLock();
    durableWrite(
      receiptPath,
      JSON.stringify({
        ...lineageFields,
        repository: input.repository,
        number: input.number,
        expectedBase: input.baseSha,
        expectedHead: input.headSha,
        proposalBranch,
        commitSha: params.commitSha,
        treeSha: params.treeSha,
        patchSha256,
        url: proposalUrl,
        action: params.action,
        remoteChecks: params.remoteChecks,
        ready: params.ready,
        autoMerge: false,
        contributorBranchModified: false,
      }),
    );
  };

  const verifyPrFresh = async (): Promise<void> => {
    lock.requireLock();
    const current = await input.proposalApi.currentPr();
    lock.requireLock();
    if (current.state !== "open" || current.draft !== false) {
      throw new Error("PR is no longer open and non-draft");
    }
    if (current.isFork && input.policy.allowForkWrites !== true) {
      throw new Error("Refusing fork write: proposal publication does not write to forks by default");
    }
    if (proposalBranch === current.headRef || proposalBranch === current.baseRef) {
      throw new Error("Proposal branch collides with PR head or base ref");
    }
    if (current.baseSha !== input.baseSha || current.headSha !== input.headSha) {
      throw new Error("PR revision is no longer current");
    }
  };

  try {
    lock.requireLock();
    const previous = readProposalIntent(intentPath, {
      repository: input.repository,
      number: input.number,
      investigationId: input.investigationId,
      baseSha: input.baseSha,
      headSha: input.headSha,
      proposalBranch,
      patchSha256,
    });
    if (!input.reconcileOnly) {
      await verifyPrFresh();
    }
    lock.requireLock();
    const existingRef = await input.proposalApi.getRef(proposalBranch);
    lock.requireLock();

    let action: "created" | "reconciled" | "unchanged";
    let targetCommitSha: string;
    let treeSha: string;

    if (previous) {
      if (existingRef !== null) {
        if (existingRef.sha !== previous.targetCommitSha) {
          throw new Error(
            "Proposal branch points to a different commit than recorded intent; refusing to overwrite",
          );
        }
        const commit = await input.proposalApi.getCommit(existingRef.sha);
        lock.requireLock();
        if (
          commit.treeSha !== previous.treeSha ||
          commit.parents.length !== 1 ||
          commit.parents[0] !== input.headSha ||
          !hasTenetProvenance(commit.message, {
            investigationId: input.investigationId,
            baseSha: input.baseSha,
            headSha: input.headSha,
            patchSha256,
            proposalBranch,
          })
        ) {
          throw new Error("Existing proposal commit does not match recorded intent or provenance");
        }
        targetCommitSha = previous.targetCommitSha;
        treeSha = previous.treeSha;
        if (previous.phase === "pending") {
          saveIntent("ready", targetCommitSha, treeSha);
          action = "reconciled";
        } else {
          action = "unchanged";
        }
      } else if (previous.phase === "ready") {
        throw new Error("Previously published proposal branch disappeared unexpectedly");
      } else if (input.reconcileOnly) {
        throw new Error("Uncertain proposal branch write; remote ref was not created");
      } else {
        await verifyPrFresh();
        targetCommitSha = previous.targetCommitSha;
        treeSha = previous.treeSha;
        lock.requireLock();
        await input.proposalApi.createRef(proposalBranch, targetCommitSha);
        lock.requireLock();
        action = "created";
      }
    } else if (input.reconcileOnly) {
      throw new Error("No proposal intent found to reconcile");
    } else if (existingRef !== null) {
      const commit = await input.proposalApi.getCommit(existingRef.sha);
      lock.requireLock();
      if (
        commit.parents.length !== 1 ||
        commit.parents[0] !== input.headSha ||
        !hasTenetProvenance(commit.message, {
          investigationId: input.investigationId,
          baseSha: input.baseSha,
          headSha: input.headSha,
          patchSha256,
          proposalBranch,
        })
      ) {
        throw new Error(
          "Proposal branch already exists with unexpected commit; refusing to overwrite",
        );
      }
      targetCommitSha = commit.sha;
      treeSha = commit.treeSha;
      saveIntent("ready", targetCommitSha, treeSha);
      action = "reconciled";
    } else {
      const headCommit = await input.proposalApi.getCommit(input.headSha);
      lock.requireLock();
      const treeEntries: ProposalTreeEntry[] = [];
      for (const file of validatedFiles) {
        const blob = await input.proposalApi.createBlob(file.bytes.toString("base64"));
        lock.requireLock();
        treeEntries.push({
          path: file.path,
          mode: file.mode,
          type: "blob",
          sha: blob.sha,
        });
      }
      const tree = await input.proposalApi.createTree(headCommit.treeSha, treeEntries);
      lock.requireLock();
      const commit = await input.proposalApi.createCommit({
        message: commitMessage,
        treeSha: tree.sha,
        parents: [input.headSha],
      });
      targetCommitSha = commit.sha;
      treeSha = tree.sha;
      // Persist pending intent with targetCommitSha BEFORE creating the remote ref.
      saveIntent("pending", targetCommitSha, treeSha);
      await verifyPrFresh();
      lock.requireLock();
      await input.proposalApi.createRef(proposalBranch, targetCommitSha);
      lock.requireLock();
      action = "created";
    }

    // Check PR freshness immediately after branch publication before claiming readiness.
    try {
      await verifyPrFresh();
    } catch (staleError) {
      const staleReason = redact(
        staleError instanceof Error ? staleError.message : "PR revision changed",
      );
      const staleChecks: RemoteCheckEvaluation = {
        status: "unavailable",
        qualityGateStatus: "unavailable",
        missingChecks: [],
        failedChecks: [],
        pendingChecks: [],
        reasons: [staleReason],
      };
      saveIntent("ready", targetCommitSha, treeSha);
      saveReceipt({ action, commitSha: targetCommitSha, treeSha, remoteChecks: staleChecks, ready: false });
      throw new Error("PR revision changed after proposal branch creation; refusing to claim readiness");
    }

    const { checkRuns, commitStatus } = await readChecksSafely(
      input.proposalApi,
      targetCommitSha,
      extraSecrets,
    );
    const remoteChecks = redactCheckEvaluation(
      evaluateRemoteChecks({
        checkRuns,
        commitStatus,
        requiredChecks: input.policy.requiredChecks ?? [],
        requiredQualityGate: input.policy.requiredQualityGate,
      }),
      extraSecrets,
    );
    const ready = remoteChecks.status === "passed";
    saveReceipt({ action, commitSha: targetCommitSha, treeSha, remoteChecks, ready });
    saveIntent("ready", targetCommitSha, treeSha);
    lock.requireLock();

    let comment: { id: number; action: "created" | "updated" | "unchanged" } | undefined;
    if (input.commentApi && input.authorId !== undefined && input.reportInput) {
      const repairProposal: RepairProposalReport = {
        proposalBranch,
        commitSha: targetCommitSha,
        patchSha256,
        url: proposalUrl,
        localVerification: "passed",
        remoteChecks,
        autoMerge: false,
        contributorBranchModified: false,
      };
      comment = await upsertReport(
        input.directory,
        { ...input.reportInput, repairProposal },
        input.commentApi,
        input.authorId,
        input.lineage,
        input.reconcileOnly ? { reconcileOnly: true } : undefined,
      );
    }

    if (existsSync(blockerPath)) unlinkSync(blockerPath);
    return {
      action,
      proposalBranch,
      commitSha: targetCommitSha,
      treeSha,
      patchSha256,
      url: proposalUrl,
      localVerification: "passed",
      remoteChecks,
      ready,
      autoMerge: false,
      contributorBranchModified: false,
      ...(comment ? { comment } : {}),
    };
  } catch (error) {
    try {
      writeBlocker(
        error instanceof Error
          ? error.message
          : "Proposal publication failed or state is uncertain; reconcile before retrying",
      );
    } catch {
      /* Preserve the original failure. */
    }
    throw error;
  } finally {
    lock.release();
  }
}
