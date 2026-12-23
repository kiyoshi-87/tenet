import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PrEvidence } from "../github/pr-evidence.js";
import { syncDirectory } from "../storage/fs.js";
import { runPrWorkflow, type PrWorkflowActions, type PrWorkflowInput } from "./pr-workflow.js";
import { acquireDirectoryGuard } from "./directory-guard.js";
import {
  assertEvidenceIdentity,
  loadVerifiedStageArtifact,
  readInvestigationId,
  readVerifiedCheckpoint,
  stablePrKey,
} from "./investigation-record.js";

type Options = NonNullable<Parameters<typeof runPrWorkflow>[3]>;

/** Claims are immutable. An incomplete or inconsistent claim must be reconciled manually. */
function claim(root: string, directory: string, investigationId: string, evidence: PrEvidence, allowCreate = true): void {
  const key = stablePrKey(evidence);
  const file = join(root, `${key}.json`);
  const record = JSON.stringify({ version: 1, key, directory, investigationId });
  let fd: number | undefined;
  try {
    if (allowCreate) fd = openSync(file, "wx", 0o600);
    else throw Object.assign(new Error("existing claim required"), { code: "EEXIST" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let existing: unknown;
    try { existing = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("Stable PR claim is incomplete; manual reconciliation required"); }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) throw new Error("Invalid stable PR claim; manual reconciliation required");
    const value = existing as Record<string, unknown>;
    if (value.version !== 1 || value.key !== key || typeof value.directory !== "string" || typeof value.investigationId !== "string") throw new Error("Invalid stable PR claim; manual reconciliation required");
    if (value.directory !== directory || value.investigationId !== investigationId) throw new Error(`PR revisions already reserved by investigation ${value.investigationId} in ${value.directory}`);
    return;
  }
  if (fd === undefined) throw new Error("Stable PR claim is unavailable");
  try { writeFileSync(fd, record); fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(root);
}

/** Serialize each directory and reserve revisions before any post-collection action. */
export async function runStablePrWorkflow(directory: string, input: PrWorkflowInput, actions: PrWorkflowActions, options: Options = {}) {
  const data = realpathSync(input.dataDirectory);
  const root = join(data, ".tenet-pr-identities-v1");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  syncDirectory(data);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const canonicalDirectory = realpathSync(resolve(directory));
  // This sibling guard is independent of dataDirectory and survives process death.
  const guard = acquireDirectoryGuard(canonicalDirectory);
  try {
    if (options.resume) {
      let verified: ReturnType<typeof readVerifiedCheckpoint>;
      try {
        verified = readVerifiedCheckpoint(canonicalDirectory, input);
      } catch {
        throw new Error("Cannot verify investigation checkpoint identity");
      }
      const { identity, saved } = verified;
      if (saved.checkpoint.completedNodeIds.includes("collect")) {
        const evidence = loadVerifiedStageArtifact<PrEvidence>(canonicalDirectory, identity.investigationId, "collect");
        assertEvidenceIdentity(evidence, input);
        claim(root, canonicalDirectory, identity.investigationId, evidence, false);
      } else if (existsSync(join(canonicalDirectory, "collect.json"))) {
        // Omega may crash after durable stage output but before its checkpoint.
        // Only check an existing claim after validating the complete Stage Receipt;
        // the workflow itself decides whether and how to reuse that artifact.
        let evidence: PrEvidence;
        try {
          evidence = loadVerifiedStageArtifact<PrEvidence>(canonicalDirectory, identity.investigationId, "collect");
        } catch {
          throw new Error("Uncheckpointed collection receipt is invalid");
        }
        assertEvidenceIdentity(evidence, input);
        claim(root, canonicalDirectory, identity.investigationId, evidence, false);
      }
    }
    guard.assertOwned();
    return await runPrWorkflow(canonicalDirectory, input, {
      ...actions,
      async collect() {
        guard.assertOwned();
        const evidence = await actions.collect();
        guard.assertOwned();
        assertEvidenceIdentity(evidence, input);
        const investigationId = readInvestigationId(canonicalDirectory);
        claim(root, canonicalDirectory, investigationId, evidence);
        return evidence;
      },
      async prepare(...args) { guard.assertOwned(); const result = await actions.prepare(...args); guard.assertOwned(); return result; },
      async analyze(...args) { guard.assertOwned(); const result = await actions.analyze(...args); guard.assertOwned(); return result; },
      async generate(...args) { guard.assertOwned(); const result = await actions.generate(...args); guard.assertOwned(); return result; },
      async execute(...args) { guard.assertOwned(); const result = await actions.execute(...args); guard.assertOwned(); return result; },
      ...(actions.investigate ? { async investigate(...args: Parameters<NonNullable<PrWorkflowActions["investigate"]>>) { guard.assertOwned(); const result = await actions.investigate!(...args); guard.assertOwned(); return result; } } : {}),
    }, options);
  } finally {
    guard.release();
  }
}
