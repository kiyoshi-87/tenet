import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMonitor } from "../../src/monitor/monitor.js";
import { prepareInvestigationProcess } from "../../src/monitor/subprocess.js";

const directory = process.argv[2]!;
mkdirSync(join(directory, "job"));
writeFileSync(join(directory, "job", "prior-evidence.json"), "{}");
const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), draft: false }],
  prepareInvestigation: job => prepareInvestigationProcess(join(directory, `${job.key}.worker.json`), job.key),
  investigate: async () => { process.exit(77); } });
await monitor.poll();
await monitor.work();
