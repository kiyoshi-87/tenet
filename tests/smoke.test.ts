import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runSmoke } from '../scripts/smoke.js';

test('checkpoint restores completed agent and continues with assessment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-smoke-'));
  try {
    const first = await runSmoke(dir);
    const checkpoint = JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8')) as { logicalRunId: string; checkpoint: { completedNodeIds: string[]; state: { nodes: { summary: { content: string } } } } };
    assert.equal(checkpoint.logicalRunId, first.logicalRunId);
    assert.ok(checkpoint.checkpoint.completedNodeIds.includes('summary'));
    assert.match(checkpoint.checkpoint.state.nodes.summary.content, /shipping threshold/);
    const second = await runSmoke(dir, { resume: true });
    assert.equal(first.logicalRunId, second.logicalRunId);
    assert.equal(second.result.status, 'succeeded');
    const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line: string) => JSON.parse(line) as { kind: string; nodeId?: string });
    assert.equal(events.filter((event) => event.kind === 'workflow.step.started' && event.nodeId === 'summary').length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'assessment.json'), 'utf8')), { assessment: 'review', reason: 'Shipping threshold changed' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hard-killed smoke process resumes after the completed summary stage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-kill-'));
  try {
    const cli = fileURLToPath(new URL('../scripts/smoke.js', import.meta.url));
    const child = spawnSync(process.execPath, [cli, `--dir=${dir}`, '--crash-after-summary'], { timeout: 20_000 });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, 'SIGKILL');
    const saved = JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8')) as { logicalRunId: string; checkpoint: { completedNodeIds: string[] } };
    assert.ok(saved.checkpoint.completedNodeIds.includes('summary'));
    const resumed = await runSmoke(dir, { resume: true });
    assert.equal(resumed.logicalRunId, saved.logicalRunId);
    assert.equal(resumed.result.status, 'succeeded');
    const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line: string) => JSON.parse(line) as { kind: string; nodeId?: string });
    assert.equal(events.filter((event) => event.kind === 'workflow.step.started' && event.nodeId === 'summary').length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
