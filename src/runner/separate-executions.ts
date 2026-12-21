import { randomUUID } from "node:crypto";
import type { MavenExecutor, PinnedDifferentialOptions, PreparedRevisions, ProcessResult } from "../contracts/index.js";
import { prepareRevisions } from "../git/revisions.js";
import { runDifferential, runExistingDifferential } from "./differential.js";
import { classifyGeneratedTest, generatedFailureEvidence } from "./maven-outcome.js";
import type { ExecutionPair, GeneratedOutcome } from "../investigation/investigator.js";
export type { GeneratedOutcome as GeneratedExecutionOutcome };

function evaluatePair(revisions: PreparedRevisions, testPath: string, result: { base: ProcessResult; candidate: ProcessResult }): ExecutionPair {
  const base = classifyGeneratedTest(revisions.base, testPath, result.base);
  const candidate = classifyGeneratedTest(revisions.candidate, testPath, result.candidate);
  const failure = candidate === "test_failure" ? generatedFailureEvidence(revisions.candidate, testPath, result.candidate) : undefined;
  return { base, candidate, ...(failure ? { failureSignature: failure.signature, failureSummary: failure.summary } : {}) };
}

/** Run existing suites in fresh workspaces, then frozen tests in a separate pair. */
export async function runSeparateExecutions(input: PinnedDifferentialOptions, execute?: MavenExecutor, investigationId: string = randomUUID()): Promise<{
  suites: { revisions: PreparedRevisions; base: ProcessResult; candidate: ProcessResult };
  generated: { revisions: PreparedRevisions; base: ProcessResult; candidate: ProcessResult; outcomes: GeneratedOutcome[]; rerun?: { revisions: PreparedRevisions; base: ProcessResult; candidate: ProcessResult } };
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
  const outcomes: GeneratedOutcome[] = input.tests.map((test) => ({
    path: test.path,
    ...evaluatePair(generated, test.path, generatedResult),
  }));
  const eligible = outcomes.filter(({ base, candidate }) => base === "passed" && candidate === "test_failure");
  let rerun: { revisions: PreparedRevisions; base: ProcessResult; candidate: ProcessResult } | undefined;
  if (eligible.length) {
    const revisions = prepareRevisions(input);
    const result = await runDifferential({
      base: revisions.base, candidate: revisions.candidate, image: input.image, cache: input.cache,
      cacheType: input.cacheType, timeoutMs: input.timeoutMs, tests: input.tests, investigationId,
    }, execute);
    rerun = { revisions, ...result };
    for (const outcome of eligible) {
      outcome.rerun = evaluatePair(revisions, outcome.path, result);
    }
  }
  return { suites: { revisions: suites, ...suiteResult }, generated: { revisions: generated, ...generatedResult, outcomes, ...(rerun ? { rerun } : {}) } };
}
