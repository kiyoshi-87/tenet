import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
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
import { RevisionPreparationError } from "../git/revisions.js";
import type { CommandExecutor, MavenExecutor, PinnedDifferentialOptions, PreparedRevisions } from "../contracts/index.js";
import { mavenDockerAdapter, type InvestigationAdapter } from "../runner/adapter.js";
import { durableWrite } from "../storage/fs.js";

type Saved = {
  investigationId: string;
  omegaRunId: string;
  fingerprint: string;
  checkpoint: AgentWorkflowCheckpoint;
};

/** Reconcile known containers only; do not remove the interruption marker or retry the stage. */
export async function reconcileInterruptedInvestigation(
  dir: string,
  execute?: CommandExecutor,
  adapter: InvestigationAdapter = mavenDockerAdapter,
): Promise<void> {
  const marker = JSON.parse(
    readFileSync(join(dir, "execution-started.json"), "utf8"),
  ) as { investigationId?: unknown };
  const checkpoint = JSON.parse(
    readFileSync(join(dir, "checkpoint.json"), "utf8"),
  ) as Saved;
  if (
    typeof marker.investigationId !== "string" ||
    marker.investigationId !== checkpoint.investigationId
  )
    throw new Error("Investigation identity mismatch");
  await adapter.reconcile(marker.investigationId, execute);
  durableWrite(
    join(dir, "container-reconciliation.json"),
    JSON.stringify({
      investigationId: marker.investigationId,
      reconciledAt: new Date().toISOString(),
    }),
  );
}

/**
 * Checkpointed tool workflow for already-frozen tests. It does not run Tirion.
 * If a run stops during Maven execution, resume fails closed pending container reconciliation.
 */
export async function runInvestigationWorkflow(
  dir: string,
  input: PinnedDifferentialOptions,
  options: {
    resume?: boolean;
    stopAfterPrepare?: boolean;
    crashAfterPrepare?: boolean;
    execute?: MavenExecutor;
    adapter?: InvestigationAdapter;
  } = {},
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const checkpointFile = join(dir, "checkpoint.json");
  const preparedFile = join(dir, "prepared.json");
  const executingFile = join(dir, "execution-started.json");
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
  if (!options.resume && existsSync(checkpointFile))
    throw new Error("Investigation already exists");
  const saved = options.resume
    ? (JSON.parse(readFileSync(checkpointFile, "utf8")) as Saved)
    : undefined;
  if (saved && saved.fingerprint !== fingerprint)
    throw new Error("Investigation input does not match checkpoint");
  const investigationId = saved?.investigationId ?? randomUUID();
  const adapter = options.adapter ?? mavenDockerAdapter;
  const prepare = tool({
    name: "prepare_pinned_revisions",
    description: "Prepare pinned local revisions.",
    inputSchema: {},
    execute: () => {
      try {
        const revisions = adapter.prepare(input);
        durableWrite(preparedFile, JSON.stringify(revisions));
        return { ...revisions };
      } catch (error) {
        if (error instanceof RevisionPreparationError) {
          durableWrite(
            join(dir, "preparation-failure.json"),
            JSON.stringify({ kind: error.kind, directory: error.directory }),
          );
        }
        throw error;
      }
    },
  });
  const compare = tool({
    name: "compare_frozen_tests",
    description: "Run frozen tests on prepared revisions.",
    inputSchema: {},
    execute: async () => {
      if (existsSync(executingFile))
        throw new Error(
          "Execution interrupted or already started; reconcile containers before retrying",
        );
      const prepared = JSON.parse(
        readFileSync(preparedFile, "utf8"),
      ) as PreparedRevisions;
      if (
        prepared.baseSha !== input.baseSha ||
        prepared.headSha !== input.headSha
      )
        throw new Error("Prepared revision mismatch");
      durableWrite(
        executingFile,
        JSON.stringify({
          investigationId,
          startedAt: new Date().toISOString(),
        }),
      );
      const { base, candidate, generatedOutcomes } = await adapter.compare(
        input, prepared, investigationId, options.execute,
      );
      durableWrite(
        join(dir, "results.json"),
        JSON.stringify({ base, candidate, generatedOutcomes }),
      );
      return {
        base: { ...base },
        candidate: { ...candidate },
        generatedOutcomes,
      };
    },
  });
  const graph = defineWorkflow({
    id: "pinned-differential",
    name: "Pinned differential investigation",
    steps: [
      inputStep(),
      toolStep("prepare", prepare),
      toolStep("compare", compare),
      outputStep("final", { inputFrom: "nodes.compare" }),
    ],
  }).workflow;
  const runtime = new OmegaRuntime({
    tools: new ToolRegistry().register(prepare).register(compare),
  });
  const drain = new AbortController();
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [],
    onEvent(event) {
      appendFileSync(
        join(dir, "events.jsonl"),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          investigationId,
          omegaRunId: event.workflowRunId,
          kind: event.kind,
          nodeId: event.nodeId,
        }) + "\n",
      );
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        const state: Saved = {
          investigationId,
          omegaRunId: event.workflowRunId,
          fingerprint,
          checkpoint: event.checkpoint,
        };
        durableWrite(checkpointFile, JSON.stringify(state));
        if (
          !options.resume &&
          event.checkpoint.phase === "after_superstep" &&
          event.checkpoint.completedNodeIds.includes("prepare")
        ) {
          if (options.crashAfterPrepare) process.kill(process.pid, "SIGKILL");
          if (options.stopAfterPrepare) drain.abort();
        }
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
