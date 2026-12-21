import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reconcilePrExecution, runPrWorkflow, type PrWorkflowActions, type PrWorkflowInput } from '../src/workflow/pr-workflow.js';
import { selectScenarios } from '../src/scenarios/selection.js';
import { publishPrWorkflow } from '../src/workflow/publish-pr.js';
import type { CommentApi } from '../src/github/report.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';

const input: PrWorkflowInput = { repository: 'owner/repo', number: 5, localRepository: '/repo', dataDirectory: '/data', image: `maven@sha256:${'c'.repeat(64)}`, cache: 'cache', timeoutMs: 1000, maxScenarios: 3 };
const evidence: PrEvidence = { repository: input.repository, number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: 'title', body: '', diff: 'diff', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
const selection = selectScenarios([{ id: 'one', behavior: 'behavior', input: 'input', expected: 'expected', rationale: 'reason', evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 }]);
function actions(calls: string[]): PrWorkflowActions {
  return {
    async collect() { calls.push('collect'); return evidence; },
    async prepare() { calls.push('prepare'); return { status: 'ready', cache: '/cache', baseSha: evidence.baseSha, headSha: evidence.headSha, image: input.image }; },
    async analyze() { calls.push('analyze'); return selection; },
    async generate() { calls.push('generate'); return [{ scenarioId: 'one', test: freezeTest('src/test/java/Test.java', Buffer.from('test')), evidenceDirectory: 'worker' }]; },
    async execute() { calls.push('execute'); return { outcome: 'raw' }; },
  };
}

test('resumes the same investigation without repeating completed stages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-workflow-'));
  const calls: string[] = [];
  try {
    const first = await runPrWorkflow(root, input, actions(calls), { stopAfter: 'analyze' });
    assert.equal(first.result.status, 'waiting');
    const second = await runPrWorkflow(root, input, actions(calls), { resume: true });
    assert.equal(second.result.status, 'succeeded');
    assert.equal(second.investigationId, first.investigationId);
    assert.deepEqual(calls, ['collect', 'prepare', 'analyze', 'generate', 'execute']);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'execute.json'), 'utf8')), { outcome: 'raw' });
    await assert.rejects(runPrWorkflow(root, { ...input, number: 6 }, actions(calls), { resume: true }), /input does not match/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('dependency preparation failure blocks paid analysis and is retained separately', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-blocked-')); const calls: string[] = [];
  const adapters = actions(calls);
  adapters.prepare = async () => { calls.push('prepare'); return { status: 'blocked', reason: 'missing_dependency' }; };
  try {
    const result = await runPrWorkflow(root, input, adapters);
    assert.equal(result.result.status, 'failed');
    assert.deepEqual(calls, ['collect', 'prepare']);
    assert.equal(JSON.parse(readFileSync(join(root, 'prepare.json'), 'utf8')).reason, 'missing_dependency');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('connects a completed workflow to a revision-checked mock publication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-end-to-end-')); const calls: string[] = [];
  const revisions = { baseSha: evidence.baseSha, headSha: evidence.headSha };
  const adapters = actions(calls);
  adapters.execute = async () => ({ suites: { revisions, base: { code: 0, timedOut: false }, candidate: { code: 0, timedOut: false } }, generated: { revisions, outcomes: [{ path: 'src/test/java/Test.java', base: 'passed', candidate: 'test_failure' }] } });
  let posted = '';
  const api: CommentApi = { async actor() { return 1; }, async current() { return { state: 'open', draft: false, ...revisions }; }, async comments() { return []; }, async create(body) { posted = body; return { id: 1 }; }, async update(id) { return { id }; } };
  try {
    const result = await runPrWorkflow(root, input, adapters);
    assert.equal(result.result.status, 'succeeded');
    assert.equal((await publishPrWorkflow(root, api, 1)).action, 'created');
    assert.match(posted, /not confirmed regressions/);
    assert.match(posted, /test_failure/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('reconciles only containers belonging to the recorded investigation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-reconcile-'));
  const investigationId = 'a1234567-1234-4567-8123-123456789abc';
  const commands: string[][] = [];
  try {
    writeFileSync(join(root, 'identity.json'), JSON.stringify({ investigationId }));
    writeFileSync(join(root, 'execute.started'), JSON.stringify({ investigationId }));
    await reconcilePrExecution(root, async (_program, args) => { commands.push(args); return { code: 0, stdout: '', stderr: '', timedOut: false }; });
    assert.equal(commands.length, 2);
    assert.ok(commands.every((args) => args.includes(`label=io.tenet.investigation=${investigationId}`)));
    assert.equal(JSON.parse(readFileSync(join(root, 'execution-reconciliation.json'), 'utf8')).investigationId, investigationId);
    writeFileSync(join(root, 'execute.started'), JSON.stringify({ investigationId: 'another' }));
    await assert.rejects(reconcilePrExecution(root), /identity mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('blocks replay when a stage was started without a completed artifact', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-workflow-'));
  const calls: string[] = [];
  try {
    await runPrWorkflow(root, input, actions(calls), { stopAfter: 'analyze' });
    writeFileSync(join(root, 'generate.started'), 'interrupted');
    const resumed = await runPrWorkflow(root, input, actions(calls), { resume: true });
    assert.equal(resumed.result.status, 'failed');
    assert.deepEqual(calls, ['collect', 'prepare', 'analyze']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
