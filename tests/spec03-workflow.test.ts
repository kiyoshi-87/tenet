import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import { selectScenarios } from '../src/scenarios/selection.js';
import { runPrWorkflow, type PrWorkflowActions, type PrWorkflowInput } from '../src/workflow/pr-workflow.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';

const input: PrWorkflowInput = { repository: 'owner/repo', number: 5, localRepository: '/repo', dataDirectory: '/data', image: `maven@sha256:${'c'.repeat(64)}`, cache: '/cache', timeoutMs: 1000, maxScenarios: 3 };
const evidence: PrEvidence = { repository: input.repository, number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: 'title', body: '', diff: '', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
const selection = selectScenarios([{ id: 'one', behavior: 'behavior', input: 'input', expected: 'expected', rationale: 'reason', evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 }]);

test('checkpoints investigation after execution and passes the frozen evidence to the investigator', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tenet-spec03-workflow-'));
  const calls: string[] = [];
  const frozen = freezeTest('src/test/java/Test.java', Buffer.from('test'));
  const execution = { generated: { outcomes: [{ path: frozen.path, base: 'passed', candidate: 'test_failure' }] } };
  const actions: PrWorkflowActions = {
    async collect() { calls.push('collect'); return evidence; },
    async prepare() { calls.push('prepare'); return { status: 'ready', cache: '/cache', baseSha: evidence.baseSha, headSha: evidence.headSha, image: input.image }; },
    async analyze() { calls.push('analyze'); return selection; },
    async generate() { calls.push('generate'); return [{ scenarioId: 'one', test: frozen, evidenceDirectory: 'worker' }]; },
    async execute() { calls.push('execute'); return execution; },
    async investigate(actualEvidence, actualSelection, generated, actualExecution) {
      calls.push('investigate');
      assert.deepEqual(actualEvidence, evidence);
      assert.deepEqual(actualSelection, selection);
      assert.deepEqual(generated[0]?.test, frozen);
      assert.deepEqual(actualExecution, execution);
      return { status: 'complete', findings: [] };
    },
  };
  try {
    const first = await runPrWorkflow(directory, input, actions, { stopAfter: 'generate' });
    assert.equal(first.result.status, 'waiting');
    const resumed = await runPrWorkflow(directory, input, actions, { resume: true });
    assert.equal(resumed.result.status, 'succeeded');
    assert.deepEqual(calls, ['collect', 'prepare', 'analyze', 'generate', 'execute', 'investigate']);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'investigate.json'), 'utf8')), { status: 'complete', findings: [] });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('does not complete when investigation fails', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tenet-spec03-failure-'));
  const actions: PrWorkflowActions = {
    async collect() { return evidence; },
    async prepare() { return { status: 'ready', cache: '/cache', baseSha: evidence.baseSha, headSha: evidence.headSha, image: input.image }; },
    async analyze() { return selection; },
    async generate() { return [{ scenarioId: 'one', test: freezeTest('src/test/java/Test.java', Buffer.from('test')), evidenceDirectory: 'worker' }]; },
    async execute() { return {}; },
    async investigate() { throw new Error('invalid investigator output'); },
  };
  try {
    const result = await runPrWorkflow(directory, input, actions);
    assert.equal(result.result.status, 'failed');
    assert.match(readFileSync(join(directory, 'errors.jsonl'), 'utf8'), /invalid investigator output/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
