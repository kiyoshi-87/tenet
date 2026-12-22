import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { githubRead } from "../src/github/pr-evidence.js";
import { listOpenPullRequests } from "../src/monitor/github.js";
import { createMonitor, runMonitor } from "../src/monitor/monitor.js";
import { runInvestigationProcess } from "../src/monitor/subprocess.js";
import { readInvestigationConfig } from "./investigate-pr.js";
import { collectEnvSecrets, formatFailureSummary, serializeFailure } from "../src/diagnostics/failure.js";

/** Report-only runner: it does not publish because GitHub comments lack an atomic revision precondition. */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const data = resolve(env.TENET_DATA_DIRECTORY ?? "");
  const monitorDirectory = join(data, "monitor");
  const jobs = join(monitorDirectory, "jobs");
  const interval = env.TENET_POLL_INTERVAL_MS === undefined ? 120_000 : Number(env.TENET_POLL_INTERVAL_MS);
  const timeout = env.TENET_INVESTIGATION_TIMEOUT_MS === undefined ? 3_600_000 : Number(env.TENET_INVESTIGATION_TIMEOUT_MS);
  const validationEnv = { ...env, TENET_PR_NUMBER: "1", TENET_INVESTIGATION_DIRECTORY: join(jobs, "validation") };
  const config = readInvestigationConfig(validationEnv, false);
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 3_600_000) throw new Error("Invalid polling interval");
  mkdirSync(jobs, { recursive: true, mode: 0o700 });
  const read = githubRead(config.token);
  const worker = fileURLToPath(new URL("./investigate-pr.js", import.meta.url));
  const monitor = createMonitor({
    directory: monitorDirectory, coordinationDirectory: data, repository: config.input.repository, timeoutMs: timeout,
    list: () => listOpenPullRequests(config.input.repository, read),
    investigate: (job, _resume, signal) => {
      const directory = join(jobs, job.key);
      const childEnv = { ...env, TENET_PR_NUMBER: String(job.number), TENET_INVESTIGATION_DIRECTORY: directory, TENET_EXPECTED_BASE_SHA: job.baseSha, TENET_EXPECTED_HEAD_SHA: job.headSha };
      const args = [worker, ...(existsSync(join(directory, "checkpoint.json")) ? ["--resume"] : [])];
      return runInvestigationProcess(process.execPath, args, childEnv, signal);
    },
    // A crash can leave detached descendants or Docker containers. With no
    // trustworthy automatic process inventory, recovery deliberately blocks.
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
