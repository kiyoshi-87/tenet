import { randomUUID } from "node:crypto";
import type { MavenExecutor, PinnedDifferentialOptions, PreparedRevisions, ProcessResult } from "../contracts/index.js";
import { prepareRevisions } from "../git/revisions.js";
import { runDifferential, runExistingDifferential } from "./differential.js";
import { classifyGeneratedTest } from "./maven-outcome.js";

/** Run existing suites in fresh workspaces, then frozen tests in a separate pair. */
export async function runSeparateExecutions(input: PinnedDifferentialOptions, execute?: MavenExecutor, investigationId: string = randomUUID()): Promise<{
  suites: { revisions: PreparedRevisions; base: ProcessResult; candidate: ProcessResult };
  generated: { revisions: PreparedRevisions; base: ProcessResult; candidate: ProcessResult; outcomes: Array<{ path: string; base: string; candidate: string }> };
}> {
  if (input.tests.length === 0) throw new Error("At least one frozen generated test is required");
  const suites = prepareRevisions(input);
  const suiteResult = await runExistingDifferential({
    base: suites.base, candidate: suites.candidate, image: input.image, cache: input.cache,
    cacheType: input.cacheType, timeoutMs: input.timeoutMs, investigationId,
  }, execute);
  const generated = prepareRevisions(input);
  const generatedResult = await runDifferential({
    base: generated.base, candidate: generated.candidate, image: input.image, cache: input.cache,
    cacheType: input.cacheType, timeoutMs: input.timeoutMs, tests: input.tests, investigationId,
  }, execute);
  const outcomes = input.tests.map((test) => ({
    path: test.path,
    base: classifyGeneratedTest(generated.base, test.path, generatedResult.base),
    candidate: classifyGeneratedTest(generated.candidate, test.path, generatedResult.candidate),
  }));
  return { suites: { revisions: suites, ...suiteResult }, generated: { revisions: generated, ...generatedResult, outcomes } };
}
