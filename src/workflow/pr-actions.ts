import { appendFileSync } from "node:fs";
import type { ModelProvider } from "@future-agi/omega-core";
import { fetchPrEvidence, type GitHubRead } from "../github/pr-evidence.js";
import { analyzeScenarios } from "../scenarios/analyst.js";
import { readGenerationContext } from "../scenarios/context.js";
import { generateScenarioTests } from "../scenarios/generate.js";
import type { TirionWorkerOptions } from "../sandbox/tirion-worker.js";
import {
  DependencyPreparationError,
  prepareOfflineDependencyCache,
} from "../runner/dependency-cache.js";
import { runSeparateExecutions } from "../runner/separate-executions.js";
import { investigate, type GeneratedOutcome } from "../investigation/investigator.js";
import { serializeFailure } from "../diagnostics/failure.js";
import type { PrWorkflowActions, PrWorkflowInput } from "./pr-workflow.js";

function hasMatchingRevision(value: unknown, baseSha: string, headSha: string): boolean {
  if (!value || typeof value !== "object") return false;
  const rev = value as { baseSha?: unknown; headSha?: unknown };
  return rev.baseSha === baseSha && rev.headSha === headSha;
}

function readExecutionOutcomes(execution: unknown, baseSha: string, headSha: string): GeneratedOutcome[] {
  if (!execution || typeof execution !== "object") throw new Error("Investigation execution revision mismatch");
  const generated = (execution as { generated?: unknown }).generated;
  if (!generated || typeof generated !== "object") throw new Error("Investigation execution revision mismatch");
  const { revisions, rerun, outcomes } = generated as { revisions?: unknown; rerun?: unknown; outcomes?: unknown };
  if (!hasMatchingRevision(revisions, baseSha, headSha)) throw new Error("Investigation execution revision mismatch");
  if (rerun !== undefined) {
    const rerunRevisions = rerun && typeof rerun === "object" ? (rerun as { revisions?: unknown }).revisions : undefined;
    if (!hasMatchingRevision(rerunRevisions, baseSha, headSha)) throw new Error("Investigation execution revision mismatch");
  }
  if (!Array.isArray(outcomes)) throw new Error("Investigation execution revision mismatch");
  return outcomes as GeneratedOutcome[];
}

/** Compose real adapters; the caller supplies credentials and a locally prepared trusted repository. */
export function createPrWorkflowActions(
  input: PrWorkflowInput,
  read: GitHubRead,
  model: ModelProvider,
  worker: Omit<TirionWorkerOptions, "prompt">,
  usagePath?: string,
  maxModelCalls = 2,
): PrWorkflowActions {
  const logUsage = usagePath
    ? (entry: Record<string, unknown>) =>
        appendFileSync(
          usagePath,
          JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + "\n",
          { mode: 0o600 },
        )
    : undefined;
  return {
    collect: () => fetchPrEvidence(input.repository, input.number, read),
    prepare: async (options, evidence, investigationId) => {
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
            ...(investigationId ? { investigationId } : {}),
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
            dependencyStatus: { base: error.base, candidate: error.candidate },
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
      analyzeScenarios(evidence, model, maxScenarios, logUsage, maxModelCalls),
    generate: (evidence, selection) => {
      const context = readGenerationContext(
        input.localRepository,
        evidence.baseSha,
        evidence.headSha,
        evidence.diff,
      );
      return generateScenarioTests(evidence, selection, worker, undefined, context);
    },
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
          ...(result.generated.rerun ? { rerun: { revisions: result.generated.rerun.revisions, base: summary(result.generated.rerun.base), candidate: summary(result.generated.rerun.candidate) } } : {}),
        },
      };
    },
    investigate: async (evidence, selection, generated, execution) => {
      const outcomes = readExecutionOutcomes(execution, evidence.baseSha, evidence.headSha);
      const findings = await investigate(
        evidence,
        selection,
        generated,
        outcomes,
        model,
        logUsage ? (entry) => logUsage({ stage: "investigate", ...entry }) : undefined,
        maxModelCalls,
      );
      return { status: "complete", findings };
    },
  };
}
