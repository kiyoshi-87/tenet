import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runPrWorkflow } from '../src/workflow/pr-workflow.js';
import { actions, input } from './helpers/spec04-workflow-child.js';

const temp = () => mkdtempSync(join(tmpdir(), 'tenet-spec04-'));
const calls = (dir: string) => readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n');

test('real Omega process hard stop blocks replay of an uncertain execution', async () => {
  const dir = temp();
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/spec04-workflow-child.js', import.meta.url)), dir, 'execute'], { timeout: 30000 });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, 'SIGKILL');
    const checkpoint = JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8'));
    assert.ok(checkpoint.checkpoint.completedNodeIds.includes('generate'));
    const started = JSON.parse(readFileSync(join(dir, 'execute.started'), 'utf8'));
    assert.equal(started.investigationId, checkpoint.investigationId);
    assert.ok(started.attemptId);
    const result = await runPrWorkflow(dir, input, actions(dir), { resume: true });
    assert.equal(result.result.status, 'failed');
    assert.deepEqual(calls(dir), ['collect', 'prepare', 'analyze', 'generate', 'execute']);
    const attempts = readdirSync(dir).filter(name => /^attempt-.*\.json$/.test(name)).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')));
    assert.equal(attempts.length, 2);
    assert.equal(new Set(attempts.map(a => a.attemptId)).size, 2);
    assert.ok(attempts.every(a => a.investigationId === checkpoint.investigationId && a.omegaRunId));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hard-killed Omega resumes a completed checkpoint without repeating stages', async () => {
  const dir = temp();
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/spec04-workflow-child.js', import.meta.url)), dir, 'after-generate-checkpoint'], { timeout: 30000 });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, 'SIGKILL');
    const checkpoint = JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8'));
    assert.ok(checkpoint.checkpoint.completedNodeIds.includes('generate'));
    assert.ok(!readdirSync(dir).includes('execute.started'));
    const resumed = await runPrWorkflow(dir, input, actions(dir), { resume: true });
    assert.equal(resumed.investigationId, checkpoint.investigationId);
    assert.equal(resumed.result.status, 'succeeded');
    assert.deepEqual(calls(dir), ['collect', 'prepare', 'analyze', 'generate', 'execute', 'investigate']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reuses durable results even if checkpoint predates them', async () => {
  const dir = temp();
  try {
    await runPrWorkflow(dir, input, actions(dir), { stopAfter: 'analyze' });
    const oldCheckpoint = readFileSync(join(dir, 'checkpoint.json'));
    const complete = await runPrWorkflow(dir, input, actions(dir), { resume: true });
    assert.equal(complete.result.status, 'succeeded');
    writeFileSync(join(dir, 'checkpoint.json'), oldCheckpoint);
    const resumed = await runPrWorkflow(dir, input, actions(dir), { resume: true });
    assert.equal(resumed.result.status, 'succeeded');
    assert.deepEqual(calls(dir), ['collect', 'prepare', 'analyze', 'generate', 'execute', 'investigate']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('operator can explicitly adopt independently verified legacy checkpoint artifacts', async () => {
  const dir = temp();
  try {
    await runPrWorkflow(dir, input, actions(dir), { stopAfter: 'analyze' });
    for (const name of ['collect', 'prepare', 'analyze']) {
      unlinkSync(join(dir, `${name}.receipt.json`));
      const marker = JSON.parse(readFileSync(join(dir, `${name}.started`), 'utf8'));
      delete marker.attemptId;
      writeFileSync(join(dir, `${name}.started`), JSON.stringify(marker));
    }
    await assert.rejects(runPrWorkflow(dir, input, actions(dir), { resume: true }), /adoptLegacyArtifacts/);
    const resumed = await runPrWorkflow(dir, input, actions(dir), { resume: true, adoptLegacyArtifacts: true });
    assert.equal(resumed.result.status, 'succeeded');
    assert.deepEqual(calls(dir), ['collect', 'prepare', 'analyze', 'generate', 'execute', 'investigate']);
    const receipt = JSON.parse(readFileSync(join(dir, 'collect.receipt.json'), 'utf8'));
    assert.equal(receipt.legacyAdoption, true);
    writeFileSync(join(dir, 'collect.json'), '{}');
    await assert.rejects(runPrWorkflow(dir, input, actions(dir), { resume: true, adoptLegacyArtifacts: true }), /integrity mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy adoption cannot bless new-format incomplete or uncheckpointed artifacts', async () => {
  for (const damage of ['new-receipt', 'uncheckpointed']) {
    const dir = temp();
    try {
      await runPrWorkflow(dir, input, actions(dir), { stopAfter: 'analyze' });
      if (damage === 'new-receipt') unlinkSync(join(dir, 'collect.receipt.json'));
      if (damage === 'uncheckpointed') {
        const identity = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'));
        writeFileSync(join(dir, 'generate.started'), JSON.stringify({ investigationId: identity.investigationId }));
        writeFileSync(join(dir, 'generate.json'), '[]');
      }
      await assert.rejects(runPrWorkflow(dir, input, actions(dir), { resume: true, adoptLegacyArtifacts: true }), /artifact/);
      assert.deepEqual(calls(dir), ['collect', 'prepare', 'analyze']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('refuses tampered and incomplete committed artifacts before any resumed action', async () => {
  for (const damage of ['tamper', 'receipt', 'artifact', 'marker']) {
    const dir = temp();
    try {
      await runPrWorkflow(dir, input, actions(dir), { stopAfter: 'analyze' });
      if (damage === 'tamper') writeFileSync(join(dir, 'collect.json'), '{}');
      if (damage === 'receipt') unlinkSync(join(dir, 'collect.receipt.json'));
      if (damage === 'artifact') unlinkSync(join(dir, 'collect.json'));
      if (damage === 'marker') writeFileSync(join(dir, 'collect.started'), JSON.stringify({ investigationId: 'other', attemptId: 'other' }));
      await assert.rejects(runPrWorkflow(dir, input, actions(dir), { resume: true }), /collect artifact/);
      assert.deepEqual(calls(dir), ['collect', 'prepare', 'analyze']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
