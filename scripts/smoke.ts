import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { replaceFile } from "../src/storage/fs.js";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  type AgentWorkflowCheckpoint,
  type ModelProvider,
} from "@future-agi/omega-core";
import {
  createLiveModel,
  functionModel,
  lastToolOutputs,
  withCallBudget,
} from "@future-agi/omega-core/testing";

const summary = "Mock PR: change shipping threshold from 500 to 501.";
const summaryTool = tool({
  name: "mock_pr_summary",
  description: "Return a deterministic fictional PR summary.",
  inputSchema: {},
  execute: () => ({ summary }),
});

function offlineModel(): ModelProvider {
  return functionModel({
    id: "smoke-scripted",
    respond: (request) => {
      if (request.agent.id === "summary-agent") {
        const results = lastToolOutputs(request);
        if (!results.length)
          return {
            toolCalls: [
              { id: "summary-call", name: "mock_pr_summary", arguments: {} },
            ],
          };
        return JSON.stringify(results[0]?.output);
      }
      const input = request.messages.find(
        (message) => message.role === "user",
      )?.content;
      if (typeof input !== "string" || !input.includes(summary))
        throw new Error("Assessment agent did not receive the summary");
      return JSON.stringify({
        assessment: "review",
        reason: "Shipping threshold changed",
      });
    },
  });
}

function modelFor(live: boolean): ModelProvider {
  if (!live) return offlineModel();
  const spec = process.env.OMEGA_LIVE_MODEL;
  if (!spec?.startsWith("openai:") || !process.env.OPENAI_API_KEY?.trim()) {
    throw new Error(
      "Live mode requires OMEGA_LIVE_MODEL=openai:<model> and OPENAI_API_KEY",
    );
  }
  return withCallBudget(createLiveModel(spec, { retry: false }), {
    maxCalls: 6,
  });
}

function workflow(model: ModelProvider) {
  const a = {
    id: "summary-agent",
    name: "Summary agent",
    model: model.id,
    instructions: "Call mock_pr_summary, then return its summary verbatim.",
    tools: ["mock_pr_summary"],
  };
  const b = {
    id: "assessment-agent",
    name: "Assessment agent",
    model: model.id,
    instructions:
      "Assess the supplied summary. Return only JSON with string fields assessment and reason.",
    tools: [],
  };
  return {
    agents: [a, b],
    graph: defineWorkflow({
      id: "smoke",
      name: "Smoke only",
      steps: [
        inputStep(),
        agentStep("summary", a),
        agentStep("assessment", b, { input: "{{nodes.summary.content}}" }),
        outputStep("final", { inputFrom: "nodes.assessment.content" }),
      ],
    }).workflow,
  };
}

type Saved = {
  logicalRunId: string;
  omegaRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
};

export async function runSmoke(
  dir: string,
  options: {
    resume?: boolean;
    live?: boolean;
    crashAfterSummary?: boolean;
  } = {},
) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "checkpoint.json");
  if (!options.resume && existsSync(file))
    throw new Error(
      "Checkpoint already exists; resume it or choose a new directory",
    );
  const saved: Saved | undefined = options.resume
    ? (JSON.parse(readFileSync(file, "utf8")) as Saved)
    : undefined;
  const logicalRunId = saved?.logicalRunId ?? randomUUID();
  const model = modelFor(options.live ?? false);
  const { graph, agents } = workflow(model);
  const tools = new ToolRegistry().register(summaryTool);
  const runtime = new OmegaRuntime({
    tools,
    providers: new ProviderRegistry().register(model),
  });
  const drain = new AbortController();
  const runner = new AgentWorkflowRunner({
    runtime,
    agents,
    onEvent(event) {
      appendFileSync(
        join(dir, "events.jsonl"),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          logicalRunId,
          omegaRunId: event.workflowRunId,
          kind: event.kind,
          nodeId: event.nodeId,
        }) + "\n",
      );
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        const checkpoint: Saved = {
          logicalRunId,
          omegaRunId: event.workflowRunId,
          checkpoint: event.checkpoint,
        };
        replaceFile(file, JSON.stringify(checkpoint));
        if (
          !options.resume &&
          event.checkpoint.phase === "after_superstep" &&
          event.checkpoint.completedNodeIds.includes("summary")
        ) {
          if (options.crashAfterSummary) process.kill(process.pid, "SIGKILL");
          drain.abort();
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
        input: "Summarize the mock PR and assess it.",
        drain: drain.signal,
      });
  if (options.resume) {
    if (result.status !== "succeeded" || typeof result.output !== "string")
      throw new Error(`Resume failed: ${result.status}`);
    const assessment: unknown = JSON.parse(result.output);
    if (
      !assessment ||
      typeof assessment !== "object" ||
      !("assessment" in assessment) ||
      typeof assessment.assessment !== "string" ||
      !("reason" in assessment) ||
      typeof assessment.reason !== "string"
    )
      throw new Error("Invalid assessment");
    writeFileSync(
      join(dir, "assessment.json"),
      JSON.stringify(assessment, null, 2) + "\n",
    );
  } else {
    if (result.status !== "waiting")
      throw new Error(`Expected a paused run, got ${result.status}`);
    const stage = result.steps.find((step) => step.nodeId === "summary");
    const output = stage?.output;
    if (
      !output ||
      typeof output !== "object" ||
      Array.isArray(output) ||
      !Array.isArray(output.toolResults) ||
      !output.toolResults.some(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          entry.name === "mock_pr_summary" &&
          entry.ok === true,
      )
    ) {
      throw new Error("Summary agent did not successfully call the mock tool");
    }
  }
  return { logicalRunId, result };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const live = process.argv.includes("--live");
  const resume = process.argv.includes("--resume");
  const directory =
    process.argv.find((arg) => arg.startsWith("--dir="))?.slice(6) ??
    "runs/smoke";
  const crashAfterSummary = process.argv.includes("--crash-after-summary");
  runSmoke(directory, { live, resume, crashAfterSummary })
    .then(({ logicalRunId, result }) => {
      console.log(
        JSON.stringify({
          logicalRunId,
          omegaRunId: result.id,
          status: result.status,
        }),
      );
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
