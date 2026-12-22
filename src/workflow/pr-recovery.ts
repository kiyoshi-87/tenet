import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UUID_V4_PATTERN } from "../storage/fs.js";
import { PR_WORKFLOW_STAGES } from "./pr-workflow.js";

/** These stages have no intended durable local effects beyond their workflow output.
 * Model requests may still be billable even if their response was lost. */
export type ReplayablePrStage = "collect" | "analyze" | "investigate";
const replayable = new Set<string>(["collect", "analyze", "investigate"]);
const MAX_REPLAYS = 2;

/**
 * Authorize one bounded replay of an interrupted stage from the receipt-enabled
 * workflow. This is an offline operator operation, not a concurrency lock: all
 * workflow processes and their children must already have stopped. The caller
 * must independently reconcile the adapter's external effects and accept any
 * duplicate model charges. Never use with arbitrary side-effecting adapters.
 */
export function authorizePrStageReplay(directory: string, stage: ReplayablePrStage): { replay: number } {
  if (!replayable.has(stage)) throw new Error("Stage is not eligible for replay");
  const read = (name: string): unknown => JSON.parse(readFileSync(join(directory, name), "utf8"));
  const object = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid recovery metadata");
    return value as Record<string, unknown>;
  };
  const identity = object(read("identity.json"));
  const saved = object(read("checkpoint.json"));
  const checkpoint = object(saved.checkpoint);
  if (typeof identity.investigationId !== "string" || !identity.investigationId ||
      typeof identity.fingerprint !== "string" || saved.investigationId !== identity.investigationId ||
      saved.fingerprint !== identity.fingerprint || !Array.isArray(checkpoint.completedNodeIds) ||
      !checkpoint.completedNodeIds.every((id: unknown) => typeof id === "string"))
    throw new Error("Investigation identity or checkpoint mismatch");
  const configuration = readFileSync(join(directory, "configuration.json"), "utf8");
  const fingerprint = createHash("sha256").update(JSON.stringify(JSON.parse(configuration))).digest("hex");
  if (fingerprint !== identity.fingerprint) throw new Error("Investigation configuration mismatch");
  if (checkpoint.completedNodeIds.includes(stage)) throw new Error("Stage is already checkpointed");
  const completed: string[] = checkpoint.completedNodeIds;
  const stages = PR_WORKFLOW_STAGES;
  const index = stages.indexOf(stage);
  if (stages.slice(0, index).some((name) => !completed.includes(name)) ||
      stages.slice(index + 1).some((name) => completed.includes(name)))
    throw new Error("Checkpoint does not precede the interrupted stage");
  if (existsSync(join(directory, `${stage}.json`)) || existsSync(join(directory, `${stage}.receipt.json`)))
    throw new Error("Stage has an artifact or receipt; manual reconciliation required");
  if (stages.slice(index + 1).some((name) =>
    [`.started`, `.json`, `.receipt.json`].some((suffix) => existsSync(join(directory, `${name}${suffix}`)))))
    throw new Error("Later stage evidence exists; manual reconciliation required");
  const markerPath = join(directory, `${stage}.started`);
  const markerBytes = readFileSync(markerPath, "utf8");
  const marker = object(JSON.parse(markerBytes));
  if (marker.investigationId !== identity.investigationId || typeof marker.attemptId !== "string" ||
      !UUID_V4_PATTERN.test(marker.attemptId))
    throw new Error("Invalid or legacy stage marker; manual reconciliation required");
  const attempt = object(read(`attempt-${marker.attemptId}.json`));
  if (attempt.investigationId !== identity.investigationId || attempt.attemptId !== marker.attemptId)
    throw new Error("Stage attempt identity mismatch");

  // Reserve a slot before removing the marker. Each reservation consumes a
  // replay even if the process crashes while authorizing it. Never overwrite a
  // reservation: a missing or malformed record is not treated as free space.
  let replay = 0;
  for (let slot = 1; slot <= MAX_REPLAYS; slot++) {
    const path = join(directory, `replay-${stage}-${slot}.json`);
    let fd: number;
    try { fd = openSync(path, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      writeFileSync(fd, JSON.stringify({ investigationId: identity.investigationId, stage, replay: slot, marker: markerBytes, authorizedAt: new Date().toISOString() }));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    replay = slot;
    break;
  }
  if (!replay) throw new Error("Stage replay limit reached; manual reconciliation required");
  const dirFd = openSync(directory, "r");
  try {
    fsyncSync(dirFd);
    // Refuse to clear a marker that changed during authorization.
    if (readFileSync(markerPath, "utf8") !== markerBytes) throw new Error("Stage marker changed during recovery");
    unlinkSync(markerPath);
    fsyncSync(dirFd);
  } finally { closeSync(dirFd); }
  return { replay };
}
