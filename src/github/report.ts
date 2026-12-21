import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { MavenOutcome } from "../contracts/index.js";
import { durableWrite } from "../storage/fs.js";
import { redactSecrets } from "../diagnostics/failure.js";
import { FINDING_CLASSIFICATIONS, isValidExecutionPair, type Finding } from "../investigation/investigator.js";

interface ReportIdentity {
  repository: string;
  number: number;
  baseSha: string;
  headSha: string;
  investigationId: string;
  issueNumbers: number[];
  issueReferencesTruncated: boolean;
  image: string;
}
export interface ReportInput extends ReportIdentity {
  suiteBase: { code: number | null; timedOut: boolean };
  suiteCandidate: { code: number | null; timedOut: boolean };
  findings?: Finding[];
  outcomes: Array<{
    path: string;
    sha256: string;
    base: MavenOutcome;
    candidate: MavenOutcome;
    scenarioId?: string;
    citedIssueNumbers?: number[];
    citesPrBody?: boolean;
  }>;
}
export interface BlockedReportInput extends ReportIdentity {
  status: "blocked";
  reason:
    | "missing_dependency"
    | "infrastructure_error"
    | "validation_failed"
    | "preparation_error";
}
type AnyReportInput = ReportInput | BlockedReportInput;
export interface CommentApi {
  actor(): Promise<number>;
  current(): Promise<{
    state: string;
    draft: boolean;
    baseSha: string;
    headSha: string;
  }>;
  comments(): Promise<Array<{ id: number; authorId: number; body: string }>>;
  create(body: string): Promise<{ id: number }>;
  update(id: number, body: string): Promise<{ id: number }>;
}
const outcomes = new Set<MavenOutcome>([
  "passed",
  "test_failure",
  "incompatible_test",
  "build_failure",
  "infrastructure_error",
  "missing_report",
  "invalid_report",
]);

export function renderReport(input: AnyReportInput): string {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
    !Number.isSafeInteger(input.number) ||
    input.number < 1 ||
    !/^[a-f0-9]{40}$/.test(input.baseSha) ||
    !/^[a-f0-9]{40}$/.test(input.headSha) ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(input.investigationId)
  )
    throw new Error("Invalid report identity");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*@sha256:[a-f0-9]{64}$/.test(input.image))
    throw new Error("Invalid execution image");
  if (
    !Array.isArray(input.issueNumbers) ||
    input.issueNumbers.length > 10 ||
    input.issueNumbers.some((id) => !Number.isSafeInteger(id) || id < 1) ||
    typeof input.issueReferencesTruncated !== "boolean"
  )
    throw new Error("Invalid intent references");
  const marker = createHash("sha256")
    .update(
      JSON.stringify([
        input.repository,
        input.number,
        input.baseSha,
        input.headSha,
        input.investigationId,
      ]),
    )
    .digest("hex");
  if ("status" in input) {
    if (
      input.status !== "blocked" ||
      ![
        "missing_dependency",
        "infrastructure_error",
        "validation_failed",
        "preparation_error",
      ].includes(input.reason)
    )
      throw new Error("Invalid blocked reason");
    return [
      `<!-- tenet-investigation:${marker} -->`,
      "## Tenet investigation — blocked",
      `Pinned base: \`${input.baseSha}\`  `,
      `Pinned PR head: \`${input.headSha}\``,
      "",
      `Dependency preparation outcome: **${input.reason}**.`,
      "No generated tests were run. This is not a regression finding; the investigation needs a prepared offline Maven cache and a successful validation of both revisions before it can continue.",
      "",
      "Reproduction: use the pinned revisions and the same restricted offline Maven/JDK image and dependency cache. Contact the operator for local preparation evidence and configuration.",
    ].join("\n");
  }
  if (!Array.isArray(input.outcomes) || input.outcomes.length > 20)
    throw new Error("Invalid generated-test outcomes");
  for (const suite of [input.suiteBase, input.suiteCandidate]) {
    if (
      typeof suite.timedOut !== "boolean" ||
      !(suite.code === null || Number.isSafeInteger(suite.code))
    )
      throw new Error("Invalid suite outcome");
  }
  for (const outcome of input.outcomes) {
    if (
      !/^src\/test\/java\/(?:[A-Za-z_$][\w$]*\/)*[A-Za-z_$][\w$]*\.java$/.test(
        outcome.path,
      ) ||
      !/^[a-f0-9]{64}$/.test(outcome.sha256) ||
      !outcomes.has(outcome.base) ||
      !outcomes.has(outcome.candidate) ||
      (outcome.scenarioId !== undefined &&
        !/^[A-Za-z0-9_-]{1,64}$/.test(outcome.scenarioId)) ||
      (outcome.citesPrBody !== undefined &&
        typeof outcome.citesPrBody !== "boolean") ||
      (outcome.citedIssueNumbers !== undefined &&
        (!Array.isArray(outcome.citedIssueNumbers) ||
          outcome.citedIssueNumbers.some(
            (id) => !input.issueNumbers.includes(id),
          )))
    )
      throw new Error("Invalid generated-test outcome");
  }
  if (
    input.findings !== undefined &&
    (!Array.isArray(input.findings) ||
      input.findings.length !== input.outcomes.length ||
      input.findings.some(
        (finding) =>
          !finding ||
          !FINDING_CLASSIFICATIONS.includes(finding.classification) ||
          !input.outcomes.some(
            (outcome) =>
              outcome.path === finding.path &&
              outcome.scenarioId === finding.scenarioId,
          ) ||
          typeof finding.rootCause !== "string" ||
          typeof finding.minimalInput !== "string" ||
          typeof finding.action !== "string" ||
          typeof finding.confidence !== "number" ||
          !Number.isFinite(finding.confidence) ||
          finding.confidence < 0 ||
          finding.confidence > 1 ||
          !Array.isArray(finding.codeLocations) ||
          !Array.isArray(finding.supportingEvidence) ||
          !Array.isArray(finding.contradictingEvidence) ||
          !isValidExecutionPair(finding.outcome) ||
          (finding.outcome.rerun !== undefined &&
            !isValidExecutionPair(finding.outcome.rerun)),
      ))
  )
    throw new Error("Invalid investigation findings");
  const safe = (value: string) => redactSecrets(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\`*_\[\]{}()#!|@]/g, "\\$&").replace(/[\r\n]+/g, " ");
  const suite = (value: ReportInput["suiteBase"]) =>
    `exit ${value.code === null ? "unavailable" : value.code}; timeout ${value.timedOut ? "yes" : "no"}`;
  return [
    `<!-- tenet-investigation:${marker} -->`,
    input.findings
      ? "## Tenet investigation — classified findings"
      : "## Tenet investigation — preliminary evidence",
    `Pinned base: \`${input.baseSha}\`  `,
    `Pinned PR head: \`${input.headSha}\``,
    "",
    "### Linked issues",
    ...(input.issueNumbers.length
      ? input.issueNumbers.map(
          (id) =>
            `- Linked issue #${id} was accessible; its relevance to intent has not been established.`,
        )
      : ["- No accessible linked issue evidence was collected."]),
    ...(input.issueReferencesTruncated
      ? [
          "- Additional linked issue references were not collected because the limit was reached.",
        ]
      : []),
    "",
    "### Existing Maven suites",
    `- Base: ${suite(input.suiteBase)}`,
    `- Integrated candidate: ${suite(input.suiteCandidate)}`,
    "",
    "### Generated tests",
    ...(input.outcomes.length
      ? input.outcomes.map((entry) => {
          const refs = [
            ...(entry.citesPrBody ? ["PR description"] : []),
            ...(entry.citedIssueNumbers ?? []).map((id) => `issue #${id}`),
          ];
          const scenario = entry.scenarioId
            ? `; scenario \`${entry.scenarioId}\``
            : "";
          const evidence = refs.length
            ? `analyst cited ${refs.join(", ")}; relevance is unverified`
            : "no validated intent reference";
          return `- \`${entry.path}\` (SHA-256 \`${entry.sha256}\`): base **${entry.base}**; candidate **${entry.candidate}**${scenario}; ${evidence}.`;
        })
      : ["- No generated-test results available."]),
    "",
    ...(input.findings ? [
      "### Investigation findings",
      ...input.findings.flatMap((finding) => [
        `- Scenario ${safe(finding.scenarioId)}: **${finding.classification}**; confidence ${finding.confidence}.`,
        `  - Minimal input: ${safe(finding.minimalInput)}. Root-cause assessment: ${safe(finding.rootCause)}.`,
        `  - Suggested action: ${safe(finding.action)}.`,
        ...(finding.outcome.failureSummary ? [`  - Candidate failure: ${safe(finding.outcome.failureSummary)}.`] : []),
        `  - Code locations (model assessment, not independently verified): ${finding.codeLocations.length ? finding.codeLocations.map(safe).join(", ") : "not identified"}.`,
        ...finding.supportingEvidence.map((item) => `  - Supporting intent (${safe(item.evidenceRef)}): “${safe(item.quote)}” — ${safe(item.relevance)}.`),
        ...finding.contradictingEvidence.map((item) => `  - Contradicting intent (${safe(item.evidenceRef)}): “${safe(item.quote)}” — ${safe(item.relevance)}.`),
        ...(finding.outcome.rerun ? [`  - Confirmation rerun: base **${finding.outcome.rerun.base}**; candidate **${finding.outcome.rerun.candidate}**.`] : ["  - No confirmation rerun recorded."]),
      ]),
      "Intent relevance and root cause are model assessments; review the cited evidence. Deterministic gates require matching reruns and relevant explicit intent before confirmation.",
    ] : ["These are preliminary execution outcomes, not confirmed regressions. A passing result does not establish full coverage; failing or incompatible tests require investigation and intent evidence. The existing suites and generated tests were run separately."]),
    "Passing selected tests does not prove that no regressions exist. Existing suites and generated tests were run separately.",
    "",
    "### Reproduction",
    `Use the pinned revisions above, integrate the head into the base, and inject the identical frozen tests identified by their SHA-256 hashes. In separate restricted containers using \`${input.image}\` and the prepared read-only Maven cache mounted at \`/cache\`, run \`mvn --offline --batch-mode -Dmaven.repo.local=/cache test\` for each revision. Contact the operator for the frozen test bytes and retained local evidence.`,
  ].join("\n");
}

/** Reconcile before every write; interrupted or ambiguous state fails closed. */
export async function upsertReport(
  directory: string,
  input: AnyReportInput,
  api: CommentApi,
  authorId: number,
): Promise<{ id: number; action: "created" | "updated" | "unchanged" }> {
  if (!Number.isSafeInteger(authorId) || authorId < 1)
    throw new Error("Invalid publication identity");
  const body = renderReport(input);
  const marker = body.split("\n", 1)[0]!;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const intentPath = join(directory, "publication-intent.json");
  const lockPath = join(directory, "publication.lock");
  const digest = createHash("sha256").update(body).digest("hex");
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error("Publication locked; manual reconciliation required");
    throw error;
  }
  closeSync(fd);
  try {
    if (existsSync(intentPath)) {
      const previous = JSON.parse(readFileSync(intentPath, "utf8")) as {
        marker?: unknown;
        authorId?: unknown;
      };
      if (previous.marker !== marker || previous.authorId !== authorId)
        throw new Error("Publication identity mismatch");
    }
    durableWrite(
      intentPath,
      JSON.stringify({
        marker,
        authorId,
        digest,
        expectedBase: input.baseSha,
        expectedHead: input.headSha,
      }),
    );
    const verify = async () => {
      const current = await api.current();
      if (
        current.state !== "open" ||
        current.draft !== false ||
        current.baseSha !== input.baseSha ||
        current.headSha !== input.headSha
      )
        throw new Error("PR revision is no longer current");
    };
    if ((await api.actor()) !== authorId)
      throw new Error("Publication author does not match authenticated user");
    await verify();
    const matches = (await api.comments()).filter(
      (comment) =>
        comment.authorId === authorId &&
        comment.body.split("\n", 1)[0] === marker,
    );
    if (matches.length > 1)
      throw new Error(
        "Duplicate report comments require manual reconciliation",
      );
    const existing = matches[0];
    if (existing && existing.body === body) {
      durableWrite(
        join(directory, "publication-receipt.json"),
        JSON.stringify({ id: existing.id, digest, action: "unchanged" }),
      );
      return { id: existing.id, action: "unchanged" };
    }
    await verify();
    const result = existing
      ? await api.update(existing.id, body)
      : await api.create(body);
    if (
      !Number.isSafeInteger(result.id) ||
      result.id < 1 ||
      (existing && result.id !== existing.id)
    )
      throw new Error("Invalid publication receipt");
    const action = existing ? "updated" : "created";
    durableWrite(
      join(directory, "publication-receipt.json"),
      JSON.stringify({ id: result.id, digest, action }),
    );
    return { id: result.id, action };
  } finally {
    unlinkSync(lockPath);
  }
}
