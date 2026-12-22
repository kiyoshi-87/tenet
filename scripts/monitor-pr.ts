import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { githubApiRequest, githubCommentApi } from "../src/github/comment-api.js";
import { canPublishBlockedPrWorkflow, publishPrWorkflow } from "../src/workflow/publish-pr.js";
import { githubRead } from "../src/github/pr-evidence.js";
import { listOpenPullRequests } from "../src/monitor/github.js";
import { createMonitor, runMonitor } from "../src/monitor/monitor.js";
import { prepareInvestigationProcess, reconcileInvestigationProcess, runInvestigationProcess } from "../src/monitor/subprocess.js";
import { readInvestigationConfig } from "./investigate-pr.js";
import { collectEnvSecrets, formatFailureSummary, serializeFailure } from "../src/diagnostics/failure.js";

/** Publication is opt-in and uses the existing revision-checked reconciler. */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const data = resolve(env.TENET_DATA_DIRECTORY ?? "");
  const monitorDirectory = join(data, "monitor");
  const jobs = join(monitorDirectory, "jobs");
  const interval = env.TENET_POLL_INTERVAL_MS === undefined ? 120_000 : Number(env.TENET_POLL_INTERVAL_MS);
  const timeout = env.TENET_INVESTIGATION_TIMEOUT_MS === undefined ? 3_600_000 : Number(env.TENET_INVESTIGATION_TIMEOUT_MS);
  const stageTimeout = env.TENET_STAGE_TIMEOUT_MS === undefined ? 1_200_000 : Number(env.TENET_STAGE_TIMEOUT_MS);
  if (!Number.isSafeInteger(stageTimeout) || stageTimeout < 1 || stageTimeout > 86_400_000) throw new Error("Invalid stage timeout");
  if (env.TENET_MONITOR_PUBLISH !== undefined && !["0", "1"].includes(env.TENET_MONITOR_PUBLISH)) throw new Error("Invalid publication setting");
  const publish = env.TENET_MONITOR_PUBLISH === "1";
  const validationEnv = { ...env, TENET_PR_NUMBER: "1", TENET_INVESTIGATION_DIRECTORY: join(jobs, "validation") };
  const config = readInvestigationConfig(validationEnv, publish);
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 3_600_000) throw new Error("Invalid polling interval");
  mkdirSync(jobs, { recursive: true, mode: 0o700 });
  const workers = join(monitorDirectory, "workers");
  mkdirSync(workers, { recursive: true, mode: 0o700 });
  const read = githubRead(config.token);
  const worker = fileURLToPath(new URL("./investigate-pr.js", import.meta.url));
  const monitor = createMonitor({
    directory: monitorDirectory, coordinationDirectory: data, repository: config.input.repository, timeoutMs: timeout,
    list: () => listOpenPullRequests(config.input.repository, read),
    prepareInvestigation: job => prepareInvestigationProcess(join(workers, `${job.key}.json`), job.key),
    investigate: (job, _resume, signal) => {
      const directory = join(jobs, job.key);
      const childEnv = { ...env, TENET_PR_NUMBER: String(job.number), TENET_INVESTIGATION_DIRECTORY: directory, TENET_EXPECTED_BASE_SHA: job.baseSha, TENET_EXPECTED_HEAD_SHA: job.headSha };
      const args = [worker, ...(existsSync(join(directory, "checkpoint.json")) ? ["--resume"] : [])];
      return runInvestigationProcess(process.execPath, args, childEnv, signal, { recordPath: join(workers, `${job.key}.json`), key: job.key, stageDirectory: directory, stageTimeoutMs: stageTimeout });
    },
    reconcile: job => reconcileInvestigationProcess(join(workers, `${job.key}.json`), job.key, join(jobs, job.key)),
    canPublishBlocked: async job => canPublishBlockedPrWorkflow(join(jobs, job.key), job),
    ...(publish ? { publish: async (job: import("../src/monitor/monitor.js").Job) => {
      const api = githubCommentApi(job.repository, job.number, githubApiRequest(config.token!));
      await publishPrWorkflow(join(jobs, job.key), api, await api.actor(), { blockedReason: job.blockedReport, expectedJob: job });
    }, reconcilePublication: async (job: import("../src/monitor/monitor.js").Job) => {
      const api = githubCommentApi(job.repository, job.number, githubApiRequest(config.token!));
      await publishPrWorkflow(join(jobs, job.key), api, await api.actor(), { reconcileOnly: true, blockedReason: job.blockedReport, expectedJob: job });
    } } : {}),
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  try { await runMonitor(monitor, { intervalMs: interval, signal: controller.signal }); }
  finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(formatFailureSummary(serializeFailure(error, { extraSecrets: collectEnvSecrets(process.env) }))); process.exitCode = 1; });
}
