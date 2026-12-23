import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertEvidenceIdentity,
  initializeInvestigationRecord,
  resolveBlockedPrepareReason,
  verifyStageArtifact,
  writeAttemptRecord,
  writeStageArtifactWithReceipt,
} from '../src/workflow/investigation-record.js';
import { runPrWorkflow, type PrWorkflowActions, type PrWorkflowInput } from '../src/workflow/pr-workflow.js';
import { publishPrWorkflow } from '../src/workflow/publish-pr.js';
import { selectScenarios } from '../src/scenarios/selection.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import type { CommentApi } from '../src/github/report.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';

const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const input: PrWorkflowInput = {
  repository: 'Owner/Repo',
  number: 7,
  localRepository: '/repo',
  dataDirectory: '/data',
  image: `maven@sha256:${'c'.repeat(64)}`,
  cache: 'cache',
  timeoutMs: 1000,
  maxScenarios: 1,
  expectedRevision: { baseSha, headSha },
};
const evidence: PrEvidence = {
  repository: 'owner/repo',
  number: 7,
  baseSha,
  headSha,
  title: 'title',
  body: '',
  diff: 'diff',
  issues: [],
  unavailableIssues: [],
  issueReferencesTruncated: false,
  checks: {},
  commitStatus: {},
  fetchedAt: '',
};
const selection = selectScenarios([
  { id: 'one', behavior: 'behavior', input: 'input', expected: 'expected', rationale: 'reason', evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 },
]);

function mockApi(): CommentApi {
  return {
    async actor() { return 1; },
    async current() { return { state: 'open', draft: false, baseSha, headSha }; },
    async comments() { return []; },
    async create() { return { id: 1 }; },
    async update(id) { return { id }; },
  };
}

function completedActions(): PrWorkflowActions {
  return {
    async collect() { return evidence; },
    async prepare() { return { status: 'ready', cache: '/cache', baseSha, headSha, image: input.image }; },
    async analyze() { return selection; },
    async generate() { return [{ scenarioId: 'one', test: freezeTest('src/test/java/Test.java', Buffer.from('test')), evidenceDirectory: 'worker' }]; },
    async execute() {
      return {
        suites: { revisions: { baseSha, headSha }, base: { code: 0, timedOut: false }, candidate: { code: 0, timedOut: false } },
        generated: { revisions: { baseSha, headSha }, outcomes: [{ path: 'src/test/java/Test.java', base: 'passed', candidate: 'passed' }] },
      };
    },
  };
}

test('assertEvidenceIdentity matches repository case-insensitively and enforces number and SHAs', () => {
  assert.doesNotThrow(() => assertEvidenceIdentity(evidence, input));
  assert.throws(() => assertEvidenceIdentity({ ...evidence, repository: 'other/repo' }, input), /identity mismatch/);
  assert.throws(() => assertEvidenceIdentity({ ...evidence, number: 8 }, input), /identity mismatch/);
  assert.throws(() => assertEvidenceIdentity({ ...evidence, headSha: 'd'.repeat(40) }, input), /identity mismatch/);
});

test('resolveBlockedPrepareReason prefers structured dependencyStatus and supports legacy reason strings', () => {
  assert.equal(
    resolveBlockedPrepareReason({
      dependencyStatus: { base: 'ready', candidate: 'infrastructure_error' },
      reason: 'Dependency validation: base=missing_dependency, candidate=ready',
    }),
    'infrastructure_error',
  );
  assert.equal(
    resolveBlockedPrepareReason({
      reason: 'Dependency validation: base=missing_dependency, candidate=ready',
    }),
    'missing_dependency',
  );
  assert.equal(resolveBlockedPrepareReason({ reason: 'unexpected failure' }), 'preparation_error');
});

test('publishPrWorkflow verifies Stage Receipts across non-blocked artifacts and rejects missing attempts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-record-publish-'));
  try {
    await runPrWorkflow(root, input, completedActions());
    const executeReceipt = JSON.parse(
      readFileSync(join(root, 'execute.receipt.json'), 'utf8'),
    ) as { attemptId: string };
    const attemptPath = join(root, `attempt-${executeReceipt.attemptId}.json`);
    const savedAttempt = readFileSync(attemptPath, 'utf8');
    unlinkSync(attemptPath);
    await assert.rejects(publishPrWorkflow(root, mockApi(), 1), /collect artifact integrity mismatch/);
    writeFileSync(attemptPath, savedAttempt);
    assert.equal((await publishPrWorkflow(root, mockApi(), 1)).action, 'created');
    const executeReceiptPath = join(root, 'execute.receipt.json');
    const savedExecuteReceipt = readFileSync(executeReceiptPath, 'utf8');
    unlinkSync(executeReceiptPath);
    await assert.rejects(publishPrWorkflow(root, mockApi(), 1), /execute artifact is incomplete/);
    writeFileSync(executeReceiptPath, savedExecuteReceipt);
    unlinkSync(join(root, 'analyze.receipt.json'));
    await assert.rejects(publishPrWorkflow(root, mockApi(), 1), /analyze artifact is incomplete/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyStageArtifact rejects symlinks and exempts only legacyAdoption receipts from attempt files', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-record-symlink-'));
  const outside = mkdtempSync(join(tmpdir(), 'tenet-record-outside-'));
  try {
    const { investigationId } = initializeInvestigationRecord(root, input);
    const attemptId = randomUUID();
    const target = join(outside, 'collect.json');
    const json = JSON.stringify(evidence);
    writeFileSync(target, json);
    writeAttemptRecord(root, { investigationId, attemptId, startedAt: new Date().toISOString(), resumed: false });
    writeFileSync(join(root, 'collect.started'), JSON.stringify({ investigationId, attemptId }));
    writeFileSync(join(root, 'collect.receipt.json'), JSON.stringify({
      investigationId,
      attemptId,
      stage: 'collect',
      sha256: createHash('sha256').update(json).digest('hex'),
    }));
    symlinkSync(target, join(root, 'collect.json'));
    assert.throws(() => verifyStageArtifact(root, investigationId, 'collect'), /collect artifact integrity mismatch/);
    unlinkSync(join(root, 'collect.json'));
    writeStageArtifactWithReceipt(root, investigationId, attemptId, 'collect', evidence);
    assert.equal(verifyStageArtifact(root, investigationId, 'collect'), json);

    const adoptionId = randomUUID();
    writeFileSync(join(root, 'collect.started'), JSON.stringify({ investigationId, attemptId: adoptionId, legacyAdoption: true }));
    writeFileSync(join(root, 'collect.receipt.json'), JSON.stringify({
      investigationId,
      attemptId: adoptionId,
      stage: 'collect',
      sha256: createHash('sha256').update(json).digest('hex'),
      legacyAdoption: true,
    }));
    assert.equal(verifyStageArtifact(root, investigationId, 'collect'), json);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('runPrWorkflow rejects tampered configuration.json on resume', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-record-config-'));
  try {
    await runPrWorkflow(root, input, completedActions(), { stopAfter: 'analyze' });
    writeFileSync(join(root, 'configuration.json'), JSON.stringify({ ...input, maxScenarios: 99 }));
    await assert.rejects(runPrWorkflow(root, input, completedActions(), { resume: true }), /configuration mismatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
