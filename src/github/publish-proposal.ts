import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { collectEnvSecrets, redactSecrets } from "../diagnostics/failure.js";
import {
  MAX_ALLOWED_REPAIR_FILES,
  validateRepairPath,
  type RepairAuthorization,
} from "../repair/policy.js";
import type { RepairResult } from "../repair/repair.js";
import { compareWorkspaceNames } from "../sandbox/string-order.js";
import {
  openReadNoFollow,
  REPO_PATTERN,
  SHA1_HEX_PATTERN,
  SHA256_HEX_PATTERN,
} from "../storage/fs.js";
import {
  applyUnifiedDiff,
  parseUnifiedDiffSections,
  type FilePatchSection,
} from "./apply-patch.js";
import {
  gitBlobSha1,
  hasTenetProvenance,
  isTenetProposalBranch,
  PROPOSAL_BRANCH_PREFIX,
  type ProposalApi,
  type ProposalTreeEntry,
  type ProposalTreeNode,
} from "./proposal-api.js";
import {
  acquireProposalLock,
  readProposalIntent,
  writeProposalBlocker,
  writeProposalIntent,
  writeProposalReceipt,
  type ProposalReceipt,
} from "./proposal-state.js";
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

export { PROPOSAL_BRANCH_PREFIX, hasTenetProvenance, isTenetProposalBranch };

const MAX_PATCH_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface ProposalPublicationPolicy {
  repairAuthorization: RepairAuthorization;
  publishEnabled: boolean;
  repository: string;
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
  commentLinked: boolean;
  autoMerge: false;
  contributorBranchModified: false;
  comment?: { id: number; action: "created" | "updated" | "unchanged" };
}

interface ValidatedFile {
  path: string;
  bytes: Buffer;
  mode: "100644";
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
): { files: ValidatedFile[]; sections: Map<string, FilePatchSection> } {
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
  const sections = parseUnifiedDiffSections(patchText, allowedFiles);
  const touchedPatchFiles = [...sections.keys()].sort(compareWorkspaceNames);
  if (
    redactSecrets(patchText, { extraSecrets, maxBytes: patchBytes.byteLength + 1024 }) !== patchText
  ) {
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
    if (mode !== "100644") {
      throw new Error(`Disallowed file mode for ${path}: ${mode} (only 100644 is allowed)`);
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
  return { files: validated, sections };
}

async function verifyRepairedFilesAgainstHead(
  api: ProposalApi,
  headSha: string,
  files: readonly ValidatedFile[],
  sections: ReadonlyMap<string, FilePatchSection>,
): Promise<void> {
  for (const file of files) {
    const section = sections.get(file.path);
    if (!section) {
      throw new Error(`Missing patch section for ${file.path}`);
    }
    const headFile = await api.getFileContent(headSha, file.path);
    if (!headFile) {
      throw new Error(`Base file missing at expected head for ${file.path}`);
    }
    const expectedBytes = applyUnifiedDiff(headFile.bytes, section);
    if (!expectedBytes.equals(file.bytes)) {
      throw new Error(`Repaired file content does not match verified patch for ${file.path}`);
    }
  }
}

function indexLeafTreeEntries(entries: readonly ProposalTreeNode[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type === "tree") continue;
    if (index.has(entry.path)) {
      throw new Error(`Duplicate tree entry path: ${entry.path}`);
    }
    index.set(entry.path, `${entry.type}:${entry.mode}:${entry.sha}`);
  }
  return index;
}

async function verifyRemoteTreeMatchesVerifiedFiles(
  api: ProposalApi,
  headTreeSha: string,
  proposalTreeSha: string,
  files: readonly ValidatedFile[],
): Promise<void> {
  const [headTree, proposalTree] = await Promise.all([
    api.getTree(headTreeSha),
    api.getTree(proposalTreeSha),
  ]);
  if (headTree.truncated || proposalTree.truncated) {
    throw new Error(
      "Cannot verify existing proposal tree because tree listing is truncated",
    );
  }
  const expected = indexLeafTreeEntries(headTree.entries);
  for (const file of files) {
    if (!expected.has(file.path)) {
      throw new Error(`Base tree missing repaired file: ${file.path}`);
    }
    expected.set(file.path, `blob:${file.mode}:${gitBlobSha1(file.bytes)}`);
  }
  const actual = indexLeafTreeEntries(proposalTree.entries);
  if (expected.size !== actual.size) {
    throw new Error("Existing proposal commit tree differs from verified repair");
  }
  for (const [path, signature] of expected) {
    if (actual.get(path) !== signature) {
      throw new Error(`Existing proposal commit tree mismatch at ${path}`);
    }
  }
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
  const { files: validatedFiles, sections } = validatePatchAndFiles(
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
  const saveIntent = (phase: "pending" | "ready", targetCommitSha: string, treeSha: string) =>
    writeProposalIntent(lock, intentPath, {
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
    });
  const saveReceipt = (params: {
    action: "created" | "reconciled" | "unchanged";
    commitSha: string;
    treeSha: string;
    remoteChecks: RemoteCheckEvaluation;
    ready: boolean;
    commentLinked: boolean;
    commentId?: number;
    commentAction?: "created" | "updated" | "unchanged";
    commentError?: string;
  }) => {
    const receipt: ProposalReceipt = {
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
      commentLinked: params.commentLinked,
      ...(params.commentId !== undefined ? { commentId: params.commentId } : {}),
      ...(params.commentAction !== undefined ? { commentAction: params.commentAction } : {}),
      ...(params.commentError !== undefined ? { commentError: params.commentError } : {}),
      autoMerge: false,
      contributorBranchModified: false,
    };
    writeProposalReceipt(lock, receiptPath, receipt);
  };

  const verifyPrFresh = async (): Promise<void> => {
    lock.requireLock();
    const current = await input.proposalApi.currentPr();
    lock.requireLock();
    if (current.state !== "open" || current.draft !== false) {
      throw new Error("PR is no longer open and non-draft");
    }
    if (
      current.isFork ||
      !current.headRepoFullName ||
      current.headRepoFullName.toLowerCase() !== input.repository.toLowerCase()
    ) {
      throw new Error("Refusing fork write: proposal publication does not write to forks");
    }
    if (proposalBranch === current.headRef || proposalBranch === current.baseRef) {
      throw new Error("Proposal branch collides with PR head or base ref");
    }
    if (current.baseSha !== input.baseSha || current.headSha !== input.headSha) {
      throw new Error("PR revision is no longer current");
    }
  };

  const expectedProvenance = {
    investigationId: input.investigationId,
    baseSha: input.baseSha,
    headSha: input.headSha,
    patchSha256,
    proposalBranch,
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
    await verifyRepairedFilesAgainstHead(
      input.proposalApi,
      input.headSha,
      validatedFiles,
      sections,
    );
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
          !hasTenetProvenance(commit.message, expectedProvenance)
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
      const [commit, headCommit] = await Promise.all([
        input.proposalApi.getCommit(existingRef.sha),
        input.proposalApi.getCommit(input.headSha),
      ]);
      lock.requireLock();
      if (
        commit.parents.length !== 1 ||
        commit.parents[0] !== input.headSha ||
        !hasTenetProvenance(commit.message, expectedProvenance)
      ) {
        throw new Error(
          "Proposal branch already exists with unexpected commit; refusing to overwrite",
        );
      }
      await verifyRemoteTreeMatchesVerifiedFiles(
        input.proposalApi,
        headCommit.treeSha,
        commit.treeSha,
        validatedFiles,
      );
      lock.requireLock();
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
      saveReceipt({
        action,
        commitSha: targetCommitSha,
        treeSha,
        remoteChecks: staleChecks,
        ready: false,
        commentLinked: false,
      });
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
    const checksPassed = remoteChecks.status === "passed";
    const hasCommentLinking = Boolean(
      input.commentApi && input.authorId !== undefined && input.reportInput,
    );

    // Branch ref is verified at targetCommitSha/treeSha; record intent ready so
    // retries reconcile the branch with zero duplicate ref creation.
    saveIntent("ready", targetCommitSha, treeSha);

    let comment: { id: number; action: "created" | "updated" | "unchanged" } | undefined;
    if (hasCommentLinking && input.commentApi && input.authorId !== undefined && input.reportInput) {
      saveReceipt({
        action,
        commitSha: targetCommitSha,
        treeSha,
        remoteChecks,
        ready: false,
        commentLinked: false,
      });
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
      try {
        comment = await upsertReport(
          input.directory,
          { ...input.reportInput, repairProposal },
          input.commentApi,
          input.authorId,
          input.lineage,
          input.reconcileOnly ? { reconcileOnly: true } : undefined,
        );
      } catch (commentError) {
        const redactedCommentError = redact(
          commentError instanceof Error ? commentError.message : "Comment link failed",
        );
        saveReceipt({
          action,
          commitSha: targetCommitSha,
          treeSha,
          remoteChecks,
          ready: false,
          commentLinked: false,
          commentError: redactedCommentError,
        });
        throw commentError;
      }
      saveReceipt({
        action,
        commitSha: targetCommitSha,
        treeSha,
        remoteChecks,
        ready: checksPassed,
        commentLinked: true,
        commentId: comment.id,
        commentAction: comment.action,
      });
    } else {
      saveReceipt({
        action,
        commitSha: targetCommitSha,
        treeSha,
        remoteChecks,
        ready: checksPassed,
        commentLinked: false,
      });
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
      ready: checksPassed,
      commentLinked: comment !== undefined,
      autoMerge: false,
      contributorBranchModified: false,
      ...(comment ? { comment } : {}),
    };
  } catch (error) {
    try {
      writeProposalBlocker(blockerPath, {
        ...lineageFields,
        repository: input.repository,
        number: input.number,
        expectedBase: input.baseSha,
        expectedHead: input.headSha,
        proposalBranch,
        reason: redact(
          error instanceof Error
            ? error.message
            : "Proposal publication failed or state is uncertain; reconcile before retrying",
        ),
      });
    } catch {
      /* Preserve the original failure. */
    }
    throw error;
  } finally {
    lock.release();
  }
}
