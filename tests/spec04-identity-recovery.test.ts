import { strict as assert } from 'node:assert';
import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runStablePrWorkflow } from '../src/workflow/stable-pr-workflow.js';
import { stablePrKey } from '../src/workflow/investigation-record.js';
import { actions, config, evidence } from './helpers/spec04-identity-child.js';

function waitForPrepare(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('child did not enter prepare')), 15_000);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`child exited before prepare: ${code}/${signal}`));
    const onError = (error: Error) => finish(error);
    const onMessage = (message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === 'preparing' && 'investigationId' in message && typeof message.investigationId === 'string') finish(undefined, message.investigationId);
    };
    function finish(error?: Error, id?: string) {
      clearTimeout(timer);
      child.off('exit', onExit).off('error', onError).off('message', onMessage);
      if (error) reject(error); else resolve(id!);
    }
    child.on('exit', onExit).on('error', onError).on('message', onMessage);
  });
}

function exitAfterKill(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      try { assert.equal(code, null); assert.equal(signal, 'SIGKILL'); resolve(); } catch (error) { reject(error); }
    });
    if (!child.kill('SIGKILL')) reject(new Error('failed to SIGKILL child'));
  });
}

// Simulate a crash after the collect artifact and its receipt were durably written,
// but before Omega persisted the next checkpoint. Preserve the real earlier checkpoint.
async function uncheckpointedCollect(root: string) {
  const directory = join(root, 'run');
  let beforeCollect: Buffer | undefined;
  const first = await runStablePrWorkflow(directory, config(root), actions(async () => {
    beforeCollect = readFileSync(join(directory, 'checkpoint.json'));
    return evidence;
  }), { stopAfter: 'collect' });
  assert.equal(first.result.status, 'waiting');
  assert.ok(beforeCollect);
  const checkpoint = JSON.parse(beforeCollect.toString()) as { checkpoint: { completedNodeIds: string[] } };
  assert.ok(!checkpoint.checkpoint.completedNodeIds.includes('collect'));
  const attemptId = randomUUID();
  const artifact = readFileSync(join(directory, 'collect.json'));
  const receipt = { investigationId: first.investigationId, attemptId, stage: 'collect', sha256: createHash('sha256').update(artifact).digest('hex') };
  writeFileSync(join(directory, `attempt-${attemptId}.json`), JSON.stringify({ investigationId: first.investigationId, attemptId, startedAt: new Date().toISOString(), resumed: false }));
  writeFileSync(join(directory, 'collect.started'), JSON.stringify({ investigationId: first.investigationId, attemptId }));
  writeFileSync(join(directory, 'collect.receipt.json'), JSON.stringify(receipt));
  writeFileSync(join(directory, 'checkpoint.json'), beforeCollect);
  return { directory, id: first.investigationId, receipt };
}

test('receipt-valid uncheckpointed collect is reused without recollection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-uncheckpointed-'));
  try {
    const { directory, id } = await uncheckpointedCollect(root);
    let collect = 0, prepare = 0;
    const adapters = actions(async () => { collect++; throw Error('must not recollect'); });
    adapters.prepare = async () => { prepare++; return { status: 'blocked', reason: 'offline' }; };
    const resumed = await runStablePrWorkflow(directory, config(root), adapters, { resume: true });
    assert.equal(resumed.investigationId, id);
    assert.equal(resumed.result.status, 'failed'); // blocked prepare deliberately stops before analysis
    assert.equal(collect, 0);
    assert.equal(prepare, 1);
    assert.equal(JSON.parse(readFileSync(join(directory, 'prepare.json'), 'utf8')).reason, 'offline');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('invalid uncheckpointed collect receipts fail closed before any action', async (t) => {
  for (const mutation of ['missing', 'malformed', 'digest', 'stage', 'investigation', 'attempt', 'marker'] as const) {
    await t.test(mutation, async () => {
      const root = mkdtempSync(join(tmpdir(), 'tenet-invalid-receipt-'));
      try {
        const { directory, receipt } = await uncheckpointedCollect(root);
        const receiptPath = join(directory, 'collect.receipt.json');
        switch (mutation) {
          case 'missing': rmSync(receiptPath); break;
          case 'malformed': writeFileSync(receiptPath, '{'); break;
          case 'digest': writeFileSync(receiptPath, JSON.stringify({ ...receipt, sha256: '0'.repeat(64) })); break;
          case 'stage': writeFileSync(receiptPath, JSON.stringify({ ...receipt, stage: 'prepare' })); break;
          case 'investigation': writeFileSync(receiptPath, JSON.stringify({ ...receipt, investigationId: 'other' })); break;
          case 'attempt': writeFileSync(receiptPath, JSON.stringify({ ...receipt, attemptId: 'other' })); break;
          case 'marker': writeFileSync(join(directory, 'collect.started'), JSON.stringify({ investigationId: 'other', attemptId: receipt.attemptId })); break;
        }
        let calls = 0;
        const adapters = actions(async () => { calls++; return evidence; });
        adapters.prepare = async () => { calls++; return { status: 'blocked', reason: 'offline' }; };
        await assert.rejects(runStablePrWorkflow(directory, config(root), adapters, { resume: true }));
        assert.equal(calls, 0);
        assert.ok(!existsSync(join(directory, 'prepare.started')));
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
});

test('uncheckpointed receipt cannot create a missing identity claim', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-missing-claim-'));
  try {
    const { directory } = await uncheckpointedCollect(root);
    const claim = join(root, '.tenet-pr-identities-v1', `${stablePrKey(evidence)}.json`);
    rmSync(claim);
    await assert.rejects(runStablePrWorkflow(directory, config(root), actions(), { resume: true }), /claim/);
    assert.ok(!existsSync(claim));
    assert.ok(!existsSync(join(directory, 'prepare.started')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy locks and symlink guards fail closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-legacy-lock-'));
  try {
    const directory = join(root, 'run');
    mkdirSync(`${directory}.tenet-lock`);
    await assert.rejects(runStablePrWorkflow(directory, config(root), actions()), /locked/);
    assert.ok(existsSync(`${directory}.tenet-lock`));
    rmSync(`${directory}.tenet-lock`, { recursive: true });
    rmSync(`${directory}.tenet-guard`);
    symlinkSync(join(root, 'missing'), `${directory}.tenet-guard`);
    await assert.rejects(runStablePrWorkflow(directory, config(root), actions()));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('SIGKILL during prepare releases process ownership but interrupted stage remains fail-closed', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-sigkill-'));
  const directory = join(root, 'run');
  const child = fork(fileURLToPath(new URL('./helpers/spec04-identity-child.js', import.meta.url)), [root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    const id = await waitForPrepare(child);
    assert.ok(existsSync(join(directory, 'prepare.started')));
    assert.ok(!existsSync(join(directory, 'prepare.json')));
    await assert.rejects(runStablePrWorkflow(directory, config(root), actions(), { resume: true }), /locked/);
    await exitAfterKill(child);
    let recollect = 0, prepare = 0;
    const adapters = actions(async () => { recollect++; throw Error('must not recollect'); });
    adapters.prepare = async () => { prepare++; throw Error('must not replay interrupted prepare'); };
    const resumed = await runStablePrWorkflow(directory, config(root), adapters, { resume: true });
    assert.equal(resumed.investigationId, id);
    assert.equal(resumed.result.status, 'failed');
    assert.equal(recollect, 0);
    assert.equal(prepare, 0);
    assert.match(readFileSync(join(directory, 'events.jsonl'), 'utf8'), /prepare was interrupted/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise<void>((resolve) => child.once('exit', () => resolve())); }
    rmSync(root, { recursive: true, force: true });
  }
});
