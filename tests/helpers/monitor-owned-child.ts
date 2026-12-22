import { join } from "node:path";
import { createMonitor } from "../../src/monitor/monitor.js";
import { runInvestigationProcess } from "../../src/monitor/subprocess.js";
const directory = process.argv[2]!;
const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), draft: false }],
  investigate: async (job, _resume, signal) => { setTimeout(() => process.exit(79), 200); return runInvestigationProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.env, signal, { recordPath: join(directory, `${job.key}.worker.json`), key: job.key }); } });
await monitor.poll(); await monitor.work();
