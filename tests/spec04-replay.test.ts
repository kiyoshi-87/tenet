import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { authorizePrStageReplay } from "../src/workflow/pr-recovery.js";
import { runPrWorkflow, type PrWorkflowActions, type PrWorkflowInput } from "../src/workflow/pr-workflow.js";
import { selectScenarios } from "../src/scenarios/selection.js";
import { freezeTest } from "../src/sandbox/frozen-test.js";
import type { PrEvidence } from "../src/github/pr-evidence.js";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "tenet-replay-"));
  const investigationId = randomUUID();
  const input = { repository: "owner/repo", number: 1 };
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const save = (name: string, value: unknown) => writeFileSync(join(directory, name), JSON.stringify(value));
  save("identity.json", { investigationId, fingerprint });
  save("configuration.json", input);
  save("checkpoint.json", { investigationId, fingerprint, checkpoint: { completedNodeIds: ["collect", "prepare"] } });
  const start = () => {
    const attemptId = randomUUID();
    save(`attempt-${attemptId}.json`, { investigationId, attemptId });
    save("analyze.started", { investigationId, attemptId, startedAt: "now" });
  };
  start();
  return { directory, start, save, investigationId, fingerprint };
}

test("an authorized interrupted analysis resumes without repeating completed actions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tenet-replay-omega-"));
  const input: PrWorkflowInput = { repository: "owner/repo", number: 1, localRepository: "/repo", dataDirectory: "/data", image: "image", cache: "cache", timeoutMs: 1000, maxScenarios: 1 };
  const evidence: PrEvidence = { repository: input.repository, number: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), title: "title", body: "", diff: "diff", issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: "" };
  const selection = selectScenarios([{ id: "one", behavior: "behavior", input: "input", expected: "expected", rationale: "reason", evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 }]);
  const calls: string[] = [];
  let fail = true;
  const actions: PrWorkflowActions = {
    async collect() { calls.push("collect"); return evidence; },
    async prepare() { calls.push("prepare"); return { status: "ready", cache: "cache", baseSha: evidence.baseSha, headSha: evidence.headSha, image: input.image }; },
    async analyze() { calls.push("analyze"); if (fail) throw new Error("interrupted"); return selection; },
    async generate() { calls.push("generate"); return [{ scenarioId: "one", test: freezeTest("src/test/java/Test.java", Buffer.from("test")), evidenceDirectory: "worker" }]; },
    async execute() { calls.push("execute"); return {}; },
  };
  try {
    const first = await runPrWorkflow(directory, input, actions);
    assert.equal(first.result.status, "failed");
    // The baseline branch predates receipts; model the parent's new-format
    // attempt metadata without changing its workflow implementation.
    const path = join(directory, "analyze.started");
    const marker = JSON.parse(readFileSync(path, "utf8"));
    if (!marker.attemptId) {
      marker.attemptId = randomUUID();
      writeFileSync(path, JSON.stringify(marker));
      writeFileSync(join(directory, `attempt-${marker.attemptId}.json`), JSON.stringify({ investigationId: marker.investigationId, attemptId: marker.attemptId }));
    }
    authorizePrStageReplay(directory, "analyze");
    fail = false;
    const resumed = await runPrWorkflow(directory, input, actions, { resume: true });
    assert.equal(resumed.result.status, "succeeded");
    assert.deepEqual(calls, ["collect", "prepare", "analyze", "analyze", "generate", "execute"]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("authorizes at most two replays, preserving each interrupted marker", () => {
  const f = fixture();
  try {
    const original = readFileSync(join(f.directory, "analyze.started"), "utf8");
    assert.deepEqual(authorizePrStageReplay(f.directory, "analyze"), { replay: 1 });
    assert.equal(existsSync(join(f.directory, "analyze.started")), false);
    assert.equal(JSON.parse(readFileSync(join(f.directory, "replay-analyze-1.json"), "utf8")).marker, original);
    f.start();
    assert.deepEqual(authorizePrStageReplay(f.directory, "analyze"), { replay: 2 });
    f.start();
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /limit reached/);
    assert.equal(existsSync(join(f.directory, "analyze.started")), true);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("fails closed for partial output, completed checkpoint, unsupported stage, or legacy marker", () => {
  const f = fixture();
  try {
    f.save("analyze.json", { incomplete: true });
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /artifact or receipt/);
    rmSync(join(f.directory, "analyze.json"));
    f.save("analyze.receipt.json", {});
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /artifact or receipt/);
    rmSync(join(f.directory, "analyze.receipt.json"));
    f.save("generate.started", {});
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /Later stage evidence/);
    rmSync(join(f.directory, "generate.started"));
    f.save("checkpoint.json", { investigationId: f.investigationId, fingerprint: f.fingerprint, checkpoint: { completedNodeIds: ["analyze"] } });
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /already checkpointed/);
    assert.throws(() => authorizePrStageReplay(f.directory, "execute" as never), /not eligible/);
    f.save("checkpoint.json", { investigationId: f.investigationId, fingerprint: f.fingerprint, checkpoint: { completedNodeIds: ["collect", "prepare"] } });
    f.save("analyze.started", { investigationId: f.investigationId });
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /legacy/);
    assert.equal(existsSync(join(f.directory, "replay-analyze-1.json")), false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("fails closed on configuration or attempt identity mismatch", () => {
  const f = fixture();
  try {
    f.save("configuration.json", { repository: "other/repo", number: 1 });
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /configuration mismatch/);
    f.save("configuration.json", { repository: "owner/repo", number: 1 });
    const marker = JSON.parse(readFileSync(join(f.directory, "analyze.started"), "utf8"));
    f.save(`attempt-${marker.attemptId}.json`, { investigationId: "wrong", attemptId: marker.attemptId });
    assert.throws(() => authorizePrStageReplay(f.directory, "analyze"), /attempt identity mismatch/);
    assert.equal(existsSync(join(f.directory, "analyze.started")), true);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});
