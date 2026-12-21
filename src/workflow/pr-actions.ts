import { appendFileSync } from "node:fs";
import type { ModelProvider } from "@future-agi/omega-core";
import { fetchPrEvidence, type GitHubRead } from "../github/pr-evidence.js";
import { analyzeScenarios } from "../scenarios/analyst.js";
import { generateScenarioTests } from "../scenarios/generate.js";
import type { TirionWorkerOptions } from "../sandbox/tirion-worker.js";
import {
  DependencyPreparationError,
  prepareOfflineDependencyCache,
} from "../runner/dependency-cache.js";
import { runSeparateExecutions } from "../runner/separate-executions.js";
import { serializeFailure } from "../diagnostics/failure.js";
import type { PrWorkflowActions, PrWorkflowInput } from "./pr-workflow.js";

/** Compose real adapters; the caller supplies credentials and a locally prepared trusted repository. */
export function createPrWorkflowActions(
  input: PrWorkflowInput,
  read: GitHubRead,
  model: ModelProvider,
  worker: Omit<TirionWorkerOptions, "prompt">,
  usagePath?: string,
  maxModelCalls = 2,
): PrWorkflowActions {
  return {
    collect: () => fetchPrEvidence(input.repository, input.number, read),
    prepare: async (options, evidence) => {
      if (!options.dependencySeed)
        return {
          status: "blocked",
          reason: "Trusted Maven seed not configured",
        };
      try {
        const cache = await prepareOfflineDependencyCache(
          {
            repository: options.localRepository,
            dataDirectory: options.dataDirectory,
            baseSha: evidence.baseSha,
            headSha: evidence.headSha,
            image: options.image,
            timeoutMs: options.timeoutMs,
          },
          options.dependencySeed,
        );
        return {
          status: "ready",
          cache: cache.cache,
          baseSha: cache.baseSha,
          headSha: cache.headSha,
          image: cache.image,
        };
      } catch (error) {
        if (error instanceof DependencyPreparationError)
          return {
            status: "blocked",
            reason: `Dependency validation: base=${error.base}, candidate=${error.candidate}`,
            directory: error.directory,
          };
        const failure = serializeFailure(error);
        return {
          status: "blocked",
          reason: `Dependency preparation failed before validation: ${failure.name}: ${failure.message}`,
          error: failure,
        };
      }
    },
    analyze: (evidence, maxScenarios) =>
      analyzeScenarios(
        evidence,
        model,
        maxScenarios,
        usagePath
          ? (entry) =>
              appendFileSync(
                usagePath,
                JSON.stringify({
                  timestamp: new Date().toISOString(),
                  ...entry,
                }) + "\n",
                { mode: 0o600 },
              )
          : undefined,
        maxModelCalls,
      ),
    generate: (evidence, selection) =>
      generateScenarioTests(evidence, selection, worker),
    execute: async (options, evidence, tests, investigationId, cache) => {
      if (cache.status !== "ready")
        throw new Error("Dependency preparation blocked");
      const result = await runSeparateExecutions(
        {
          repository: options.localRepository,
          dataDirectory: options.dataDirectory,
          baseSha: evidence.baseSha,
          headSha: evidence.headSha,
          image: options.image,
          cache: cache.cache,
          cacheType: "bind",
          timeoutMs: options.timeoutMs,
          tests,
        },
        undefined,
        investigationId,
      );
      const summary = ({
        code,
        timedOut,
      }: {
        code: number | null;
        timedOut: boolean;
      }) => ({ code, timedOut });
      return {
        suites: {
          revisions: result.suites.revisions,
          base: summary(result.suites.base),
          candidate: summary(result.suites.candidate),
        },
        generated: {
          revisions: result.generated.revisions,
          base: summary(result.generated.base),
          candidate: summary(result.generated.candidate),
          outcomes: result.generated.outcomes,
        },
      };
    },
  };
}
