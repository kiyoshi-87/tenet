import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FrozenTest } from "../contracts/index.js";
import { restoreFrozenTest } from "../sandbox/frozen-test.js";
import type { PrEvidence } from "../github/pr-evidence.js";
import type { ScenarioSelection } from "../scenarios/selection.js";
import { upsertReport, type CommentApi } from "../github/report.js";
import { recomputeFindings, type GeneratedOutcome } from "../investigation/investigator.js";
import {
  assertEvidenceIdentity,
  loadVerifiedStageArtifact,
  readLatestAttemptLineage,
  readVerifiedInvestigationIdentity,
  resolveBlockedPrepareReason,
  validateGeneratedSelectionAlignment,
  type ExpectedRevisionJob,
} from "./investigation-record.js";

type Revision = { baseSha: string; headSha: string };
export type BlockedWorkReason = "worker_failure" | "stage_timeout" | "investigation_timeout";

function verifiedBlockedEvidence(directory: string, expected?: ExpectedRevisionJob) {
  const { identity, config } = readVerifiedInvestigationIdentity(directory);
  if (!config.expectedRevision) throw new Error("Investigation identity mismatch");
  const evidence = loadVerifiedStageArtifact<PrEvidence>(directory, identity.investigationId, "collect");
  assertEvidenceIdentity(evidence, config);
  if (
    expected &&
    (evidence.repository.toLowerCase() !== expected.repository.toLowerCase() ||
      evidence.number !== expected.number ||
      evidence.baseSha !== expected.baseSha ||
      evidence.headSha !== expected.headSha)
  ) {
    throw new Error("Blocked report revision mismatch");
  }
  return { identity, config, evidence };
}

export function canPublishBlockedPrWorkflow(directory: string, expected: ExpectedRevisionJob): boolean {
  try {
    verifiedBlockedEvidence(directory, expected);
    return true;
  } catch {
    return false;
  }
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

/** Publish only after verified Stage Receipts exist and both workspace pairs match the collected revision. */
export async function publishPrWorkflow(
  directory: string,
  api: CommentApi,
  authorId: number,
  options?: { reconcileOnly?: boolean; blockedReason?: BlockedWorkReason; expectedJob?: ExpectedRevisionJob },
) {
  if (options?.blockedReason) {
    if (!options.expectedJob) throw new Error("Blocked report job identity required");
    const { identity, config, evidence } = verifiedBlockedEvidence(directory, options.expectedJob);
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
        reason: options.blockedReason,
      },
      api,
      authorId,
      readLatestAttemptLineage(directory, identity.investigationId),
      options,
    );
  }
  const { identity, config } = readVerifiedInvestigationIdentity(directory);
  const evidence = loadVerifiedStageArtifact<PrEvidence>(directory, identity.investigationId, "collect");
  assertEvidenceIdentity(evidence, config);
  const lineage = readLatestAttemptLineage(directory, identity.investigationId);
  if (existsSync(join(directory, "prepare.json"))) {
    const preparation = loadVerifiedStageArtifact<{
      status?: unknown;
      reason?: unknown;
      dependencyStatus?: unknown;
    }>(directory, identity.investigationId, "prepare");
    if (preparation.status === "blocked") {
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
          reason: resolveBlockedPrepareReason(preparation),
        },
        api,
        authorId,
        lineage,
        options,
      );
    }
    if (preparation.status !== "ready")
      throw new Error("Invalid preparation status");
  }
  const result = loadVerifiedStageArtifact<Result>(directory, identity.investigationId, "execute");
  const generated = loadVerifiedStageArtifact<Array<{ scenarioId: string; test: FrozenTest }>>(
    directory,
    identity.investigationId,
    "generate",
  );
  const selection = loadVerifiedStageArtifact<ScenarioSelection>(
    directory,
    identity.investigationId,
    "analyze",
  );
  validateGeneratedSelectionAlignment(selection, generated);
  const tests = generated.map((entry) => entry.test);
  tests.forEach(restoreFrozenTest);
  if (
    tests.length === 0 ||
    tests.length !== result.generated.outcomes.length
  ) {
    throw new Error("Generated evidence mismatch");
  }
  const outcomes = result.generated.outcomes.map((outcome) => {
    const entry = generated.find((item) => item.test.path === outcome.path);
    if (!entry) throw new Error("Generated evidence mismatch");
    const matched = selection.selected.filter(
      ({ scenario }) => scenario.id === entry.scenarioId,
    );
    if (
      matched.length !== 1 ||
      !Array.isArray(matched[0]!.scenario.evidenceRefs)
    ) {
      throw new Error("Generated scenario mismatch");
    }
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
    ) {
      throw new Error("Execution revision mismatch");
    }
  }
  let findings;
  if (existsSync(join(directory, "investigate.json"))) {
    const investigation = loadVerifiedStageArtifact<{ status?: unknown; findings?: unknown }>(
      directory,
      identity.investigationId,
      "investigate",
    );
    if (investigation.status === "complete") {
      findings = recomputeFindings(evidence, selection, generated, result.generated.outcomes, investigation.findings);
    } else if (investigation.status !== "unavailable") {
      throw new Error("Invalid investigation status");
    }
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
    lineage,
    options,
  );
}
