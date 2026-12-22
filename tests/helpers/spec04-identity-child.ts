import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrEvidence } from '../../src/github/pr-evidence.js';
import type { PrWorkflowActions, PrWorkflowInput } from '../../src/workflow/pr-workflow.js';
import { runStablePrWorkflow } from '../../src/workflow/stable-pr-workflow.js';

export const evidence: PrEvidence = { repository: 'owner/repo', number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: '', body: '', diff: '', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
export const config = (dataDirectory: string): PrWorkflowInput => ({ repository: evidence.repository, number: 5, localRepository: '/repo', dataDirectory, image: 'image', cache: 'cache', timeoutMs: 1000, maxScenarios: 1 });
export function actions(collect: () => Promise<PrEvidence> = async () => evidence): PrWorkflowActions {
  return { collect, async prepare() { return { status: 'blocked', reason: 'offline' }; }, async analyze() { throw Error('unexpected analyze'); }, async generate() { throw Error('unexpected generate'); }, async execute() { throw Error('unexpected execute'); } };
}

async function child(root: string): Promise<void> {
  const directory = join(root, 'run');
  const input = config(root);
  const first = await runStablePrWorkflow(directory, input, actions(), { stopAfter: 'collect' });
  assert.equal(first.result.status, 'waiting');
  const saved = JSON.parse(readFileSync(join(directory, 'checkpoint.json'), 'utf8')) as { checkpoint: { completedNodeIds: string[] } };
  assert.ok(saved.checkpoint.completedNodeIds.includes('collect'));
  const adapters = actions(async () => { throw Error('unexpected recollection'); });
  adapters.prepare = async () => {
    process.send?.({ type: 'preparing', investigationId: first.investigationId });
    return await new Promise<never>(() => {});
  };
  await runStablePrWorkflow(directory, input, adapters, { resume: true });
  throw Error('prepare unexpectedly completed');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.argv[2];
  if (!root) throw Error('missing temporary root');
  child(root).catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
