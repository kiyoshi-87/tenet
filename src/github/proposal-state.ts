import { existsSync, readFileSync } from "node:fs";
import {
  acquireGuardedFileLock,
  durableWrite,
  SHA1_HEX_PATTERN,
  type GuardedFileLock,
} from "../storage/fs.js";
import type { RemoteCheckEvaluation } from "./remote-checks.js";
import type { PublicationLineage } from "./report.js";

const PROPOSAL_LOCK_TAG = "tenet-proposal-guarded-lock-v1\n";

export interface ProposalIntent {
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

export interface ProposalReceipt {
  investigationId: string;
  attemptId?: string;
  omegaRunId?: string;
  repository: string;
  number: number;
  expectedBase: string;
  expectedHead: string;
  proposalBranch: string;
  commitSha: string;
  treeSha: string;
  patchSha256: string;
  url: string;
  action: "created" | "reconciled" | "unchanged";
  remoteChecks: RemoteCheckEvaluation;
  ready: boolean;
  commentLinked: boolean;
  commentId?: number;
  commentAction?: "created" | "updated" | "unchanged";
  commentError?: string;
  autoMerge: false;
  contributorBranchModified: false;
}

export function acquireProposalLock(directory: string): GuardedFileLock {
  return acquireGuardedFileLock({
    directory,
    lockName: "proposal.lock",
    guardName: "proposal.guard",
    tag: PROPOSAL_LOCK_TAG,
    label: "Proposal",
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptionalNonEmptyString(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value);
}

export function readProposalIntent(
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
    !Array.isArray(intent.allowedFiles) ||
    intent.allowedFiles.length === 0 ||
    !intent.allowedFiles.every(isNonEmptyString) ||
    !isOptionalNonEmptyString(intent.attemptId) ||
    !isOptionalNonEmptyString(intent.omegaRunId)
  ) {
    throw new Error("Proposal intent identity mismatch; manual reconciliation required");
  }
  return {
    phase: intent.phase,
    investigationId: expected.investigationId,
    repository: expected.repository,
    number: expected.number,
    expectedBase: expected.baseSha,
    expectedHead: expected.headSha,
    proposalBranch: expected.proposalBranch,
    targetCommitSha: intent.targetCommitSha,
    treeSha: intent.treeSha,
    patchSha256: expected.patchSha256,
    allowedFiles: [...(intent.allowedFiles as string[])],
    provenanceMarker: intent.provenanceMarker,
    ...(intent.attemptId !== undefined ? { attemptId: intent.attemptId } : {}),
    ...(intent.omegaRunId !== undefined ? { omegaRunId: intent.omegaRunId } : {}),
  };
}

export function writeProposalIntent(
  lock: GuardedFileLock,
  intentPath: string,
  record: ProposalIntent,
): void {
  lock.requireLock();
  durableWrite(intentPath, JSON.stringify(record));
}

export function writeProposalReceipt(
  lock: GuardedFileLock,
  receiptPath: string,
  record: ProposalReceipt,
): void {
  lock.requireLock();
  durableWrite(receiptPath, JSON.stringify(record));
}

export function writeProposalBlocker(
  blockerPath: string,
  record: PublicationLineage & {
    investigationId: string;
    repository: string;
    number: number;
    expectedBase: string;
    expectedHead: string;
    proposalBranch: string;
    reason: string;
  },
): void {
  durableWrite(blockerPath, JSON.stringify(record));
}
