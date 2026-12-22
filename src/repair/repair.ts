import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type {
  FrozenTest,
  MavenExecutor,
  MavenOutcome,
  PinnedRevisions,
  PreparedRevisions,
  ProcessResult,
} from "../contracts/index.js";
import { redactSecrets, redactValue } from "../diagnostics/failure.js";
import { prepareRevisions } from "../git/revisions.js";
import type { Finding } from "../investigation/investigator.js";
import {
  classifyGeneratedTest,
  generatedFailureEvidence,
  rejectExistingGeneratedReport,
} from "../runner/maven-outcome.js";
import { runOfflineMaven } from "../runner/maven-runner.js";
import { restoreFrozenTest } from "../sandbox/frozen-test.js";
import { compareWorkspaceNames } from "../sandbox/string-order.js";
import type { TirionWorkerOptions, WorkerExecutor } from "../sandbox/tirion-worker.js";
import { snapshotWorkspace, type WorkspaceSnapshot } from "../sandbox/workspace-snapshot.js";
import { durableWrite, isDirectoryNoFollow, openReadNoFollow } from "../storage/fs.js";
import { buildDeterministicPatch, validatePatchPaths } from "./patch.js";
import {
  authorizeRepair,
  verifySnapshotBoundary,
  type RepairAuthorization,
  type RepairEdit,
} from "./policy.js";
import {
  reviewRepair,
  type ReviewerAssessment,
  type ReviewerUsageRecorder,
} from "./reviewer.js";
import { proposeRepairWithTirion } from "./worker.js";

export interface RemoteChecksStatus {
  status: "pending" | "unavailable";
  reason: string;
}

export interface ExistingSuiteVerification {
  passed: boolean;
  reportCount: number;
  testCount: number;
  failureCount: number;
  errorCount: number;
  skippedCount: number;
  reason?: string;
}

export interface ThreeWayProofResult {
  passed: boolean;
  base: MavenOutcome;
  originalCandidate: MavenOutcome;
  repairedCandidate: MavenOutcome;
  expectedFailureSignature: string;
  observedCandidateSignature?: string;
  signatureMatched: boolean;
  reason?: string;
}

export interface RepairAttemptRecord {
  attempt: number;
  workerSummary?: string;
  changedFiles: string[];
  patchPath?: string;
  patchSha256?: string;
  patchValid: boolean;
  testsPreserved: boolean;
  scopeValid: boolean;
  threeWayProof?: ThreeWayProofResult;
  existingSuite?: ExistingSuiteVerification;
  reviewer?: ReviewerAssessment;
  reviewerError?: string;
  deterministicPassed: boolean;
  failureReasons: string[];
  artifactPath?: string;
}

export interface AuthorizedRepairInput {
  repository: string;
  prTitle: string;
  prBody: string;
  finding: Finding;
  frozenTest: FrozenTest;
  authorization?: RepairAuthorization;
  revisions: PinnedRevisions;
  maven: {
    image: string;
    cache: string;
    cacheType?: "bind" | "volume";
    timeoutMs: number;
  };
  worker: Omit<TirionWorkerOptions, "prompt">;
  artifactDirectory: string;
  reviewerProvider?: ModelProvider;
  remoteChecks?: RemoteChecksStatus;
  investigationId?: string;
}

export interface AuthorizedRepairDependencies {
  executeWorker?: WorkerExecutor;
  executeMaven?: MavenExecutor;
  prepareWorkspace?: (input: PinnedRevisions) => PreparedRevisions;
  recordUsage?: ReviewerUsageRecorder;
}

export interface RepairResult {
  status: "verified_locally" | "failed" | "unauthorized";
  reason?: string;
  localVerification: "passed" | "failed";
  remoteChecks: RemoteChecksStatus;
  autoMerge: false;
  contributorBranchModified: false;
  investigationId: string;
  attempts: RepairAttemptRecord[];
  winningAttempt?: number;
  patchPath?: string;
  patchSha256?: string;
  summaryPath?: string;
}

const DEFAULT_REMOTE_CHECKS: RemoteChecksStatus = {
  status: "unavailable",
  reason: "Remote CI/quality gate checks have not been executed for this local repair proposal",
};

const MAX_XML_BYTES = 4 * 1024 * 1024;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(value: string): string | undefined {
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#(?:[0-9]+|x[0-9a-fA-F]+);)/.test(value)) return undefined;
  try {
    return value.replace(
      /&(amp|lt|gt|quot|apos|#(?:[0-9]+|x[0-9a-fA-F]+));/g,
      (_, entity: string) => {
        const named = NAMED_ENTITIES[entity];
        if (named !== undefined) return named;
        const code = entity.startsWith("#x")
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
        if (
          !Number.isInteger(code) ||
          code === 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          throw new Error("invalid entity");
        }
        return String.fromCodePoint(code);
      },
    );
  } catch {
    return undefined;
  }
}

function parseSingleSurefireXml(xml: string):
  | { ok: true; tests: number; failures: number; errors: number; skipped: number }
  | { ok: false; reason: string } {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    return { ok: false, reason: "Surefire XML contains forbidden DTD or ENTITY declaration" };
  }
  const stack: string[] = [];
  let cursor = 0;
  let rootCount = 0;
  let testCount = 0;
  let expectedTests = 0;
  let expectedFailures = 0;
  let expectedErrors = 0;
  let expectedSkipped = 0;
  const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?xml\s[^?]*\?>|<[^>]*>|[^<]+/g;

  for (const match of xml.matchAll(tokens)) {
    if (match.index !== cursor) {
      return { ok: false, reason: "Malformed Surefire XML token" };
    }
    const token = match[0];
    cursor += token.length;
    if (token.startsWith("<!--") || token.startsWith("<![CDATA[")) {
      if (!stack.length) return { ok: false, reason: "Unexpected XML node outside root" };
      continue;
    }
    if (token.startsWith("<?xml")) {
      if (rootCount || stack.length || xml.slice(0, match.index).trim()) {
        return { ok: false, reason: "Misplaced XML declaration" };
      }
      continue;
    }
    if (!token.startsWith("<")) {
      if (decodeXmlEntities(token) === undefined || (!stack.length && token.trim())) {
        return { ok: false, reason: "Invalid XML text content" };
      }
      continue;
    }
    if (token.startsWith("</")) {
      const close = /^<\/([A-Za-z_][\w.:-]*)\s*>$/.exec(token);
      if (!close || stack.pop() !== close[1]) {
        return { ok: false, reason: "Mismatched closing tag in Surefire XML" };
      }
      continue;
    }
    const tag = /^<([A-Za-z_][\w.:-]*)([\s\S]*?)(\/?)>$/.exec(token);
    const name = tag?.[1];
    if (!tag || !name) return { ok: false, reason: "Malformed XML tag" };
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let rest = tag[2] ?? "";
    while (rest.trim()) {
      const attr = /^\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/.exec(rest);
      const attrName = attr?.[1];
      const rawValue = attr?.[2] ?? attr?.[3];
      if (!attr || !attrName || rawValue === undefined || Object.hasOwn(attrs, attrName)) {
        return { ok: false, reason: "Malformed or duplicate attribute in Surefire XML" };
      }
      const value = decodeXmlEntities(rawValue);
      if (value === undefined) {
        return { ok: false, reason: "Invalid entity in Surefire XML attribute" };
      }
      attrs[attrName] = value;
      rest = rest.slice(attr[0].length);
    }
    const parent = stack.at(-1);
    if (!parent) {
      if (++rootCount !== 1 || name !== "testsuite") {
        return { ok: false, reason: "Surefire XML root must be a single <testsuite>" };
      }
      const counts = [attrs.tests, attrs.failures, attrs.errors, attrs.skipped];
      if (counts.some((v) => v === undefined || !/^\d+$/.test(v))) {
        return { ok: false, reason: "Surefire <testsuite> missing numeric count attributes" };
      }
      expectedTests = Number(attrs.tests);
      expectedFailures = Number(attrs.failures);
      expectedErrors = Number(attrs.errors);
      expectedSkipped = Number(attrs.skipped);
      if (
        ![expectedTests, expectedFailures, expectedErrors, expectedSkipped].every(
          Number.isSafeInteger,
        )
      ) {
        return { ok: false, reason: "Surefire count attribute out of safe integer range" };
      }
    } else if (name === "testsuite") {
      return { ok: false, reason: "Nested <testsuite> is not supported" };
    }
    if (name === "testcase") {
      if (parent !== "testsuite") {
        return { ok: false, reason: "Invalid <testcase> nesting" };
      }
      testCount++;
    }
    if (name === "failure" || name === "error" || name === "skipped") {
      return { ok: false, reason: `Surefire XML reports <${name}>` };
    }
    if (!tag[3]) stack.push(name);
  }
  if (cursor !== xml.length || rootCount !== 1 || stack.length !== 0) {
    return { ok: false, reason: "Incomplete Surefire XML document" };
  }
  if (testCount !== expectedTests) {
    return { ok: false, reason: "Surefire XML <testcase> count does not match tests attribute" };
  }
  if (expectedFailures > 0 || expectedErrors > 0 || expectedSkipped > 0) {
    return { ok: false, reason: "Surefire XML reports failures, errors, or skipped tests" };
  }
  return {
    ok: true,
    tests: expectedTests,
    failures: expectedFailures,
    errors: expectedErrors,
    skipped: expectedSkipped,
  };
}

/**
 * Strictly verify all `target/surefire-reports/TEST-*.xml` reports for an existing suite run.
 * Requires exit code 0, no timeout, no symlinks, no DTD/ENTITY, zero failures/errors/skipped,
 * and strictly more than zero executed tests.
 */
export function verifyExistingSuiteReports(
  workspace: string,
  result: ProcessResult,
): ExistingSuiteVerification {
  const baseFail = (reason: string): ExistingSuiteVerification => ({
    passed: false,
    reportCount: 0,
    testCount: 0,
    failureCount: 0,
    errorCount: 0,
    skippedCount: 0,
    reason,
  });
  if (result.timedOut) return baseFail("Existing suite execution timed out");
  if (result.code !== 0) return baseFail(`Existing suite exited with code ${result.code}`);

  let reportsDir = workspace;
  try {
    for (const segment of ["target", "surefire-reports"]) {
      reportsDir = join(reportsDir, segment);
      if (!isDirectoryNoFollow(reportsDir)) {
        return baseFail(`Unsafe or missing Surefire directory: ${segment}`);
      }
    }
  } catch {
    return baseFail("Missing target/surefire-reports directory");
  }

  let reportFiles: string[];
  try {
    reportFiles = readdirSync(reportsDir)
      .filter((name) => name.startsWith("TEST-") && name.endsWith(".xml"))
      .sort(compareWorkspaceNames);
  } catch {
    return baseFail("Cannot list target/surefire-reports directory");
  }
  if (reportFiles.length === 0) {
    return baseFail("No Surefire TEST-*.xml reports produced");
  }

  let totalTests = 0;
  for (const name of reportFiles) {
    const filePath = join(reportsDir, name);
    try {
      const info = lstatSync(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_XML_BYTES) {
        return baseFail(`Unsafe or oversized Surefire report: ${name}`);
      }
      const fd = openReadNoFollow(filePath);
      let xml: string;
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.nlink !== 1) {
          return baseFail(`Surefire report changed while reading: ${name}`);
        }
        xml = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const parsed = parseSingleSurefireXml(xml);
      if (!parsed.ok) return baseFail(`${name}: ${parsed.reason}`);
      totalTests += parsed.tests;
    } catch {
      return baseFail(`Failed to read Surefire report safely: ${name}`);
    }
  }
  if (totalTests < 1) {
    return baseFail("Existing suite executed zero tests");
  }
  return {
    passed: true,
    reportCount: reportFiles.length,
    testCount: totalTests,
    failureCount: 0,
    errorCount: 0,
    skippedCount: 0,
  };
}

function applyEditsSafely(workspace: string, edits: readonly RepairEdit[]): void {
  for (const edit of edits) {
    let parent = workspace;
    const parts = edit.path.split("/");
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!isDirectoryNoFollow(parent)) {
        throw new Error(`Unsafe parent directory for repair edit: ${edit.path}`);
      }
    }
    const target = join(parent, parts.at(-1)!);
    const fd = openSync(target, constants.O_WRONLY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1) {
        throw new Error(`Unsafe repair target file: ${edit.path}`);
      }
      ftruncateSync(fd, 0);
      writeFileSync(fd, Buffer.from(edit.content, "utf8"));
    } finally {
      closeSync(fd);
    }
  }
}

function materializeFrozenTest(root: string, artifact: FrozenTest): void {
  const bytes = restoreFrozenTest(artifact);
  let current = root;
  for (const part of dirname(artifact.path).split("/")) {
    current = join(current, part);
    try {
      mkdirSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!isDirectoryNoFollow(current)) {
      throw new Error(`Unsafe frozen test directory: ${artifact.path}`);
    }
  }
  const fd = openSync(
    join(root, artifact.path),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

function verifyFrozenTestUnchanged(root: string, artifact: FrozenTest): void {
  const expected = restoreFrozenTest(artifact);
  let current = root;
  for (const part of dirname(artifact.path).split("/")) {
    current = join(current, part);
    if (!isDirectoryNoFollow(current)) {
      throw new Error(`Frozen test directory changed: ${artifact.path}`);
    }
  }
  const fd = openReadNoFollow(join(root, artifact.path));
  try {
    const actual = readFileSync(fd);
    if (!actual.equals(expected)) {
      throw new Error(`Frozen test changed: ${artifact.path}`);
    }
  } finally {
    closeSync(fd);
  }
}

function verifyTestTreeIntact(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  allowedAddedPaths: ReadonlySet<string> = new Set(),
): void {
  for (const [path, oldEntry] of before) {
    if (!path.startsWith("src/test/") && !path.includes("/src/test/")) continue;
    const current = after.get(path);
    if (
      !current ||
      current.type !== oldEntry.type ||
      current.mode !== oldEntry.mode ||
      current.digest !== oldEntry.digest
    ) {
      throw new Error(`Test file modified during repair: ${path}`);
    }
  }
  for (const path of after.keys()) {
    if (
      (path.startsWith("src/test/") || path.includes("/src/test/")) &&
      !before.has(path) &&
      !allowedAddedPaths.has(path)
    ) {
      throw new Error(`Unexpected test file added during repair: ${path}`);
    }
  }
}

function persistJson(path: string, value: unknown): void {
  durableWrite(path, JSON.stringify(redactValue(value), null, 2) + "\n");
}

function sanitizeReasons(reasons: readonly string[]): string[] {
  return reasons.map((reason) => redactSecrets(reason));
}

/**
 * Orchestrate an explicitly authorized, bounded third-workspace repair loop (at most 2 attempts).
 * Deterministic gates enforce authorization, edit scope, frozen/existing test integrity,
 * three-way proof, existing suite XML results, and patch safety regardless of reviewer opinion.
 */
export async function runAuthorizedRepair(
  input: AuthorizedRepairInput,
  deps: AuthorizedRepairDependencies = {},
): Promise<RepairResult> {
  const investigationId = input.investigationId ?? randomUUID();
  const remoteChecks = input.remoteChecks ?? DEFAULT_REMOTE_CHECKS;
  const executeWorker = deps.executeWorker;
  const executeMaven = deps.executeMaven ?? runOfflineMaven;
  const prepareWorkspace = deps.prepareWorkspace ?? prepareRevisions;

  mkdirSync(input.artifactDirectory, { recursive: true, mode: 0o700 });
  const summaryPath = join(input.artifactDirectory, "repair-summary.json");

  const expectedFailureSignature = input.finding.outcome.failureSignature;
  const auth = authorizeRepair({
    authorization: input.authorization,
    repository: input.repository,
    finding: input.finding,
    expectedFailureSignature,
  });
  if (!auth.authorized) {
    const result: RepairResult = {
      status: "unauthorized",
      reason: redactSecrets(auth.reason),
      localVerification: "failed",
      remoteChecks,
      autoMerge: false,
      contributorBranchModified: false,
      investigationId,
      attempts: [],
      summaryPath,
    };
    persistJson(summaryPath, result);
    return result;
  }

  // Verify frozen test integrity before starting any attempt.
  restoreFrozenTest(input.frozenTest);

  const attempts: RepairAttemptRecord[] = [];
  let previousFeedback: string | undefined;
  let winningAttempt: number | undefined;
  let winningPatchPath: string | undefined;
  let winningPatchSha256: string | undefined;

  for (let attempt = 1; attempt <= auth.policy.maxAttempts; attempt++) {
    const failureReasons: string[] = [];
    const record: RepairAttemptRecord = {
      attempt,
      changedFiles: [],
      patchValid: false,
      testsPreserved: true,
      scopeValid: false,
      deterministicPassed: false,
      failureReasons,
    };
    let patchForReview: string | undefined;
    let verifiedEdits: RepairEdit[] | undefined;

    try {
      // Fresh third workspace for the repaired candidate (never modifies caller's base/candidate).
      const repairedRevs = prepareWorkspace(input.revisions);
      const beforeSnapshot = snapshotWorkspace(repairedRevs.candidate);
      const existingPaths = new Set(beforeSnapshot.keys());
      const allowedContents = auth.policy.allowedFiles.map((path) => {
        const entry = beforeSnapshot.get(path);
        if (!entry || entry.type !== "file" || !entry.bytes) {
          throw new Error(`Allowed repair file missing or not a regular file: ${path}`);
        }
        return { path, content: entry.bytes.toString("utf8") };
      });

      const workerOutput = await proposeRepairWithTirion(
        {
          ...input.worker,
          promptInput: {
            repository: input.repository,
            prTitle: input.prTitle,
            prBody: input.prBody,
            intentQuotes: input.finding.supportingEvidence,
            rootCause: input.finding.rootCause,
            failureSummary: input.finding.outcome.failureSummary ?? input.finding.rootCause,
            frozenTest: input.frozenTest,
            allowedFiles: allowedContents,
            attempt,
            maxAttempts: auth.policy.maxAttempts,
            ...(previousFeedback ? { previousFeedback } : {}),
          },
          allowedFiles: auth.policy.allowedFiles,
          existingPaths,
        },
        executeWorker,
      );
      record.workerSummary = redactSecrets(workerOutput.summary);
      verifiedEdits = workerOutput.edits;

      // Materialize validated edits safely (O_NOFOLLOW, regular existing non-hardlinked files).
      applyEditsSafely(repairedRevs.candidate, verifiedEdits);
      const afterSnapshot = snapshotWorkspace(repairedRevs.candidate);
      const boundary = verifySnapshotBoundary(
        beforeSnapshot,
        afterSnapshot,
        auth.policy.allowedFiles,
        new Set([input.frozenTest.path]),
      );
      record.changedFiles = boundary.changedFiles;
      if (boundary.changedFiles.length === 0) {
        throw new Error("Repair produced no changes to allowed files");
      }
      record.scopeValid = true;

      // Build deterministic patch from verified in-memory snapshot bytes.
      const builtPatch = buildDeterministicPatch({
        before: beforeSnapshot,
        after: afterSnapshot,
        allowedFiles: auth.policy.allowedFiles,
        changedFiles: boundary.changedFiles,
      });
      validatePatchPaths(builtPatch.patch, auth.policy.allowedFiles);
      const redactedPatch = redactSecrets(builtPatch.patch);
      const patchContainsSecret = redactedPatch !== builtPatch.patch;
      const patchPath = join(input.artifactDirectory, `attempt-${attempt}.patch`);
      durableWrite(patchPath, redactedPatch);
      record.patchPath = patchPath;
      if (patchContainsSecret) {
        failureReasons.push("Repair patch contains potential secret material");
        record.patchValid = false;
      } else {
        record.patchSha256 = builtPatch.sha256;
        record.patchValid = true;
      }
      patchForReview = redactedPatch;

      // Three-way proof using fresh base/original candidate and the repaired third workspace.
      const proofRevs = prepareWorkspace(input.revisions);
      for (const workspace of [proofRevs.base, proofRevs.candidate, repairedRevs.candidate]) {
        rejectExistingGeneratedReport(workspace, input.frozenTest.path);
        materializeFrozenTest(workspace, input.frozenTest);
        verifyFrozenTestUnchanged(workspace, input.frozenTest);
      }

      const mavenSettings = {
        image: input.maven.image,
        cache: input.maven.cache,
        cacheType: input.maven.cacheType,
        timeoutMs: input.maven.timeoutMs,
      };
      const baseExec = await executeMaven({
        ...mavenSettings,
        workspace: proofRevs.base,
        identity: { investigationId, role: "base" },
      });
      verifyFrozenTestUnchanged(proofRevs.base, input.frozenTest);
      const baseOutcome = classifyGeneratedTest(proofRevs.base, input.frozenTest.path, baseExec);

      const candExec = await executeMaven({
        ...mavenSettings,
        workspace: proofRevs.candidate,
        identity: { investigationId, role: "candidate" },
      });
      verifyFrozenTestUnchanged(proofRevs.candidate, input.frozenTest);
      const candOutcome = classifyGeneratedTest(proofRevs.candidate, input.frozenTest.path, candExec);
      const candEvidence =
        candOutcome === "test_failure"
          ? generatedFailureEvidence(proofRevs.candidate, input.frozenTest.path, candExec)
          : undefined;

      const repairedExec = await executeMaven({
        ...mavenSettings,
        workspace: repairedRevs.candidate,
        identity: { investigationId, role: "repaired" },
      });
      verifyFrozenTestUnchanged(repairedRevs.candidate, input.frozenTest);
      const repairedAfterMaven = snapshotWorkspace(repairedRevs.candidate);
      verifyTestTreeIntact(beforeSnapshot, repairedAfterMaven, new Set([input.frozenTest.path]));
      const repairedOutcome = classifyGeneratedTest(
        repairedRevs.candidate,
        input.frozenTest.path,
        repairedExec,
      );

      const signatureMatched =
        candEvidence?.signature !== undefined &&
        candEvidence.signature === expectedFailureSignature;
      const proofPassed =
        baseOutcome === "passed" &&
        candOutcome === "test_failure" &&
        signatureMatched &&
        repairedOutcome === "passed";
      const proofReason = proofPassed
        ? undefined
        : baseOutcome !== "passed"
          ? `Frozen test did not pass base (got ${baseOutcome})`
          : candOutcome !== "test_failure"
            ? `Frozen test did not fail original candidate (got ${candOutcome})`
            : !signatureMatched
              ? "Original candidate failure signature did not match confirmed finding"
              : `Frozen test did not pass repaired candidate (got ${repairedOutcome})`;
      record.threeWayProof = {
        passed: proofPassed,
        base: baseOutcome,
        originalCandidate: candOutcome,
        repairedCandidate: repairedOutcome,
        expectedFailureSignature: expectedFailureSignature!,
        ...(candEvidence?.signature ? { observedCandidateSignature: candEvidence.signature } : {}),
        signatureMatched,
        ...(proofReason ? { reason: proofReason } : {}),
      };
      if (proofReason) failureReasons.push(proofReason);

      // Existing suite verification in a separate fresh workspace (without frozen test).
      const suiteRevs = prepareWorkspace(input.revisions);
      const suiteBefore = snapshotWorkspace(suiteRevs.candidate);
      applyEditsSafely(suiteRevs.candidate, verifiedEdits);
      const suiteAfterEdits = snapshotWorkspace(suiteRevs.candidate);
      verifySnapshotBoundary(suiteBefore, suiteAfterEdits, auth.policy.allowedFiles);
      const suiteExec = await executeMaven({
        ...mavenSettings,
        workspace: suiteRevs.candidate,
        identity: { investigationId, role: "repaired" },
      });
      const suiteAfterMaven = snapshotWorkspace(suiteRevs.candidate);
      verifyTestTreeIntact(suiteBefore, suiteAfterMaven);
      const suiteResult = verifyExistingSuiteReports(suiteRevs.candidate, suiteExec);
      record.existingSuite = suiteResult;
      if (!suiteResult.passed) {
        failureReasons.push(suiteResult.reason ?? "Existing suite verification failed");
      }

      // Independent Omega Reviewer (strictly advisory).
      if (input.reviewerProvider && patchForReview) {
        try {
          record.reviewer = await reviewRepair(
            {
              repository: input.repository,
              prTitle: input.prTitle,
              intentQuotes: input.finding.supportingEvidence,
              rootCause: input.finding.rootCause,
              failureSignature: expectedFailureSignature!,
              failureSummary: input.finding.outcome.failureSummary ?? input.finding.rootCause,
              allowedFiles: auth.policy.allowedFiles,
              touchedFiles: record.changedFiles,
              patch: patchForReview,
              frozenTestPath: input.frozenTest.path,
              frozenTestSha256: input.frozenTest.sha256,
              threeWayProof: {
                base: baseOutcome,
                originalCandidate: candOutcome,
                repairedCandidate: repairedOutcome,
                signatureMatched,
              },
              existingSuite: suiteResult,
              attempt,
            },
            input.reviewerProvider,
            deps.recordUsage,
          );
        } catch (reviewError) {
          record.reviewerError = redactSecrets(
            reviewError instanceof Error ? reviewError.message : String(reviewError),
          );
        }
      }
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      if (/frozen test|test file modified|test directory changed/i.test(message)) {
        record.testsPreserved = false;
      }
      failureReasons.push(message);
    }

    record.failureReasons = sanitizeReasons(failureReasons);
    record.deterministicPassed =
      record.scopeValid &&
      record.testsPreserved &&
      record.patchValid &&
      record.threeWayProof?.passed === true &&
      record.existingSuite?.passed === true &&
      record.failureReasons.length === 0;

    const attemptPath = join(input.artifactDirectory, `attempt-${attempt}.json`);
    record.artifactPath = attemptPath;
    persistJson(attemptPath, record);
    attempts.push(record);

    if (record.deterministicPassed) {
      winningAttempt = attempt;
      winningPatchPath = record.patchPath;
      winningPatchSha256 = record.patchSha256;
      break;
    }
    previousFeedback = redactSecrets(
      `Attempt ${attempt} failed deterministic verification: ${record.failureReasons.join("; ")}`,
      { maxBytes: 4000 },
    );
  }

  const passed = winningAttempt !== undefined;
  const result: RepairResult = {
    status: passed ? "verified_locally" : "failed",
    ...(passed
      ? {}
      : {
          reason:
            attempts.at(-1)?.failureReasons.join("; ") ||
            "Repair failed deterministic verification",
        }),
    localVerification: passed ? "passed" : "failed",
    remoteChecks,
    autoMerge: false,
    contributorBranchModified: false,
    investigationId,
    attempts,
    ...(winningAttempt !== undefined ? { winningAttempt } : {}),
    ...(winningPatchPath ? { patchPath: winningPatchPath } : {}),
    ...(winningPatchSha256 ? { patchSha256: winningPatchSha256 } : {}),
    summaryPath,
  };
  persistJson(summaryPath, result);
  return result;
}
