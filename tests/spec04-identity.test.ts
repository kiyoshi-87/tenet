import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PrEvidence } from '../src/github/pr-evidence.js';
import type { PrWorkflowActions, PrWorkflowInput } from '../src/workflow/pr-workflow.js';
import { runStablePrWorkflow } from '../src/workflow/stable-pr-workflow.js';
import { stablePrKey } from '../src/workflow/investigation-record.js';

const evidence: PrEvidence = { repository: 'Owner/Repo', number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: '', body: '', diff: '', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
const config = (dataDirectory: string): PrWorkflowInput => ({ repository: evidence.repository, number: 5, localRepository: '/repo', dataDirectory, image: 'image', cache: 'cache', timeoutMs: 1000, maxScenarios: 1 });
const actions = (collect: () => Promise<PrEvidence>): PrWorkflowActions => ({ collect, async prepare() { return { status: 'blocked', reason: 'offline' }; }, async analyze() { throw Error('unexpected'); }, async generate() { throw Error('unexpected'); }, async execute() { throw Error('unexpected'); } });

test('stable identity normalizes repository case and includes both revisions and PR', () => {
  const key = stablePrKey(evidence);
  assert.equal(key, stablePrKey({ ...evidence, repository: 'owner/repo' }));
  for (const changed of [{ number: 6 }, { baseSha: 'c'.repeat(40) }, { headSha: 'c'.repeat(40) }, { repository: 'other/repo' }]) assert.notEqual(key, stablePrKey({ ...evidence, ...changed }));
  assert.throws(() => stablePrKey({ ...evidence, headSha: 'bad' }), /Invalid stable/);
});

test('concurrent directories reserve one identity, retain the winner checkpoint, and permit distinct revisions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-identity-'));
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let arrivals = 0;
    const collect = async () => { if (++arrivals === 2) release(); await gate; return evidence; };
    const input = config(root);
    const results = await Promise.all([runStablePrWorkflow(join(root, 'one'), input, actions(collect), { stopAfter: 'collect' }), runStablePrWorkflow(join(root, 'two'), input, actions(collect), { stopAfter: 'collect' })]);
    assert.equal(results.filter((r) => r.result.status === 'waiting').length, 1);
    assert.equal(results.filter((r) => r.result.status === 'failed').length, 1);
    const winner = results[0]!.result.status === 'waiting' ? 'one' : 'two';
    assert.ok(readFileSync(join(root, winner, 'checkpoint.json')).length);
    const resumed = await runStablePrWorkflow(join(root, winner), input, actions(async () => { throw Error('must not recollect'); }), { resume: true });
    assert.equal(resumed.investigationId, results.find((r) => r.result.status === 'waiting')!.investigationId);
    const changed = { ...evidence, headSha: 'c'.repeat(40) };
    const other = await runStablePrWorkflow(join(root, 'three'), input, actions(async () => changed), { stopAfter: 'collect' });
    assert.equal(other.result.status, 'waiting');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('same directory cannot run concurrently and invalid claims fail closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-identity-'));
  try {
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const input = config(root);
    const first = runStablePrWorkflow(join(root, 'one'), input, actions(async () => { started(); await gate; return evidence; }), { stopAfter: 'collect' });
    await entered;
    await assert.rejects(runStablePrWorkflow(join(root, 'one'), input, actions(async () => evidence)), /locked/);
    const differentRoot = join(root, 'other-index');
    mkdirSync(differentRoot);
    await assert.rejects(runStablePrWorkflow(join(root, 'one'), config(differentRoot), actions(async () => evidence)), /locked/);
    release();
    assert.equal((await first).result.status, 'waiting');
    const index = join(root, '.tenet-pr-identities-v1');
    const record = readdirSync(index).find((name) => name.endsWith('.json'))!;
    writeFileSync(join(index, record), '{');
    await assert.rejects(runStablePrWorkflow(join(root, 'one'), input, actions(async () => evidence), { resume: true }), /incomplete/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
