import { existsSync } from "node:fs";
import { join } from "node:path";
import { UUID_V4_PATTERN } from "../storage/fs.js";
import {
  PR_WORKFLOW_STAGES,
  readAttemptRecord,
  readStageMarker,
  readVerifiedCheckpoint,
  reserveStageReplay,
} from "./investigation-record.js";

/** These stages have no intended durable local effects beyond their workflow output.
 * Model requests may still be billable even if their response was lost. */
export type ReplayablePrStage = "collect" | "analyze" | "investigate";
const replayable = new Set<string>(["collect", "analyze", "investigate"]);
const MAX_REPLAYS = 2;

/**
 * Authorize one bounded Replay Reservation for an interrupted stage from the
 * receipt-enabled workflow. This is an offline operator operation, not a
 * concurrency lock: all workflow processes and their children must already have
 * stopped. The caller must independently reconcile the adapter's external
 * effects and accept any duplicate model charges. Never use with arbitrary
 * side-effecting adapters.
 */
export function authorizePrStageReplay(directory: string, stage: ReplayablePrStage): { replay: number } {
  if (!replayable.has(stage)) throw new Error("Stage is not eligible for replay");
  const { identity, saved } = readVerifiedCheckpoint(directory);
  const completed = saved.checkpoint.completedNodeIds;
  if (completed.includes(stage)) throw new Error("Stage is already checkpointed");
  const stages = PR_WORKFLOW_STAGES;
  const index = stages.indexOf(stage);
  if (
    stages.slice(0, index).some((name) => !completed.includes(name)) ||
    stages.slice(index + 1).some((name) => completed.includes(name))
  ) {
    throw new Error("Checkpoint does not precede the interrupted stage");
  }
  if (existsSync(join(directory, `${stage}.json`)) || existsSync(join(directory, `${stage}.receipt.json`))) {
    throw new Error("Stage has an artifact or receipt; manual reconciliation required");
  }
  if (
    stages.slice(index + 1).some((name) =>
      [".started", ".json", ".receipt.json"].some((suffix) => existsSync(join(directory, `${name}${suffix}`))),
    )
  ) {
    throw new Error("Later stage evidence exists; manual reconciliation required");
  }
  const { raw: markerBytes, parsed: marker } = readStageMarker(directory, stage);
  if (
    marker.investigationId !== identity.investigationId ||
    typeof marker.attemptId !== "string" ||
    !UUID_V4_PATTERN.test(marker.attemptId)
  ) {
    throw new Error("Invalid or legacy stage marker; manual reconciliation required");
  }
  readAttemptRecord(directory, identity.investigationId, marker.attemptId);
  return reserveStageReplay(directory, identity.investigationId, stage, markerBytes, MAX_REPLAYS);
}
