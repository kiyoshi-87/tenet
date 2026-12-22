import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { authorizePrStageReplay } from '../src/workflow/pr-recovery.js';
import { runPrWorkflow } from '../src/workflow/pr-workflow.js';
import { actions, input } from './helpers/spec04-workflow-child.js';

test('replays an authorized analysis after a hard stop without repeating completed stages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-hard-stop-replay-'));
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/spec04-workflow-child.js', import.meta.url)), dir, 'analyze'], { timeout: 30_000 });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, 'SIGKILL');
    const checkpoint = JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8'));
    assert.ok(checkpoint.checkpoint.completedNodeIds.includes('prepare'));
    assert.equal(authorizePrStageReplay(dir, 'analyze').replay, 1);
    const resumed = await runPrWorkflow(dir, input, actions(dir), { resume: true });
    assert.equal(resumed.investigationId, checkpoint.investigationId);
    assert.equal(resumed.result.status, 'succeeded');
    assert.deepEqual(readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n'), ['collect', 'prepare', 'analyze', 'analyze', 'generate', 'execute', 'investigate']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
