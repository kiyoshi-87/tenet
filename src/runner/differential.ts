import {
  constants,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { restoreFrozenTest } from "../sandbox/frozen-test.js";
import { runOfflineMaven } from "./maven-runner.js";
import type { DifferentialOptions, FrozenTest, MavenExecutor, ProcessResult } from "../contracts/index.js";
export type { DifferentialOptions, MavenExecutor } from "../contracts/index.js";
import { validateTestEdits } from "../sandbox/test-edit-policy.js";
import { rejectExistingGeneratedReport } from "./maven-outcome.js";
import { isDirectoryNoFollow, openReadNoFollow } from "../storage/fs.js";

function overlaps(a: string, b: string): boolean {
  const rel = relative(a, b);
  return (
    rel === "" ||
    (!rel.startsWith(".." + "/") && rel !== ".." && !isAbsolute(rel))
  );
}

export function materializeFrozenTests(root: string, tests: readonly FrozenTest[]): void {
  for (const artifact of tests) {
    const bytes = restoreFrozenTest(artifact);
    const path = join(root, artifact.path);
    let current = root;
    for (const part of dirname(artifact.path).split("/")) {
      current = join(current, part);
      try {
        mkdirSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!isDirectoryNoFollow(current))
        throw new Error(`Unsafe test directory: ${artifact.path}`);
    }
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o644,
    );
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
  }
}

export function verifyFrozenTests(root: string, tests: readonly FrozenTest[]): void {
  for (const artifact of tests) {
    const path = join(root, artifact.path);
    let current = root;
    for (const part of dirname(artifact.path).split("/")) {
      current = join(current, part);
      if (!isDirectoryNoFollow(current))
        throw new Error(`Test directory changed: ${artifact.path}`);
    }
    const fd = openReadNoFollow(path);
    try {
      if (!readFileSync(fd).equals(restoreFrozenTest(artifact)))
        throw new Error(`Frozen test changed: ${artifact.path}`);
    } finally {
      closeSync(fd);
    }
  }
}

/** Inputs must be separate disposable workspaces; results are raw process outcomes, not classifications. */
export async function runDifferential(
  options: DifferentialOptions,
  execute: MavenExecutor = runOfflineMaven,
): Promise<{ base: ProcessResult; candidate: ProcessResult }> {
  return runInWorkspaces(options, execute, false);
}

export async function runExistingDifferential(
  options: Omit<DifferentialOptions, "tests">,
  execute: MavenExecutor = runOfflineMaven,
): Promise<{ base: ProcessResult; candidate: ProcessResult }> {
  return runInWorkspaces({ ...options, tests: [] }, execute, true);
}

async function runInWorkspaces(options: DifferentialOptions, execute: MavenExecutor, existingOnly: boolean): Promise<{ base: ProcessResult; candidate: ProcessResult }> {
  const base = realpathSync(options.base);
  const candidate = realpathSync(options.candidate);
  const cache =
    options.cacheType === "volume"
      ? options.cache
      : realpathSync(options.cache);
  if (
    overlaps(base, candidate) ||
    overlaps(candidate, base) ||
    (options.cacheType !== "volume" &&
      (overlaps(base, cache) ||
        overlaps(cache, base) ||
        overlaps(candidate, cache) ||
        overlaps(cache, candidate)))
  ) {
    throw new Error("Workspaces and cache must be separate");
  }
  if (existingOnly)
    return runExistingSuites(options, execute, base, candidate, cache);
  validateTestEdits(
    options.tests.map(({ path }) => ({
      path,
      kind: "added",
      fileType: "regular",
    })),
    new Set(),
  );
  // Verify every artifact before changing either workspace.
  options.tests.forEach(restoreFrozenTest);
  for (const test of options.tests) {
    rejectExistingGeneratedReport(base, test.path);
    rejectExistingGeneratedReport(candidate, test.path);
  }
  materializeFrozenTests(base, options.tests);
  materializeFrozenTests(candidate, options.tests);
  const settings = {
    image: options.image,
    cache,
    cacheType: options.cacheType,
    timeoutMs: options.timeoutMs,
  };
  verifyFrozenTests(base, options.tests);
  const baseResult = await execute({
    ...settings,
    workspace: base,
    ...(options.investigationId
      ? {
          identity: {
            investigationId: options.investigationId,
            role: "base" as const,
          },
        }
      : {}),
  });
  verifyFrozenTests(base, options.tests);
  verifyFrozenTests(candidate, options.tests);
  const candidateResult = await execute({
    ...settings,
    workspace: candidate,
    ...(options.investigationId
      ? {
          identity: {
            investigationId: options.investigationId,
            role: "candidate" as const,
          },
        }
      : {}),
  });
  verifyFrozenTests(candidate, options.tests);
  return { base: baseResult, candidate: candidateResult };
}

async function runExistingSuites(options: DifferentialOptions, execute: MavenExecutor, base: string, candidate: string, cache: string): Promise<{ base: ProcessResult; candidate: ProcessResult }> {
  const settings = { image: options.image, cache, cacheType: options.cacheType, timeoutMs: options.timeoutMs };
  const baseResult = await execute({ ...settings, workspace: base, ...(options.investigationId ? { identity: { investigationId: options.investigationId, role: "base" as const } } : {}) });
  const candidateResult = await execute({ ...settings, workspace: candidate, ...(options.investigationId ? { identity: { investigationId: options.investigationId, role: "candidate" as const } } : {}) });
  return { base: baseResult, candidate: candidateResult };
}
