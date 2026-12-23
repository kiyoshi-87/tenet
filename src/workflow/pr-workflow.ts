import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import type { PrEvidence } from "../github/pr-evidence.js";
import type { ScenarioSelection } from "../scenarios/selection.js";
import type { CommandExecutor, FrozenTest } from "../contracts/index.js";
import { reconcileMavenContainer } from "../runner/maven-runner.js";
import { restoreFrozenTest } from "../sandbox/frozen-test.js";
import { redactSecrets, redactValue, serializeFailure, type FailureRecord } from "../diagnostics/failure.js";
import {
  PR_WORKFLOW_STAGES,
  adoptLegacyStageArtifact,
  assertEvidenceIdentity,
  createStageMarker,
  initializeInvestigationRecord,
  loadVerifiedStageArtifact,
  readInvestigationId,
  readStageMarker,
  readVerifiedCheckpoint,
  validateGeneratedSelectionAlignment,
  verifyStageArtifact,
  writeAttemptRecord,
  writeCheckpoint,
  writeExecutionReconciliation,
  writeStageArtifactWithReceipt,
  type DependencyStatusPair,
  type PrWorkflowStage,
} from "./investigation-record.js";

export interface PrWorkflowInput {
  repository: string;
  number: number;
  localRepository: string;
  dataDirectory: string;
  image: string;
  cache: string;
  cacheType?: "bind" | "volume";
  timeoutMs: number;
  maxScenarios: number;
  configurationIdentity?: string;
  dependencySeed?: string;
  expectedRevision?: { baseSha: string; headSha: string };
}
export interface PrWorkflowActions {
  collect(): Promise<PrEvidence>;
  prepare(input: PrWorkflowInput, evidence: PrEvidence, investigationId?: string): Promise<PreparedCache>;
  analyze(
    evidence: PrEvidence,
    maxScenarios: number,
  ): Promise<ScenarioSelection>;
  generate(
    evidence: PrEvidence,
    selection: ScenarioSelection,
  ): Promise<
    Array<{ scenarioId: string; test: FrozenTest; evidenceDirectory: string }>
  >;
  execute(
    input: PrWorkflowInput,
    evidence: PrEvidence,
    tests: FrozenTest[],
    investigationId: string,
    cache: PreparedCache,
  ): Promise<unknown>;
  investigate?(
    evidence: PrEvidence,
    selection: ScenarioSelection,
    generated: Array<{ scenarioId: string; test: FrozenTest; evidenceDirectory: string }>,
    execution: unknown,
  ): Promise<unknown>;
}
export type PreparedCache =
  | {
      status: "ready";
      cache: string;
      baseSha: string;
      headSha: string;
      image: string;
    }
  | {
      status: "blocked";
      reason: string;
      dependencyStatus?: DependencyStatusPair;
      directory?: string;
      error?: FailureRecord;
    };

/** Remove only containers belonging to an interrupted execution; do not restart it automatically. */
export async function reconcilePrExecution(
  directory: string,
  execute?: CommandExecutor,
): Promise<void> {
  const investigationId = readInvestigationId(directory);
  const started = readStageMarker(directory, "execute").parsed;
  if (investigationId !== started.investigationId)
    throw new Error("Investigation identity mismatch");
  await reconcileMavenContainer(
    { investigationId, role: "base" },
    execute,
  );
  await reconcileMavenContainer(
    { investigationId, role: "candidate" },
    execute,
  );
  writeExecutionReconciliation(directory, investigationId);
}

/** Persist stage results before checkpointing; uncertain in-flight operations block rather than replay. */
export async function runPrWorkflow(
  directory: string,
  input: PrWorkflowInput,
  actions: PrWorkflowActions,
  options: {
    resume?: boolean;
    stopAfter?: "collect" | "analyze" | "generate";
    /**
     * One-time legacy migration, only after an operator independently verifies
     * every legacy artifact against trusted evidence and audits the checkpoint,
     * identity, input, and any external side effects. Legacy bytes have no
     * recorded hashes, so their integrity cannot be established by this code.
     * Keep a backup and stop all other workers before using this option. It
     * anchors the verified current bytes for future resumes; it cannot prove
     * that those bytes are original. Uncheckpointed or in-flight work is not
     * adopted and still requires reconciliation. Use only with resume: true.
     */
    adoptLegacyArtifacts?: boolean;
  } = {},
) {
  if (options.adoptLegacyArtifacts && !options.resume)
    throw new Error("Legacy artifact adoption requires resume");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const checkpointPath = join(directory, "checkpoint.json");
  if (!options.resume && readdirSync(directory).length !== 0)
    throw new Error("Investigation directory is not empty");
  if (options.resume && !existsSync(checkpointPath))
    throw new Error("Investigation checkpoint is missing");
  const resumed = options.resume ? readVerifiedCheckpoint(directory, input) : undefined;
  const saved = resumed?.saved;
  const identity = resumed?.identity ?? initializeInvestigationRecord(directory, input);
  const { investigationId, fingerprint } = identity;
  // A receipt is written only after the artifact has reached durable storage. A
  // crash between those writes is deliberately ambiguous and requires review.
  if (saved) {
    for (const name of PR_WORKFLOW_STAGES) {
      const artifactPath = join(directory, `${name}.json`);
      const receiptPath = join(directory, `${name}.receipt.json`);
      const markerPath = join(directory, `${name}.started`);
      const completed = saved.checkpoint.completedNodeIds.includes(name);
      if (options.adoptLegacyArtifacts && completed && existsSync(artifactPath) &&
          !existsSync(receiptPath) && existsSync(markerPath)) {
        adoptLegacyStageArtifact(directory, investigationId, name);
      }
      if (completed || existsSync(artifactPath) || existsSync(receiptPath)) {
        verifyStageArtifact(directory, investigationId, name);
      }
    }
  }
  if (saved && existsSync(join(directory, "collect.json"))) {
    assertEvidenceIdentity(loadVerifiedStageArtifact<PrEvidence>(directory, investigationId, "collect"), input);
  }
  const attemptId = randomUUID();
  const startedAt = new Date().toISOString();
  writeAttemptRecord(directory, { investigationId, attemptId, startedAt, resumed: !!saved });
  const load = <T>(stageName: PrWorkflowStage): T =>
    loadVerifiedStageArtifact<T>(directory, investigationId, stageName);
  const stage = async (name: PrWorkflowStage, run: () => Promise<unknown>) => {
    const artifact = join(directory, `${name}.json`);
    if (existsSync(artifact)) {
      verifyStageArtifact(directory, investigationId, name);
      return { artifact: name };
    }
    createStageMarker(directory, investigationId, attemptId, name);
    let value: unknown;
    try {
      value = await run();
    } catch (error) {
      appendFileSync(
        join(directory, "errors.jsonl"),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          investigationId,
          stage: name,
          error: serializeFailure(error),
        }) + "\n",
        { mode: 0o600 },
      );
      throw error;
    }
    writeStageArtifactWithReceipt(directory, investigationId, attemptId, name, value);
    return { artifact: name };
  };
  const collect = tool({
    name: "collect_pr",
    description: "Collect pinned PR evidence.",
    inputSchema: {},
    execute: () =>
      stage("collect", async () => {
        const evidence = await actions.collect();
        assertEvidenceIdentity(evidence, input);
        return evidence;
      }),
  });
  const prepare = tool({
    name: "prepare_dependencies",
    description: "Prepare and validate an offline cache.",
    inputSchema: {},
    execute: () =>
      stage("prepare", async () => {
        const evidence = load<PrEvidence>("collect");
        const cache = await actions.prepare(input, evidence, investigationId);
        if (
          cache.status === "ready" &&
          (cache.baseSha !== evidence.baseSha ||
            cache.headSha !== evidence.headSha ||
            cache.image !== input.image ||
            !cache.cache)
        )
          throw new Error("Dependency cache identity mismatch");
        if (cache.status !== "ready" && cache.status !== "blocked")
          throw new Error("Invalid dependency cache status");
        return cache;
      }),
  });
  const analyze = tool({
    name: "analyze_pr",
    description: "Analyze evidence with Omega.",
    inputSchema: {},
    execute: () =>
      stage("analyze", () => {
        if (load<PreparedCache>("prepare").status !== "ready")
          throw new Error("Dependency preparation blocked; see prepare.json");
        return actions.analyze(load<PrEvidence>("collect"), input.maxScenarios);
      }),
  });
  const generate = tool({
    name: "generate_tests",
    description: "Generate frozen tests.",
    inputSchema: {},
    execute: () =>
      stage("generate", async () => {
        const selection = load<ScenarioSelection>("analyze");
        if (
          !selection.selected.length ||
          selection.selected.length > input.maxScenarios
        )
          throw new Error("No testable selected scenarios");
        const tests = await actions.generate(
          load<PrEvidence>("collect"),
          selection,
        );
        validateGeneratedSelectionAlignment(selection, tests);
        tests.forEach(({ test }) => restoreFrozenTest(test));
        return tests;
      }),
  });
  const execute = tool({
    name: "execute_tests",
    description: "Execute pinned suites and frozen tests.",
    inputSchema: {},
    execute: () =>
      stage("execute", async () => {
        const tests = load<Array<{ test: FrozenTest }>>("generate").map(
          (entry) => entry.test,
        );
        tests.forEach(restoreFrozenTest);
        const cache = load<PreparedCache>("prepare");
        if (cache.status !== "ready")
          throw new Error("Dependency preparation blocked");
        return actions.execute(
          input,
          load<PrEvidence>("collect"),
          tests,
          investigationId,
          cache,
        );
      }),
  });
  const investigate = tool({
    name: "investigate_results",
    description: "Investigate execution outcomes and relevant intent.",
    inputSchema: {},
    execute: () => stage("investigate", async () => {
      if (!actions.investigate) return { status: "unavailable", findings: [] };
      return actions.investigate(
        load<PrEvidence>("collect"),
        load<ScenarioSelection>("analyze"),
        load<Array<{ scenarioId: string; test: FrozenTest; evidenceDirectory: string }>>("generate"),
        load<unknown>("execute"),
      );
    }),
  });
  const graph = defineWorkflow({
    id: "pr-investigation",
    name: "Pinned PR investigation",
    steps: [
      inputStep(),
      toolStep("collect", collect),
      toolStep("prepare", prepare),
      toolStep("analyze", analyze),
      toolStep("generate", generate),
      toolStep("execute", execute),
      toolStep("investigate", investigate),
      outputStep("final", { inputFrom: "nodes.investigate" }),
    ],
  }).workflow;
  const drain = new AbortController();
  let recordedOmegaRunId: string | undefined;
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({
      tools: new ToolRegistry()
        .register(collect)
        .register(prepare)
        .register(analyze)
        .register(generate)
        .register(execute)
        .register(investigate),
    }),
    agents: [],
    onEvent(event) {
      if (event.workflowRunId && !recordedOmegaRunId) {
        recordedOmegaRunId = event.workflowRunId;
        writeAttemptRecord(directory, { investigationId, attemptId, startedAt, resumed: !!saved, omegaRunId: recordedOmegaRunId });
      }
      const entry: Record<string, unknown> = {
        timestamp: new Date().toISOString(),
        investigationId,
        attemptId,
        omegaRunId: event.workflowRunId,
        kind: event.kind,
        nodeId: event.nodeId,
      };
      if (event.nodeKind !== undefined) entry.nodeKind = event.nodeKind;
      if (event.superstep !== undefined) entry.superstep = event.superstep;
      if (event.attempt !== undefined) entry.attempt = event.attempt;
      if (event.error !== undefined) entry.error = redactSecrets(event.error);
      if (
        event.metadata !== undefined &&
        (event.kind === "workflow.step.failed" ||
          event.kind === "workflow.step.retrying" ||
          event.kind === "workflow.failed")
      ) {
        entry.metadata = redactValue(event.metadata);
      }
      appendFileSync(
        join(directory, "events.jsonl"),
        JSON.stringify(entry) + "\n",
        { mode: 0o600 },
      );
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        writeCheckpoint(directory, {
          investigationId,
          fingerprint,
          omegaRunId: event.workflowRunId,
          checkpoint: event.checkpoint,
        });
        if (
          !options.resume &&
          options.stopAfter &&
          event.checkpoint.phase === "after_superstep" &&
          event.checkpoint.completedNodeIds.includes(options.stopAfter)
        )
          drain.abort();
      }
    },
  });
  const result = saved
    ? await runner.resume(
        graph,
        { input: saved.checkpoint.state.input },
        { checkpoint: saved.checkpoint },
      )
    : await runner.run(graph, {
        input: { investigationId },
        drain: drain.signal,
      });
  return { investigationId, result };
}
