import { createMonitor } from "../../src/monitor/monitor.js";
const monitor = createMonitor({ directory: process.argv[2]!, repository: "owner/repo", list: async () => [{ number: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), draft: false }], investigate: async () => ({ status: "completed" }), publish: async () => { process.exit(78); } });
await monitor.poll(); await monitor.work();
