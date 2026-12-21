import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createOpenAIAdaptiveProvider } from "@future-agi/omega-core";
import { githubRead } from "../src/github/pr-evidence.js";
import { githubApiRequest, githubCommentApi } from "../src/github/comment-api.js";
import { createPrWorkflowActions } from "../src/workflow/pr-actions.js";
import { runPrWorkflow, type PrWorkflowInput } from "../src/workflow/pr-workflow.js";
import { publishPrWorkflow } from "../src/workflow/publish-pr.js";

const ANALYST_MAX_OUTPUT_TOKENS = 8192;
const ANALYST_TIMEOUT_MS = 300_000;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

/** Validate configuration before any paid model call or remote write. */
export function readInvestigationConfig(env: NodeJS.ProcessEnv, publish: boolean) {
  const repository = required(env, "TENET_REPOSITORY");
  const number = Number(required(env, "TENET_PR_NUMBER"));
  const model = env.OMEGA_LIVE_MODEL?.trim() || "openrouter:openai/gpt-6.1-terra";
  const localRepository = resolve(required(env, "TENET_LOCAL_REPOSITORY"));
  const dataDirectory = resolve(required(env, "TENET_DATA_DIRECTORY"));
  const directory = resolve(required(env, "TENET_INVESTIGATION_DIRECTORY"));
  const image = required(env, "TENET_MAVEN_IMAGE");
  const seed = resolve(required(env, "TENET_MAVEN_SEED"));
  const binary = resolve(required(env, "TENET_TIRION_BINARY"));
  const accountFile = resolve(required(env, "TENET_TIRION_ACCOUNT"));
  const token = env.TENET_GITHUB_TOKEN?.trim();
  const maxScenarios = env.TENET_MAX_SCENARIOS === undefined ? 3 : Number(env.TENET_MAX_SCENARIOS);
  const maxModelCalls = env.TENET_ANALYST_MAX_CALLS === undefined ? 2 : Number(env.TENET_ANALYST_MAX_CALLS);
  const profile = required(env, "TENET_TIRION_PROFILE");
  const workerModel = required(env, "TENET_TIRION_MODEL");
  required(env, "OPENROUTER_API_KEY");
  if (publish && !token) throw new Error("Missing TENET_GITHUB_TOKEN");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.split("/").some((part) => part === "." || part === "..") || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid PR identity");
  if (!/^openrouter:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?::free)?$/.test(model)) throw new Error("Invalid Omega model");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*@sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Maven image must be pinned by digest");
  if (![localRepository, dataDirectory, seed, binary, accountFile].every(existsSync)) throw new Error("A required local path is unavailable");
  if (!statSync(localRepository).isDirectory() || !statSync(dataDirectory).isDirectory() || !statSync(seed).isDirectory() || !statSync(binary).isFile() || !statSync(accountFile).isFile()) throw new Error("Invalid local path type");
  if (!/^TIRION_CREDENTIAL_[A-F0-9]{32}\.json$/.test(basename(accountFile)) || !/^[a-zA-Z0-9_-]{1,64}$/.test(profile) || !/^[a-zA-Z0-9._-]{1,100}$/.test(workerModel)) throw new Error("Invalid Tirion worker configuration");
  if (!Number.isSafeInteger(maxScenarios) || maxScenarios < 1 || maxScenarios > 20) throw new Error("Invalid scenario limit");
  if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1 || maxModelCalls > 2) throw new Error("Invalid analyst call limit");
  const worker = { binary, accountFile, profile, model: workerModel, evidenceRoot: dataDirectory, timeoutMs: 120_000 };
  const configurationIdentity = createHash("sha256").update(JSON.stringify({ model, worker, maxModelCalls, analystMaxOutputTokens: ANALYST_MAX_OUTPUT_TOKENS, analystTimeoutMs: ANALYST_TIMEOUT_MS })).digest("hex");
  const input: PrWorkflowInput = { repository, number, localRepository, dataDirectory, image, cache: seed, cacheType: "bind", dependencySeed: seed, timeoutMs: 120_000, maxScenarios, configurationIdentity };
  return { input, directory, model, worker, token, maxModelCalls };
}

export function createAnalystProvider(model: string, apiKey: string, fetchOverride?: typeof fetch) {
  if (!/^openrouter:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?::free)?$/.test(model) || !apiKey.trim()) throw new Error("Invalid analyst provider configuration");
  return createOpenAIAdaptiveProvider({ id: model, model: model.slice("openrouter:".length), baseUrl: "https://openrouter.ai/api/v1", apiKey, apiMode: "responses", reasoningEffort: "medium", defaultMaxOutputTokens: ANALYST_MAX_OUTPUT_TOKENS, timeoutMs: ANALYST_TIMEOUT_MS, totalTimeoutMs: ANALYST_TIMEOUT_MS, ...(fetchOverride ? { fetch: fetchOverride } : {}) });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => !["--resume", "--publish"].includes(arg))) throw new Error("Unknown argument");
  const publish = args.includes("--publish");
  const config = readInvestigationConfig(process.env, publish);
  execFileSync("docker", ["image", "inspect", config.input.image], { stdio: "ignore", timeout: 10_000 });
  mkdirSync(config.input.dataDirectory, { recursive: true, mode: 0o700 });
  const model = createAnalystProvider(config.model, required(process.env, "OPENROUTER_API_KEY"));
  const actions = createPrWorkflowActions(config.input, githubRead(config.token), model, config.worker, join(config.directory, "model-usage.jsonl"), config.maxModelCalls);
  const run = await runPrWorkflow(config.directory, config.input, actions, { resume: args.includes("--resume") });
  if (run.result.status !== "succeeded") {
    const preparationPath = join(config.directory, "prepare.json");
    if (publish && existsSync(preparationPath)) {
      const preparation: unknown = JSON.parse(readFileSync(preparationPath, "utf8"));
      if (preparation && typeof preparation === "object" && "status" in preparation && preparation.status === "blocked") {
        const api = githubCommentApi(config.input.repository, config.input.number, githubApiRequest(config.token!));
        const receipt = await publishPrWorkflow(config.directory, api, await api.actor());
        console.log(JSON.stringify({ investigationId: run.investigationId, omegaRunId: run.result.id, publication: receipt, status: "blocked" }));
      }
    }
    throw new Error(`Investigation ended with status ${run.result.status}; see local events`);
  }
  if (publish) {
    const api = githubCommentApi(config.input.repository, config.input.number, githubApiRequest(config.token!));
    const receipt = await publishPrWorkflow(config.directory, api, await api.actor());
    console.log(JSON.stringify({ investigationId: run.investigationId, omegaRunId: run.result.id, publication: receipt }));
  } else console.log(JSON.stringify({ investigationId: run.investigationId, omegaRunId: run.result.id, publication: "not requested" }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Investigation failed"); process.exitCode = 1; });
}
