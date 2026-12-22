import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { FrozenTest } from "../contracts/index.js";
import { restoreFrozenTest } from "../sandbox/frozen-test.js";
import { assertEvidenceIdentity, verifyStageArtifact, type PrWorkflowInput } from "./pr-workflow.js";
import { UUID_V4_PATTERN } from "../storage/fs.js";
import type { PrEvidence } from "../github/pr-evidence.js";
import type { ScenarioSelection } from "../scenarios/selection.js";
import { upsertReport, type CommentApi, type PublicationLineage } from "../github/report.js";
import { recomputeFindings, type GeneratedOutcome } from "../investigation/investigator.js";

type Revision = { baseSha: string; headSha: string };
export type BlockedWorkReason = "worker_failure" | "stage_timeout" | "investigation_timeout";

function verifiedBlockedEvidence(directory: string, expected?: { repository: string; number: number; baseSha: string; headSha: string }) {
  const identity = JSON.parse(readFileSync(join(directory, "identity.json"), "utf8")) as { investigationId: string; fingerprint: string };
  const config = JSON.parse(readFileSync(join(directory, "configuration.json"), "utf8")) as PrWorkflowInput;
  if (typeof identity.investigationId !== "string" || !UUID_V4_PATTERN.test(identity.investigationId) || createHash("sha256").update(JSON.stringify(config)).digest("hex") !== identity.fingerprint || !config.expectedRevision) throw new Error("Investigation identity mismatch");
  const evidence = JSON.parse(verifyStageArtifact(directory, identity.investigationId, "collect")) as PrEvidence;
  assertEvidenceIdentity(evidence, config);
  if (expected && (evidence.repository.toLowerCase() !== expected.repository.toLowerCase() || evidence.number !== expected.number || evidence.baseSha !== expected.baseSha || evidence.headSha !== expected.headSha)) throw new Error("Blocked report revision mismatch");
  return { identity, config, evidence };
}

export function canPublishBlockedPrWorkflow(directory: string, expected: { repository: string; number: number; baseSha: string; headSha: string }): boolean {
  try { verifiedBlockedEvidence(directory, expected); return true; } catch { return false; }
}
type Result = {
  suites: {
    revisions: Revision;
    base: { code: number | null; timedOut: boolean };
    candidate: { code: number | null; timedOut: boolean };
  };
  generated: {
    revisions: Revision;
    outcomes: GeneratedOutcome[];
    rerun?: { revisions: Revision };
  };
};

function latestAttemptLineage(directory: string, investigationId: string): PublicationLineage | undefined {
  let latest: { startedAt: string; attemptId: string; omegaRunId?: string } | undefined;
  for (const name of readdirSync(directory)) {
    if (!/^attempt-.*\.json$/.test(name)) continue;
    try {
      const record = JSON.parse(readFileSync(join(directory, name), "utf8")) as {
        investigationId?: unknown;
        attemptId?: unknown;
        startedAt?: unknown;
        omegaRunId?: unknown;
      };
      if (
        record.investigationId !== investigationId ||
        typeof record.attemptId !== "string" ||
        typeof record.startedAt !== "string"
      )
        continue;
      if (!latest || record.startedAt > latest.startedAt) {
        latest = {
          startedAt: record.startedAt,
          attemptId: record.attemptId,
          ...(typeof record.omegaRunId === "string" ? { omegaRunId: record.omegaRunId } : {}),
        };
      }
    } catch { /* Ignore unreadable attempt record. */ }
  }
  if (!latest) return undefined;
  return {
    attemptId: latest.attemptId,
    ...(latest.omegaRunId ? { omegaRunId: latest.omegaRunId } : {}),
  };
}

/** Publish only after execution artifacts exist and both workspace pairs match the collected revision. */
export async function publishPrWorkflow(
  directory: string,
  api: CommentApi,
  authorId: number,
  options?: { reconcileOnly?: boolean; blockedReason?: BlockedWorkReason; expectedJob?: { repository: string; number: number; baseSha: string; headSha: string } },
) {
  const read = <T>(name: string): T =>
    JSON.parse(readFileSync(join(directory, name), "utf8")) as T;
  if (options?.blockedReason) {
    if (!options.expectedJob) throw new Error("Blocked report job identity required");
    const { identity, config, evidence } = verifiedBlockedEvidence(directory, options.expectedJob);
    return upsertReport(join(directory, "publication"), {
      repository: evidence.repository, number: evidence.number, baseSha: evidence.baseSha, headSha: evidence.headSha,
      investigationId: identity.investigationId, issueNumbers: evidence.issues.map(issue => issue.number),
      issueReferencesTruncated: evidence.issueReferencesTruncated, image: config.image, status: "blocked", reason: options.blockedReason,
    }, api, authorId, latestAttemptLineage(directory, identity.investigationId), options);
  }
  const identity = read<{ investigationId: string; fingerprint: string }>(
    "identity.json",
  );
  const config = read<PrWorkflowInput>("configuration.json");
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(config))
    .digest("hex");
  if (identity.fingerprint !== fingerprint)
    throw new Error("Investigation configuration mismatch");
  const evidence = read<PrEvidence>("collect.json");
  assertEvidenceIdentity(evidence, config);
  const lineage = latestAttemptLineage(directory, identity.investigationId);
  const preparationPath = join(directory, "prepare.json");
  if (existsSync(preparationPath)) {
    const preparation = read<{ status?: unknown; reason?: unknown }>(
      "prepare.json",
    );
    if (preparation.status === "blocked") {
      const detail =
        typeof preparation.reason === "string" ? preparation.reason : "";
      const matches =
        /^Dependency validation: base=(ready|missing_dependency|infrastructure_error|validation_failed), candidate=(ready|missing_dependency|infrastructure_error|validation_failed)$/.exec(
          detail,
        );
      const reasons = matches ? [matches[1], matches[2]] : [];
      const reason = reasons.includes("infrastructure_error")
        ? "infrastructure_error"
        : reasons.includes("missing_dependency")
          ? "missing_dependency"
          : reasons.includes("validation_failed")
            ? "validation_failed"
            : "preparation_error";
      return upsertReport(
        join(directory, "publication"),
        {
          repository: evidence.repository,
          number: evidence.number,
          baseSha: evidence.baseSha,
          headSha: evidence.headSha,
          investigationId: identity.investigationId,
          issueNumbers: evidence.issues.map((issue) => issue.number),
          issueReferencesTruncated: evidence.issueReferencesTruncated,
          image: config.image,
          status: "blocked",
          reason,
        },
        api,
        authorId,
        lineage, options,
      );
    }
    if (preparation.status !== "ready")
      throw new Error("Invalid preparation status");
  }
  const result = read<Result>("execute.json");
  const generated =
    read<Array<{ scenarioId: string; test: FrozenTest }>>("generate.json");
  const selection = read<ScenarioSelection>("analyze.json");
  if (
    !Array.isArray(generated) ||
    !Array.isArray(selection.selected) ||
    generated.length !== selection.selected.length ||
    new Set(generated.map((entry) => entry.scenarioId)).size !==
      generated.length
  )
    throw new Error("Generated scenario mismatch");
  const tests = generated.map((entry) => entry.test);
  tests.forEach(restoreFrozenTest);
  if (
    tests.length === 0 ||
    tests.length !== result.generated.outcomes.length ||
    new Set(tests.map((test) => test.path)).size !== tests.length
  )
    throw new Error("Generated evidence mismatch");
  const outcomes = result.generated.outcomes.map((outcome) => {
    const entry = generated.find((item) => item.test.path === outcome.path);
    if (!entry) throw new Error("Generated evidence mismatch");
    const matched = selection.selected.filter(
      ({ scenario }) => scenario.id === entry.scenarioId,
    );
    if (
      matched.length !== 1 ||
      !Array.isArray(matched[0]!.scenario.evidenceRefs)
    )
      throw new Error("Generated scenario mismatch");
    const refs = matched[0]!.scenario.evidenceRefs;
    const citedIssueNumbers = evidence.issues
      .map((issue) => issue.number)
      .filter((id) => refs.includes(`issue:${id}`));
    return {
      ...outcome,
      sha256: entry.test.sha256,
      scenarioId: entry.scenarioId,
      citedIssueNumbers,
      citesPrBody: Boolean(evidence.body) && refs.includes("pr:body"),
    };
  });
  if (new Set(outcomes.map((outcome) => outcome.path)).size !== outcomes.length)
    throw new Error("Generated evidence mismatch");
  if (result.generated.outcomes.some((outcome) => outcome.rerun) && !result.generated.rerun?.revisions)
    throw new Error("Missing confirmation revision evidence");
  for (const revision of [
    result.suites.revisions,
    result.generated.revisions,
    ...(result.generated.rerun ? [result.generated.rerun.revisions] : []),
  ]) {
    if (
      revision.baseSha !== evidence.baseSha ||
      revision.headSha !== evidence.headSha
    )
      throw new Error("Execution revision mismatch");
  }
  const investigationPath = join(directory, "investigate.json");
  let findings;
  if (existsSync(investigationPath)) {
    const investigation = read<{ status?: unknown; findings?: unknown }>("investigate.json");
    if (investigation.status === "complete")
      findings = recomputeFindings(evidence, selection, generated, result.generated.outcomes, investigation.findings);
    else if (investigation.status !== "unavailable") throw new Error("Invalid investigation status");
  }
  return upsertReport(
    join(directory, "publication"),
    {
      repository: evidence.repository,
      number: evidence.number,
      baseSha: evidence.baseSha,
      headSha: evidence.headSha,
      investigationId: identity.investigationId,
      issueNumbers: evidence.issues.map((issue) => issue.number),
      issueReferencesTruncated: evidence.issueReferencesTruncated,
      image: config.image,
      suiteBase: result.suites.base,
      suiteCandidate: result.suites.candidate,
      outcomes,
      ...(findings ? { findings } : {}),
    },
    api,
    authorId,
    lineage, options,
  );
}
