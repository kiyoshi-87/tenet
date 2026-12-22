import { createMonitor } from "../../src/monitor/monitor.js";
const directory = process.argv[2]!;
const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), draft: false }], investigate: async () => { process.exit(77); } });
await monitor.poll();
await monitor.work();
