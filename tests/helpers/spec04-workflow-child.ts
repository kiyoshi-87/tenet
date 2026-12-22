import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { freezeTest } from '../../src/sandbox/frozen-test.js';
import { selectScenarios } from '../../src/scenarios/selection.js';
import { runPrWorkflow, type PrWorkflowActions, type PrWorkflowInput } from '../../src/workflow/pr-workflow.js';
import type { PrEvidence } from '../../src/github/pr-evidence.js';

export const input: PrWorkflowInput = { repository: 'owner/repo', number: 5, localRepository: '/repo', dataDirectory: '/data', image: `maven@sha256:${'c'.repeat(64)}`, cache: '/cache', timeoutMs: 1000, maxScenarios: 3 };
export const evidence: PrEvidence = { repository: input.repository, number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: 'title', body: '', diff: '', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
const selection = selectScenarios([{ id: 'one', behavior: 'behavior', input: 'input', expected: 'expected', rationale: 'reason', evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 }]);
export function actions(directory: string, killAt?: string): PrWorkflowActions {
  const record = (stage: string) => {
    appendFileSync(join(directory, 'calls.log'), `${stage}\n`);
    if (stage === killAt) process.kill(process.pid, 'SIGKILL');
  };
  return {
    async collect() { record('collect'); return evidence; },
    async prepare() { record('prepare'); return { status: 'ready', cache: '/cache', baseSha: evidence.baseSha, headSha: evidence.headSha, image: input.image }; },
    async analyze() { record('analyze'); return selection; },
    async generate() { record('generate'); return [{ scenarioId: 'one', test: freezeTest('src/test/java/Test.java', Buffer.from('test')), evidenceDirectory: 'worker' }]; },
    async execute() { record('execute'); return { outcome: 'raw' }; },
    async investigate() { record('investigate'); return { status: 'complete' }; },
  };
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const directory = process.argv[2]!;
  if (process.argv[3] === 'after-generate-checkpoint') {
    const result = await runPrWorkflow(directory, input, actions(directory), { stopAfter: 'generate' });
    if (result.result.status !== 'waiting') throw new Error('Expected a drained checkpoint');
    process.kill(process.pid, 'SIGKILL');
  } else {
    await runPrWorkflow(directory, input, actions(directory, process.argv[3]));
  }
}
