import { resolve } from "node:path";
import { authorizePrStageReplay, type ReplayablePrStage } from "../src/workflow/pr-recovery.js";

const [directory, stage, acknowledgement, ...extra] = process.argv.slice(2);
if (!directory || !stage || acknowledgement !== "--stopped-and-reconciled" || extra.length) {
  console.error("Usage: node dist/scripts/recover-pr-stage.js DIRECTORY collect|analyze|investigate --stopped-and-reconciled");
  process.exitCode = 1;
} else {
  try {
    const result = authorizePrStageReplay(resolve(directory), stage as ReplayablePrStage);
    console.log(JSON.stringify({ stage, ...result, next: "resume the same investigation normally" }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Recovery failed");
    process.exitCode = 1;
  }
}
