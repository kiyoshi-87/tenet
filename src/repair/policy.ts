import { posix } from "node:path";
import { WORKER_LIMITS } from "../config.js";
import type { Finding } from "../investigation/investigator.js";
import { compareWorkspaceNames } from "../sandbox/string-order.js";
import type { WorkspaceSnapshot } from "../sandbox/workspace-snapshot.js";

export const MAX_REPAIR_ATTEMPTS = 2;
export const MAX_ALLOWED_REPAIR_FILES = 20;

export class TestIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestIntegrityError";
  }
}

export interface RepairAuthorization {
  enabled: boolean;
  repository: string;
  allowedFiles: readonly string[];
  maxAttempts?: number;
  authorizedAt?: string;
  shiftStartedAt?: string;
}

export interface AuthorizedRepairPolicy {
  repository: string;
  allowedFiles: readonly string[];
  maxAttempts: number;
  authorizedAt: string;
  shiftStartedAt: string;
}

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function parseUtcTimestamp(value: string | undefined): number | undefined {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  const normalized = new Date(ms).toISOString();
  if (!normalized.startsWith(value.slice(0, 19))) return undefined;
  return ms;
}

export interface RepairEdit {
  path: string;
  content: string;
}

export const DEFAULT_REPAIR_AUTHORIZATION: Readonly<RepairAuthorization> = Object.freeze({
  enabled: false,
  repository: "",
  allowedFiles: Object.freeze([]),
  maxAttempts: MAX_REPAIR_ATTEMPTS,
});

const UNSAFE_SEGMENT_PATTERN =
  /^(?:auth|authentication|authorization|oauth|jwt|login|sso|passwd|password|credential|credentials|secret|secrets|token|tokens|rbac|acl|payment|payments|billing|stripe|paypal|card|wallet|charge|charges|migration|migrations|flyway|liquibase|security|crypto|cipher|tls|ssl|cert|certs|key|keys)$/i;

const TEST_FILE_PATTERN = /(?:Test|Tests|IT)\.java$/;

function splitIdentifierWords(segment: string): string[] {
  const withoutExt = segment.replace(/\.[^.]+$/, "");
  return withoutExt
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
}

/**
 * Validate a single candidate path for bounded production-code repair.
 * Rejects traversal, wildcards, test files, build config, dotfiles, and sensitive domains.
 */
export function validateRepairPath(path: string): string {
  if (
    !path ||
    path.trim() !== path ||
    path.includes("\\") ||
    /[\0-\x1f\x7f]/.test(path) ||
    /[*?[\]{}]/.test(path) ||
    posix.isAbsolute(path) ||
    posix.normalize(path) !== path
  ) {
    throw new Error(`Invalid repair path: ${JSON.stringify(path)}`);
  }
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || part.startsWith("."))) {
    throw new Error(`Unsafe repair path segment: ${path}`);
  }
  if (!path.startsWith("src/main/")) {
    throw new Error(`Repair path must be under src/main/: ${path}`);
  }
  const fileName = parts.at(-1);
  if (!fileName) {
    throw new Error(`Invalid repair path: ${JSON.stringify(path)}`);
  }
  if (TEST_FILE_PATTERN.test(fileName)) {
    throw new Error(`Repair path cannot target test files: ${path}`);
  }
  for (const part of parts) {
    for (const word of splitIdentifierWords(part)) {
      if (UNSAFE_SEGMENT_PATTERN.test(word)) {
        throw new Error(`Repair path targets restricted domain (${word}): ${path}`);
      }
    }
  }
  return path;
}

/**
 * Authorize repair strictly before invoking Tirion or Maven.
 * Defaults to report-only unless repository-scoped opt-in, exact confirmed regression,
 * reproducible matching rerun signature, and bounded safe allowlist all pass.
 */
export function authorizeRepair(input: {
  authorization?: RepairAuthorization;
  repository: string;
  finding: Finding;
  expectedFailureSignature?: string;
}): { authorized: true; policy: AuthorizedRepairPolicy } | { authorized: false; reason: string } {
  const { authorization, repository, finding, expectedFailureSignature } = input;
  if (!authorization || authorization.enabled !== true) {
    return { authorized: false, reason: "Repair is disabled (report-only mode)" };
  }
  const authorizedAtMs = parseUtcTimestamp(authorization.authorizedAt);
  const shiftStartedAtMs = parseUtcTimestamp(authorization.shiftStartedAt);
  if (
    authorizedAtMs === undefined ||
    shiftStartedAtMs === undefined ||
    !authorization.authorizedAt ||
    !authorization.shiftStartedAt
  ) {
    return {
      authorized: false,
      reason: "Repair authorization requires valid ISO-8601 UTC authorizedAt and shiftStartedAt timestamps",
    };
  }
  if (authorizedAtMs > shiftStartedAtMs) {
    return {
      authorized: false,
      reason: "Repair must be authorized before the shift starts (authorizedAt > shiftStartedAt)",
    };
  }
  if (!repository || !authorization.repository || authorization.repository !== repository) {
    return {
      authorized: false,
      reason: `Repair authorization repository mismatch (expected ${repository || "<empty>"})`,
    };
  }
  if (finding.classification !== "confirmed_regression") {
    return {
      authorized: false,
      reason: `Repair requires confirmed_regression finding (got ${finding.classification})`,
    };
  }
  const outcome = finding.outcome;
  if (
    outcome.base !== "passed" ||
    outcome.candidate !== "test_failure" ||
    !outcome.failureSignature?.trim() ||
    !outcome.rerun ||
    outcome.rerun.base !== "passed" ||
    outcome.rerun.candidate !== "test_failure" ||
    !outcome.rerun.failureSignature?.trim() ||
    outcome.failureSignature !== outcome.rerun.failureSignature
  ) {
    return {
      authorized: false,
      reason: "Finding lacks reproducible base-pass/candidate-fail evidence with matching signature",
    };
  }
  if (expectedFailureSignature !== undefined && expectedFailureSignature !== outcome.failureSignature) {
    return {
      authorized: false,
      reason: "Expected failure signature does not match confirmed finding",
    };
  }
  if (finding.supportingEvidence.length === 0 || finding.contradictingEvidence.length > 0) {
    return {
      authorized: false,
      reason: "Repair requires unambiguous supporting intent evidence without contradictions",
    };
  }
  if (!Array.isArray(authorization.allowedFiles) || authorization.allowedFiles.length === 0) {
    return { authorized: false, reason: "Repair allowlist must name at least one production file" };
  }
  if (authorization.allowedFiles.length > MAX_ALLOWED_REPAIR_FILES) {
    return {
      authorized: false,
      reason: `Repair allowlist exceeds maximum of ${MAX_ALLOWED_REPAIR_FILES} files`,
    };
  }
  const uniqueAllowed = new Set<string>();
  for (const rawPath of authorization.allowedFiles) {
    try {
      uniqueAllowed.add(validateRepairPath(rawPath));
    } catch (error) {
      return {
        authorized: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const requestedAttempts = authorization.maxAttempts ?? MAX_REPAIR_ATTEMPTS;
  if (!Number.isSafeInteger(requestedAttempts) || requestedAttempts < 1) {
    return { authorized: false, reason: "Invalid repair maxAttempts value" };
  }
  const maxAttempts = Math.min(requestedAttempts, MAX_REPAIR_ATTEMPTS);
  return {
    authorized: true,
    policy: {
      repository,
      allowedFiles: [...uniqueAllowed].sort(compareWorkspaceNames),
      maxAttempts,
      authorizedAt: authorization.authorizedAt,
      shiftStartedAt: authorization.shiftStartedAt,
    },
  };
}

/** Validate worker-proposed edits against the allowlist and existing workspace files. */
export function validateRepairEdits(
  edits: readonly RepairEdit[],
  allowedFiles: readonly string[],
  existingPaths: ReadonlySet<string>,
): RepairEdit[] {
  if (edits.length === 0) throw new Error("Repair produced no edits");
  const allowed = new Set(allowedFiles.map(validateRepairPath));
  const seen = new Set<string>();
  const normalized: RepairEdit[] = [];
  for (const edit of edits) {
    const path = validateRepairPath(edit.path);
    if (seen.has(path)) throw new Error(`Duplicate repair edit path: ${path}`);
    if (!allowed.has(path)) throw new Error(`Out-of-scope repair edit: ${path}`);
    if (!existingPaths.has(path)) throw new Error(`Repair target does not exist: ${path}`);
    if (
      typeof edit.content !== "string" ||
      edit.content.length === 0 ||
      edit.content.includes("\0") ||
      Buffer.byteLength(edit.content, "utf8") > WORKER_LIMITS.contentBytes
    ) {
      throw new Error(`Invalid repair content for ${path}`);
    }
    seen.add(path);
    normalized.push({ path, content: edit.content });
  }
  return normalized.sort((a, b) => compareWorkspaceNames(a.path, b.path));
}

/** Independently enforce zero additions, deletions, mode/type changes, or out-of-scope/test edits. */
export function verifySnapshotBoundary(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  allowedFiles: readonly string[],
  frozenTestPaths: ReadonlySet<string> = new Set(),
): { changedFiles: string[] } {
  const allowed = new Set(allowedFiles);
  for (const path of after.keys()) {
    if (!before.has(path)) {
      if (frozenTestPaths.has(path) || path.startsWith("src/test/") || path.includes("/src/test/")) {
        throw new TestIntegrityError(`Unexpected test file added during repair: ${path}`);
      }
      throw new Error(`Unexpected workspace addition outside repair scope: ${path}`);
    }
  }
  const changedFiles: string[] = [];
  for (const [path, oldEntry] of before) {
    const current = after.get(path);
    if (!current) {
      if (frozenTestPaths.has(path) || path.startsWith("src/test/") || path.includes("/src/test/")) {
        throw new TestIntegrityError(`Test file deleted during repair: ${path}`);
      }
      throw new Error(`Unexpected workspace deletion outside repair scope: ${path}`);
    }
    if (
      current.type === oldEntry.type &&
      current.mode === oldEntry.mode &&
      current.digest === oldEntry.digest
    ) {
      continue;
    }
    if (frozenTestPaths.has(path) || path.startsWith("src/test/") || path.includes("/src/test/")) {
      throw new TestIntegrityError(`Test file modified during repair: ${path}`);
    }
    if (!allowed.has(path)) {
      throw new Error(`Out-of-scope file modified during repair: ${path}`);
    }
    if (oldEntry.type !== "file" || current.type !== "file") {
      throw new Error(`File type changed during repair: ${path}`);
    }
    if (oldEntry.mode !== current.mode) {
      throw new Error(`File mode changed during repair: ${path}`);
    }
    changedFiles.push(path);
  }
  return { changedFiles: changedFiles.sort(compareWorkspaceNames) };
}
