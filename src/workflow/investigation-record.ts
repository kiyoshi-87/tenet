import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import type { FrozenTest } from "../contracts/index.js";
import type { PrEvidence } from "../github/pr-evidence.js";
import type { PublicationLineage } from "../github/report.js";
import type { DependencyCheck } from "../runner/dependency-cache.js";
import type { ScenarioSelection } from "../scenarios/selection.js";
import {
  REPO_PATTERN,
  SHA1_HEX_PATTERN,
  SHA256_HEX_PATTERN,
  UUID_V4_PATTERN,
  durableWrite,
  isSameRegularFile,
  openReadNoFollow,
  syncDirectory,
} from "../storage/fs.js";
import type { PrWorkflowInput } from "./pr-workflow.js";

export const PR_WORKFLOW_STAGES = [
  "collect",
  "prepare",
  "analyze",
  "generate",
  "execute",
  "investigate",
] as const;
export type PrWorkflowStage = (typeof PR_WORKFLOW_STAGES)[number];

export const MAX_STAGE_ARTIFACT_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_BYTES = 1 * 1024 * 1024;

const DEPENDENCY_CHECK_VALUES = new Set<string>([
  "ready",
  "missing_dependency",
  "infrastructure_error",
  "validation_failed",
]);
const LEGACY_DEPENDENCY_REASON_PATTERN =
  /^Dependency validation: base=(ready|missing_dependency|infrastructure_error|validation_failed), candidate=(ready|missing_dependency|infrastructure_error|validation_failed)$/;
const ATTEMPT_FILE_PATTERN = /^attempt-.*\.json$/;

export interface InvestigationIdentity {
  investigationId: string;
  fingerprint: string;
}

export interface SavedCheckpoint {
  investigationId: string;
  fingerprint: string;
  checkpoint: AgentWorkflowCheckpoint;
  omegaRunId?: string;
}

export interface AttemptRecord {
  investigationId: string;
  attemptId: string;
  startedAt: string;
  resumed: boolean;
  omegaRunId?: string;
}

export interface StageReceipt {
  investigationId: string;
  attemptId: string;
  stage: PrWorkflowStage;
  sha256: string;
  legacyAdoption?: true;
}

export interface DependencyStatusPair {
  base: DependencyCheck;
  candidate: DependencyCheck;
}

export type BlockedPrepareReason =
  | "infrastructure_error"
  | "missing_dependency"
  | "validation_failed"
  | "preparation_error";

export interface ExpectedRevisionJob {
  repository: string;
  number: number;
  baseSha: string;
  headSha: string;
}

export interface GeneratedScenarioMapping {
  scenarioId: string;
  test: FrozenTest;
}

const digestText = (content: string) =>
  createHash("sha256").update(content).digest("hex");

/** Preserves existing JSON.stringify fingerprint semantics for retained investigations. */
export function configFingerprint(config: unknown): string {
  return digestText(JSON.stringify(config));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxBytes = 4096): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    Buffer.byteLength(value) <= maxBytes
  );
}

function readFileBoundedNoFollow(path: string, maxBytes: number): string {
  const fd = openReadNoFollow(path);
  try {
    if (!isSameRegularFile(fd, path)) {
      throw new Error("Investigation file ownership uncertain");
    }
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error("Investigation file exceeds size limit");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readJsonObjectBounded(
  path: string,
  maxBytes: number,
  errorMessage: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileBoundedNoFollow(path, maxBytes));
  } catch {
    throw new Error(errorMessage);
  }
  if (!isPlainObject(parsed)) throw new Error(errorMessage);
  return parsed;
}

function isValidRepoName(repository: string): boolean {
  return (
    REPO_PATTERN.test(repository) &&
    repository.split("/").every((part) => part !== "." && part !== "..")
  );
}

/** Deterministic reservation key normalizing repository case while keeping number and SHAs exact. */
export function stablePrKey(
  evidence: Pick<PrEvidence, "repository" | "number" | "baseSha" | "headSha">,
): string {
  if (
    !isValidRepoName(evidence.repository) ||
    !Number.isSafeInteger(evidence.number) ||
    evidence.number < 1 ||
    !SHA1_HEX_PATTERN.test(evidence.baseSha) ||
    !SHA1_HEX_PATTERN.test(evidence.headSha)
  ) {
    throw new Error("Invalid stable PR identity");
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        evidence.repository.toLowerCase(),
        evidence.number,
        evidence.baseSha,
        evidence.headSha,
      ]),
    )
    .digest("hex");
}

/** Compare repository case-insensitively while keeping PR number and pinned SHAs exact. */
export function assertEvidenceIdentity(
  evidence: Pick<PrEvidence, "repository" | "number" | "baseSha" | "headSha">,
  input: Pick<PrWorkflowInput, "repository" | "number" | "expectedRevision">,
): void {
  if (
    evidence.repository.toLowerCase() !== input.repository.toLowerCase() ||
    evidence.number !== input.number ||
    (input.expectedRevision &&
      (evidence.baseSha !== input.expectedRevision.baseSha ||
        evidence.headSha !== input.expectedRevision.headSha))
  ) {
    throw new Error("PR evidence identity mismatch");
  }
}

export function initializeInvestigationRecord(
  directory: string,
  input: PrWorkflowInput,
): InvestigationIdentity {
  const investigationId = randomUUID();
  const fingerprint = configFingerprint(input);
  const identityPath = join(directory, "identity.json");
  const fd = openSync(identityPath, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ investigationId, fingerprint }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(directory);
  durableWrite(join(directory, "configuration.json"), JSON.stringify(input));
  return { investigationId, fingerprint };
}

/** Read only the investigation ID for operations that do not require configuration verification. */
export function readInvestigationId(directory: string): string {
  const identity = readJsonObjectBounded(
    join(directory, "identity.json"),
    MAX_METADATA_BYTES,
    "Investigation identity mismatch",
  );
  if (
    typeof identity.investigationId !== "string" ||
    !identity.investigationId
  ) {
    throw new Error("Investigation identity mismatch");
  }
  return identity.investigationId;
}

export function readVerifiedInvestigationIdentity(
  directory: string,
): { identity: InvestigationIdentity; config: PrWorkflowInput } {
  const identity = readJsonObjectBounded(
    join(directory, "identity.json"),
    MAX_METADATA_BYTES,
    "Investigation identity mismatch",
  );
  if (
    typeof identity.investigationId !== "string" ||
    !UUID_V4_PATTERN.test(identity.investigationId) ||
    typeof identity.fingerprint !== "string" ||
    !SHA256_HEX_PATTERN.test(identity.fingerprint)
  ) {
    throw new Error("Investigation identity mismatch");
  }
  const config = readJsonObjectBounded(
    join(directory, "configuration.json"),
    MAX_METADATA_BYTES,
    "Investigation configuration mismatch",
  );
  if (configFingerprint(config) !== identity.fingerprint) {
    throw new Error("Investigation configuration mismatch");
  }
  return {
    identity: {
      investigationId: identity.investigationId,
      fingerprint: identity.fingerprint,
    },
    config: config as unknown as PrWorkflowInput,
  };
}

export function verifyInvestigationKey(
  directory: string,
  expectedKey: string,
): { identity: InvestigationIdentity; config: PrWorkflowInput } {
  const verified = readVerifiedInvestigationIdentity(directory);
  const { config } = verified;
  if (
    !config.expectedRevision ||
    stablePrKey({
      repository: config.repository,
      number: config.number,
      ...config.expectedRevision,
    }) !== expectedKey
  ) {
    throw new Error("Investigation configuration mismatch");
  }
  return verified;
}

export function readVerifiedCheckpoint(
  directory: string,
  expectedConfig?: PrWorkflowInput,
): {
  identity: InvestigationIdentity;
  config: PrWorkflowInput;
  saved: SavedCheckpoint;
} {
  const saved = readJsonObjectBounded(
    join(directory, "checkpoint.json"),
    MAX_STAGE_ARTIFACT_BYTES,
    "Investigation identity or checkpoint mismatch",
  );
  if (expectedConfig && saved.fingerprint !== configFingerprint(expectedConfig)) {
    throw new Error("Investigation input does not match checkpoint");
  }
  const verified = readVerifiedInvestigationIdentity(directory);
  const checkpoint = saved.checkpoint;
  if (
    saved.investigationId !== verified.identity.investigationId ||
    saved.fingerprint !== verified.identity.fingerprint ||
    !isPlainObject(checkpoint) ||
    !Array.isArray(checkpoint.completedNodeIds) ||
    !checkpoint.completedNodeIds.every((id: unknown) => typeof id === "string")
  ) {
    throw new Error("Investigation identity or checkpoint mismatch");
  }
  return {
    identity: verified.identity,
    config: verified.config,
    saved: saved as unknown as SavedCheckpoint,
  };
}

export function writeCheckpoint(directory: string, saved: SavedCheckpoint): void {
  durableWrite(join(directory, "checkpoint.json"), JSON.stringify(saved));
}

export function writeAttemptRecord(
  directory: string,
  record: AttemptRecord,
): void {
  if (!UUID_V4_PATTERN.test(record.attemptId)) {
    throw new Error("Invalid attempt identity");
  }
  durableWrite(
    join(directory, `attempt-${record.attemptId}.json`),
    JSON.stringify(record),
  );
}

export function readAttemptRecord(
  directory: string,
  investigationId: string,
  attemptId: string,
): Record<string, unknown> {
  if (!UUID_V4_PATTERN.test(attemptId)) {
    throw new Error("Stage attempt identity mismatch");
  }
  const attempt = readJsonObjectBounded(
    join(directory, `attempt-${attemptId}.json`),
    MAX_METADATA_BYTES,
    "Stage attempt identity mismatch",
  );
  if (
    attempt.investigationId !== investigationId ||
    attempt.attemptId !== attemptId
  ) {
    throw new Error("Stage attempt identity mismatch");
  }
  return attempt;
}

export function readLatestAttemptLineage(
  directory: string,
  investigationId: string,
): PublicationLineage | undefined {
  let latest:
    | { startedAt: string; attemptId: string; omegaRunId?: string }
    | undefined;
  for (const name of readdirSync(directory)) {
    if (!ATTEMPT_FILE_PATTERN.test(name)) continue;
    try {
      const record = JSON.parse(
        readFileBoundedNoFollow(join(directory, name), MAX_METADATA_BYTES),
      ) as {
        investigationId?: unknown;
        attemptId?: unknown;
        startedAt?: unknown;
        omegaRunId?: unknown;
      };
      if (
        record.investigationId !== investigationId ||
        typeof record.attemptId !== "string" ||
        typeof record.startedAt !== "string"
      ) {
        continue;
      }
      if (!latest || record.startedAt > latest.startedAt) {
        latest = {
          startedAt: record.startedAt,
          attemptId: record.attemptId,
          ...(typeof record.omegaRunId === "string"
            ? { omegaRunId: record.omegaRunId }
            : {}),
        };
      }
    } catch {
      /* Ignore unreadable attempt record. */
    }
  }
  if (!latest) return undefined;
  return {
    attemptId: latest.attemptId,
    ...(latest.omegaRunId ? { omegaRunId: latest.omegaRunId } : {}),
  };
}

export function createStageMarker(
  directory: string,
  investigationId: string,
  attemptId: string,
  stage: PrWorkflowStage,
): void {
  const marker = join(directory, `${stage}.started`);
  let fd: number;
  try {
    fd = openSync(marker, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `${stage} was interrupted; manual reconciliation required`,
      );
    }
    throw error;
  }
  try {
    writeFileSync(
      fd,
      JSON.stringify({
        investigationId,
        attemptId,
        startedAt: new Date().toISOString(),
      }),
    );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(directory);
}

export function readStageMarker(
  directory: string,
  stage: PrWorkflowStage,
): { raw: string; parsed: Record<string, unknown> } {
  const raw = readFileBoundedNoFollow(
    join(directory, `${stage}.started`),
    MAX_METADATA_BYTES,
  );
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`${stage} marker metadata is invalid`);
  }
  return { raw, parsed };
}

export function writeStageArtifactWithReceipt(
  directory: string,
  investigationId: string,
  attemptId: string,
  stage: PrWorkflowStage,
  value: unknown,
): void {
  const json = JSON.stringify(value);
  if (json === undefined || Buffer.byteLength(json) > MAX_STAGE_ARTIFACT_BYTES) {
    throw new Error(`${stage} returned invalid or oversized output`);
  }
  durableWrite(join(directory, `${stage}.json`), json);
  durableWrite(
    join(directory, `${stage}.receipt.json`),
    JSON.stringify({
      investigationId,
      attemptId,
      stage,
      sha256: digestText(json),
    } satisfies StageReceipt),
  );
}

/** Verify a stage's artifact, Stage Receipt, started marker, and attempt record. */
export function verifyStageArtifact(
  directory: string,
  investigationId: string,
  name: PrWorkflowStage,
): string {
  const artifact = join(directory, `${name}.json`);
  const receiptPath = join(directory, `${name}.receipt.json`);
  const markerPath = join(directory, `${name}.started`);
  if (
    !existsSync(artifact) ||
    !existsSync(receiptPath) ||
    !existsSync(markerPath)
  ) {
    throw new Error(
      `${name} artifact is incomplete; manual reconciliation required (for verified legacy artifacts see adoptLegacyArtifacts)`,
    );
  }
  const receipt = readJsonObjectBounded(
    receiptPath,
    MAX_METADATA_BYTES,
    `${name} artifact metadata is invalid; manual reconciliation required`,
  );
  const marker = readJsonObjectBounded(
    markerPath,
    MAX_METADATA_BYTES,
    `${name} artifact metadata is invalid; manual reconciliation required`,
  );
  let json: string;
  try {
    json = readFileBoundedNoFollow(artifact, MAX_STAGE_ARTIFACT_BYTES);
  } catch {
    throw new Error(
      `${name} artifact integrity mismatch; manual reconciliation required`,
    );
  }
  const legacyAdopted = receipt.legacyAdoption === true;
  if (
    receipt.investigationId !== investigationId ||
    marker.investigationId !== investigationId ||
    receipt.stage !== name ||
    typeof receipt.attemptId !== "string" ||
    !UUID_V4_PATTERN.test(receipt.attemptId) ||
    receipt.attemptId !== marker.attemptId ||
    typeof receipt.sha256 !== "string" ||
    receipt.sha256 !== digestText(json) ||
    (legacyAdopted && marker.legacyAdoption !== true) ||
    (!legacyAdopted && marker.legacyAdoption === true)
  ) {
    throw new Error(
      `${name} artifact integrity mismatch; manual reconciliation required`,
    );
  }
  if (!legacyAdopted) {
    try {
      readAttemptRecord(directory, investigationId, receipt.attemptId);
    } catch {
      throw new Error(
        `${name} artifact integrity mismatch; manual reconciliation required`,
      );
    }
  }
  return json;
}

export function loadVerifiedStageArtifact<T>(
  directory: string,
  investigationId: string,
  name: PrWorkflowStage,
): T {
  return JSON.parse(verifyStageArtifact(directory, investigationId, name)) as T;
}

/** One-time adoption of independently verified legacy checkpointed artifacts without receipts. */
export function adoptLegacyStageArtifact(
  directory: string,
  investigationId: string,
  name: PrWorkflowStage,
): void {
  const artifactPath = join(directory, `${name}.json`);
  const receiptPath = join(directory, `${name}.receipt.json`);
  const markerPath = join(directory, `${name}.started`);
  let marker: Record<string, unknown>;
  let json: string;
  try {
    marker = readStageMarker(directory, name).parsed;
    json = readFileBoundedNoFollow(artifactPath, MAX_STAGE_ARTIFACT_BYTES);
    JSON.parse(json);
  } catch {
    throw new Error(
      `${name} legacy artifact is invalid; manual reconciliation required`,
    );
  }
  // Never adopt a missing receipt from a new-format attempt. A marker bearing
  // legacyAdoption is a restart of an interrupted migration.
  if (
    marker.investigationId !== investigationId ||
    (marker.attemptId !== undefined && marker.legacyAdoption !== true) ||
    (marker.legacyAdoption === true &&
      (typeof marker.attemptId !== "string" ||
        !UUID_V4_PATTERN.test(marker.attemptId)))
  ) {
    throw new Error(
      `${name} legacy artifact metadata is invalid; manual reconciliation required`,
    );
  }
  const adoptionId =
    typeof marker.attemptId === "string" ? marker.attemptId : randomUUID();
  durableWrite(
    markerPath,
    JSON.stringify({ ...marker, attemptId: adoptionId, legacyAdoption: true }),
  );
  durableWrite(
    receiptPath,
    JSON.stringify({
      investigationId,
      attemptId: adoptionId,
      stage: name,
      sha256: digestText(json),
      legacyAdoption: true,
    } satisfies StageReceipt),
  );
}

/** Reserve a numbered Replay Reservation before removing the unchanged interrupted stage marker. */
export function reserveStageReplay(
  directory: string,
  investigationId: string,
  stage: PrWorkflowStage,
  markerBytes: string,
  maxReplays: number,
): { replay: number } {
  const markerPath = join(directory, `${stage}.started`);
  let replay = 0;
  for (let slot = 1; slot <= maxReplays; slot++) {
    const path = join(directory, `replay-${stage}-${slot}.json`);
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      writeFileSync(
        fd,
        JSON.stringify({
          investigationId,
          stage,
          replay: slot,
          marker: markerBytes,
          authorizedAt: new Date().toISOString(),
        }),
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    replay = slot;
    break;
  }
  if (!replay) {
    throw new Error(
      "Stage replay limit reached; manual reconciliation required",
    );
  }
  const dirFd = openSync(directory, "r");
  try {
    fsyncSync(dirFd);
    if (readFileBoundedNoFollow(markerPath, MAX_METADATA_BYTES) !== markerBytes) {
      throw new Error("Stage marker changed during recovery");
    }
    unlinkSync(markerPath);
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
  return { replay };
}

export function writeExecutionReconciliation(
  directory: string,
  investigationId: string,
): void {
  durableWrite(
    join(directory, "execution-reconciliation.json"),
    JSON.stringify({
      investigationId,
      reconciledAt: new Date().toISOString(),
    }),
  );
}

export function isValidDependencyStatusPair(
  value: unknown,
): value is DependencyStatusPair {
  return (
    isPlainObject(value) &&
    typeof value.base === "string" &&
    DEPENDENCY_CHECK_VALUES.has(value.base) &&
    typeof value.candidate === "string" &&
    DEPENDENCY_CHECK_VALUES.has(value.candidate)
  );
}

/** Prefer structured dependencyStatus on blocked prepare.json; fall back to legacy reason parsing. */
export function resolveBlockedPrepareReason(preparation: {
  reason?: unknown;
  dependencyStatus?: unknown;
}): BlockedPrepareReason {
  let checks: DependencyCheck[] = [];
  if (isValidDependencyStatusPair(preparation.dependencyStatus)) {
    checks = [
      preparation.dependencyStatus.base,
      preparation.dependencyStatus.candidate,
    ];
  } else if (typeof preparation.reason === "string") {
    const matches = LEGACY_DEPENDENCY_REASON_PATTERN.exec(preparation.reason);
    if (matches) {
      checks = [
        matches[1] as DependencyCheck,
        matches[2] as DependencyCheck,
      ];
    }
  }
  if (checks.includes("infrastructure_error")) return "infrastructure_error";
  if (checks.includes("missing_dependency")) return "missing_dependency";
  if (checks.includes("validation_failed")) return "validation_failed";
  return "preparation_error";
}

/** Ensure selected scenarios and generated tests form an exact 1:1 unique mapping. */
export function validateGeneratedSelectionAlignment(
  selection: ScenarioSelection,
  generated: ReadonlyArray<GeneratedScenarioMapping>,
  errorMessage = "Generated scenario mismatch",
): Set<string> {
  if (!Array.isArray(generated) || !Array.isArray(selection.selected)) {
    throw new Error(errorMessage);
  }
  const selectedIds = new Set(selection.selected.map((item) => item.scenario.id));
  if (
    selectedIds.size !== selection.selected.length ||
    generated.length !== selectedIds.size
  ) {
    throw new Error(errorMessage);
  }
  const scenarioIds = new Set<string>();
  const paths = new Set<string>();
  for (const entry of generated) {
    if (
      !entry ||
      !selectedIds.has(entry.scenarioId) ||
      scenarioIds.has(entry.scenarioId) ||
      !entry.test ||
      !isNonEmptyString(entry.test.path, 4096) ||
      paths.has(entry.test.path)
    ) {
      throw new Error(errorMessage);
    }
    scenarioIds.add(entry.scenarioId);
    paths.add(entry.test.path);
  }
  return paths;
}
