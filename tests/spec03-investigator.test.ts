import { strict as assert } from "node:assert";
import { test } from "node:test";
import { functionModel } from "@future-agi/omega-core/testing";
import type { PrEvidence } from "../src/github/pr-evidence.js";
import type { ScenarioSelection } from "../src/scenarios/selection.js";
import { investigate, recomputeFindings, type GeneratedOutcome, type ModelFinding } from "../src/investigation/investigator.js";

const evidence: PrEvidence = { repository: "a/b", number: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), title: "Fix boundary", body: "Zero must remain valid. Negative values are rejected.", diff: "diff", issues: [{ number: 2, title: "Boundary", body: "Zero is valid." }], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: "now" };
const selection: ScenarioSelection = { selected: [{ scenario: { id: "zero", behavior: "zero", input: "0", expected: "valid", rationale: "boundary", evidenceRefs: [], risk: 1, relevance: 1, confidence: 1 }, reason: "test" }], omitted: [], coverage: "limited" };
const generated = [{ scenarioId: "zero", test: { path: "Test.java", sha256: "a", contentBase64: "" } }];
const quote = { evidenceRef: "pr:body", quote: "Zero must remain valid.", relevance: "Zero input must work" };
const assessment: ModelFinding = { scenarioId: "zero", path: "Test.java", recommendation: "confirmed_regression", rootCause: "Changed boundary", codeLocations: ["Example.java:1"], minimalInput: "0", confidence: 0.8, action: "Review boundary", supportingEvidence: [quote], contradictingEvidence: [] };
const stable: GeneratedOutcome = { path: "Test.java", base: "passed", candidate: "test_failure", failureSignature: "assertion", rerun: { base: "passed", candidate: "test_failure", failureSignature: "assertion" } };
const model = (value: unknown) => functionModel({ id: "investigator-test", respond: () => JSON.stringify(value) });

test("real Omega agent workflow produces validated findings", async () => {
  let calls = 0;
  const usage: unknown[] = [];
  const provider = functionModel({ id: "investigator-workflow", respond: () => { calls++; return JSON.stringify([assessment]); } });
  const result = await investigate(evidence, selection, generated, [stable], provider, entry => usage.push(entry));
  assert.equal(calls, 1);
  assert.equal((usage[0] as { status: string }).status, 'completed');
  assert.equal(result[0]?.classification, "confirmed_regression");
  assert.deepEqual(result[0]?.supportingEvidence, [quote]);
});

test("deterministic gates override recommendation and handle outcome classes", () => {
  const cases: Array<[GeneratedOutcome, string]> = [
    [{ ...stable, rerun: undefined }, "ambiguous"],
    [{ ...stable, failureSignature: undefined }, "ambiguous"],
    [{ ...stable, rerun: { ...stable.rerun!, failureSignature: "different" } }, "flaky"],
    [{ ...stable, rerun: { ...stable.rerun!, candidate: "passed" } }, "flaky"],
    [{ path: stable.path, base: "test_failure", candidate: "test_failure" }, "preexisting_or_invalid"],
    [{ path: stable.path, base: "passed", candidate: "passed" }, "no_regression"],
    [{ path: stable.path, base: "passed", candidate: "infrastructure_error" }, "infrastructure_failure"],
    [{ path: stable.path, base: "passed", candidate: "build_failure" }, "build_failure"],
    [{ path: stable.path, base: "test_failure", candidate: "passed" }, "ambiguous"],
    [{ path: stable.path, base: "incompatible_test", candidate: "test_failure" }, "incompatible_test"],
  ];
  for (const [outcome, expected] of cases) assert.equal(recomputeFindings(evidence, selection, generated, [outcome], [assessment])[0]?.classification, expected);
  assert.equal(recomputeFindings(evidence, selection, generated, [stable], [{ ...assessment, supportingEvidence: [] }])[0]?.classification, "ambiguous");
  assert.equal(recomputeFindings(evidence, selection, generated, [stable], [{ ...assessment, recommendation: 'ambiguous' }])[0]?.classification, 'ambiguous');
  assert.equal(recomputeFindings(evidence, selection, generated, [stable], [{ ...assessment, contradictingEvidence: [quote] }])[0]?.classification, "ambiguous");
  assert.equal(recomputeFindings({ ...evidence, unavailableIssues: [3] }, selection, generated, [stable], [assessment])[0]?.classification, "ambiguous");
  assert.equal(recomputeFindings(evidence, selection, generated, [stable], [{ ...assessment, recommendation: "expected_change", supportingEvidence: [], contradictingEvidence: [quote] }])[0]?.classification, "expected_change");
  const improved: GeneratedOutcome = { path: stable.path, base: "test_failure", candidate: "passed" };
  assert.equal(recomputeFindings(evidence, selection, generated, [improved], [{ ...assessment, recommendation: "expected_change", supportingEvidence: [quote], contradictingEvidence: [] }])[0]?.classification, "expected_change");
  assert.equal(recomputeFindings({ ...evidence, unavailableIssues: [3] }, selection, generated, [improved], [{ ...assessment, recommendation: "expected_change", supportingEvidence: [quote], contradictingEvidence: [] }])[0]?.classification, "ambiguous");
  assert.equal(recomputeFindings({ ...evidence, issueReferencesTruncated: true }, selection, generated, [improved], [{ ...assessment, recommendation: "expected_change", supportingEvidence: [quote], contradictingEvidence: [] }])[0]?.classification, "ambiguous");
  assert.throws(() => recomputeFindings(evidence, selection, generated, [{ ...stable, failureSignature: "ghp_" + "a".repeat(36) }], [assessment]), /Invalid execution outcome/);
  assert.equal(recomputeFindings(evidence, selection, generated, [stable], [{ ...assessment, classification: "no_regression" }])[0]?.classification, "confirmed_regression");
});

test("rejects invented citations, invalid model findings and mismatched mappings", async () => {
  for (const bad of [
    { ...assessment, supportingEvidence: [{ ...quote, quote: "invented" }] },
    { ...assessment, supportingEvidence: [{ ...quote, evidenceRef: "issue:99" }] },
    { ...assessment, confidence: 2 },
    { ...assessment, scenarioId: "other" },
    { ...assessment, rootCause: "x".repeat(2001) },
  ]) await assert.rejects(investigate(evidence, selection, generated, [stable], model([bad])), /Invalid investigator/);
  await assert.rejects(investigate(evidence, selection, generated, [stable], functionModel({ id: "bad-json", respond: () => "not json" })), /Invalid investigator JSON/);
  await assert.rejects(investigate(evidence, selection, generated, [{ ...stable, path: "other" }], model([assessment])), /outcome mapping/);
});

test("omits contentBase64 from investigator prompt and reports empty reasoning output clearly", async () => {
  let seenPrompt = "";
  const sentinel = "BASE64_SENTINEL_DO_NOT_SEND";
  const withBytes = [{ scenarioId: "zero", test: { path: "Test.java", sha256: "a", contentBase64: sentinel } }];
  const provider = functionModel({
    id: "investigator-empty-reasoning",
    respond: (request) => {
      seenPrompt = JSON.stringify(request);
      return { content: "", usage: { inputTokens: 10, outputTokens: 0, totalTokens: 8202, reasoningTokens: 8192 } };
    },
  });
  await assert.rejects(
    investigate(evidence, selection, withBytes, [stable], provider, undefined, 2),
    /no finding text after reasoning/,
  );
  assert.equal(seenPrompt.includes(sentinel), false);
  const fencedProvider = functionModel({ id: "fenced-json", respond: () => "```json\n" + JSON.stringify([assessment]) + "\n```" });
  const fencedResult = await investigate(evidence, selection, withBytes, [stable], fencedProvider, undefined, 2);
  assert.equal(fencedResult[0]?.classification, "confirmed_regression");
});
