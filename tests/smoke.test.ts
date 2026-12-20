import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSmoke } from '../src/smoke.js';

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
