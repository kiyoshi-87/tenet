import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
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
  type AgentWorkflowCheckpoint,
} from "@future-agi/omega-core";
import type { PrEvidence } from "../github/pr-evidence.js";
import type { ScenarioSelection } from "../scenarios/selection.js";
import type { CommandExecutor, FrozenTest } from "../contracts/index.js";
import { reconcileMavenContainer } from "../runner/maven-runner.js";
import { restoreFrozenTest } from "../sandbox/frozen-test.js";
import { durableWrite, syncDirectory } from "../storage/fs.js";
import { redactSecrets, redactValue, serializeFailure, type FailureRecord } from "../diagnostics/failure.js";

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
  | { status: "blocked"; reason: string; directory?: string; error?: FailureRecord };
type Saved = {
  investigationId: string;
  fingerprint: string;
  checkpoint: AgentWorkflowCheckpoint;
  omegaRunId?: string;
};

export const PR_WORKFLOW_STAGES = ["collect", "prepare", "analyze", "generate", "execute", "investigate"] as const;
export type PrWorkflowStage = (typeof PR_WORKFLOW_STAGES)[number];
export type StageReceipt = {
  investigationId: string;
  attemptId: string;
  stage: PrWorkflowStage;
  sha256: string;
};
const MAX_STAGE_ARTIFACT_BYTES = 16 * 1024 * 1024;
const digest = (content: string) => createHash("sha256").update(content).digest("hex");

export function assertEvidenceIdentity(
  evidence: Pick<PrEvidence, "repository" | "number" | "baseSha" | "headSha">,
  input: Pick<PrWorkflowInput, "repository" | "number" | "expectedRevision">,
): void {
  if (evidence.repository !== input.repository || evidence.number !== input.number ||
      (input.expectedRevision && (evidence.baseSha !== input.expectedRevision.baseSha || evidence.headSha !== input.expectedRevision.headSha)))
    throw new Error("PR evidence identity mismatch");
}

/** Verify a stage's artifact, receipt, and started marker match the given investigation. */
export function verifyStageArtifact(
  directory: string,
  investigationId: string,
  name: PrWorkflowStage,
): string {
  const artifact = join(directory, `${name}.json`);
  const receiptPath = join(directory, `${name}.receipt.json`);
  const markerPath = join(directory, `${name}.started`);
  if (!existsSync(artifact) || !existsSync(receiptPath) || !existsSync(markerPath))
    throw new Error(`${name} artifact is incomplete; manual reconciliation required (for verified legacy artifacts see adoptLegacyArtifacts)`);
  let receipt: StageReceipt;
  let marker: { investigationId?: unknown; attemptId?: unknown };
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as StageReceipt;
    marker = JSON.parse(readFileSync(markerPath, "utf8")) as typeof marker;
  } catch {
    throw new Error(`${name} artifact metadata is invalid; manual reconciliation required`);
  }
  const json = readFileSync(artifact, "utf8");
  if (Buffer.byteLength(json) > MAX_STAGE_ARTIFACT_BYTES ||
      receipt.investigationId !== investigationId || marker.investigationId !== investigationId ||
      receipt.stage !== name || typeof receipt.attemptId !== "string" ||
      receipt.attemptId !== marker.attemptId || receipt.sha256 !== digest(json))
    throw new Error(`${name} artifact integrity mismatch; manual reconciliation required`);
  return json;
}

/** Remove only containers belonging to an interrupted execution; do not restart it automatically. */
export async function reconcilePrExecution(
  directory: string,
  execute?: CommandExecutor,
): Promise<void> {
  const identity = JSON.parse(
    readFileSync(join(directory, "identity.json"), "utf8"),
  ) as { investigationId?: unknown };
  const started = JSON.parse(
    readFileSync(join(directory, "execute.started"), "utf8"),
  ) as { investigationId?: unknown };
  if (
    typeof identity.investigationId !== "string" ||
    identity.investigationId !== started.investigationId
  )
    throw new Error("Investigation identity mismatch");
  await reconcileMavenContainer(
    { investigationId: identity.investigationId, role: "base" },
    execute,
  );
  await reconcileMavenContainer(
    { investigationId: identity.investigationId, role: "candidate" },
    execute,
  );
  durableWrite(
    join(directory, "execution-reconciliation.json"),
    JSON.stringify({
      investigationId: identity.investigationId,
      reconciledAt: new Date().toISOString(),
    }),
  );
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
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
  if (!options.resume && readdirSync(directory).length !== 0)
    throw new Error("Investigation directory is not empty");
  if (options.resume && !existsSync(checkpointPath))
    throw new Error("Investigation checkpoint is missing");
  const saved = options.resume
    ? (JSON.parse(readFileSync(checkpointPath, "utf8")) as Saved)
    : undefined;
  if (saved && saved.fingerprint !== fingerprint)
    throw new Error("Investigation input does not match checkpoint");
  const investigationId = saved?.investigationId ?? randomUUID();
  const identityPath = join(directory, "identity.json");
  if (saved) {
    const identity = JSON.parse(readFileSync(identityPath, "utf8")) as {
      investigationId?: unknown;
      fingerprint?: unknown;
    };
    if (
      identity.investigationId !== investigationId ||
      identity.fingerprint !== fingerprint
    )
      throw new Error("Investigation identity mismatch");
  } else {
    const fd = openSync(identityPath, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ investigationId, fingerprint }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(directory);
    durableWrite(join(directory, "configuration.json"), JSON.stringify(input));
  }
  // A receipt is written only after the artifact has reached durable storage. A
  // crash between those writes is deliberately ambiguous and requires review.
  const verifyArtifact = (name: PrWorkflowStage): string =>
    verifyStageArtifact(directory, investigationId, name);
  if (saved) {
    for (const name of PR_WORKFLOW_STAGES) {
      const artifactPath = join(directory, `${name}.json`);
      const receiptPath = join(directory, `${name}.receipt.json`);
      const markerPath = join(directory, `${name}.started`);
      const completed = saved.checkpoint.completedNodeIds.includes(name);
      if (options.adoptLegacyArtifacts && completed && existsSync(artifactPath) &&
          !existsSync(receiptPath) && existsSync(markerPath)) {
        let marker: { investigationId?: unknown; attemptId?: unknown; legacyAdoption?: unknown };
        let json: string;
        try {
          marker = JSON.parse(readFileSync(markerPath, "utf8")) as typeof marker;
          json = readFileSync(artifactPath, "utf8");
          if (Buffer.byteLength(json) > MAX_STAGE_ARTIFACT_BYTES) throw new Error("oversized");
          JSON.parse(json);
        } catch {
          throw new Error(`${name} legacy artifact is invalid; manual reconciliation required`);
        }
        // Never adopt a missing receipt from a new-format attempt. A marker
        // bearing legacyAdoption is a restart of an interrupted migration.
        if (!marker || marker.investigationId !== investigationId ||
            (marker.attemptId !== undefined && marker.legacyAdoption !== true) ||
            (marker.legacyAdoption === true && typeof marker.attemptId !== "string"))
          throw new Error(`${name} legacy artifact metadata is invalid; manual reconciliation required`);
        const adoptionId = typeof marker.attemptId === "string" ? marker.attemptId : randomUUID();
        durableWrite(markerPath, JSON.stringify({ ...marker, attemptId: adoptionId, legacyAdoption: true }));
        durableWrite(receiptPath, JSON.stringify({
          investigationId, attemptId: adoptionId, stage: name, sha256: digest(json), legacyAdoption: true,
        }));
      }
      if (completed || existsSync(artifactPath) || existsSync(receiptPath)) verifyArtifact(name);
    }
  }
  if (saved && existsSync(join(directory, "collect.json"))) {
    assertEvidenceIdentity(JSON.parse(verifyArtifact("collect")) as PrEvidence, input);
  }
  const attemptId = randomUUID();
  const attemptPath = join(directory, `attempt-${attemptId}.json`);
  const startedAt = new Date().toISOString();
  durableWrite(attemptPath, JSON.stringify({ investigationId, attemptId, startedAt, resumed: !!saved }));
  const load = <T>(stageName: PrWorkflowStage): T => JSON.parse(verifyArtifact(stageName)) as T;
  const stage = async (name: PrWorkflowStage, run: () => Promise<unknown>) => {
    const artifact = join(directory, `${name}.json`);
    const marker = join(directory, `${name}.started`);
    if (existsSync(artifact)) {
      verifyArtifact(name);
      return { artifact: name };
    }
    let fd: number;
    try {
      fd = openSync(marker, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error(
          `${name} was interrupted; manual reconciliation required`,
        );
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
    const json = JSON.stringify(value);
    if (json === undefined || Buffer.byteLength(json) > MAX_STAGE_ARTIFACT_BYTES)
      throw new Error(`${name} returned invalid or oversized output`);
    durableWrite(artifact, json);
    durableWrite(join(directory, `${name}.receipt.json`), JSON.stringify({
      investigationId, attemptId, stage: name, sha256: digest(json),
    } satisfies StageReceipt));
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
        if (
          tests.length !== selection.selected.length ||
          new Set(tests.map((entry) => entry.scenarioId)).size !==
            tests.length ||
          new Set(tests.map((entry) => entry.test.path)).size !==
            tests.length ||
          tests.some(
            (entry) =>
              !selection.selected.some(
                ({ scenario }) => scenario.id === entry.scenarioId,
              ),
          )
        )
          throw new Error("Generated scenario mismatch");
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
        durableWrite(attemptPath, JSON.stringify({ investigationId, attemptId, startedAt, resumed: !!saved, omegaRunId: recordedOmegaRunId }));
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
        durableWrite(
          checkpointPath,
          JSON.stringify({
            investigationId,
            fingerprint,
            omegaRunId: event.workflowRunId,
            checkpoint: event.checkpoint,
          } satisfies Saved),
        );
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
