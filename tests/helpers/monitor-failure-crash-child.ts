import { createMonitor, UncertainWorkError } from "../../src/monitor/monitor.js";
const directory = process.argv[2]!;
const monitor = createMonitor({ directory, repository: "owner/repo", list: async () => [{ number: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), draft: false }],
  investigate: async () => { throw new UncertainWorkError("worker failed", "worker_failure"); },
  reconcile: async () => { process.exit(79); } });
await monitor.poll(); await monitor.work();
