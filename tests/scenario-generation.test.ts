import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { generateScenarioTests } from '../src/scenarios/generate.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import { selectScenarios } from '../src/scenarios/selection.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';

const evidence: PrEvidence = { repository: 'owner/repo', number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: 'Change', body: '', diff: 'diff', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
const scenario = { id: 'one', behavior: 'behavior', input: 'input', expected: 'expected', rationale: 'reason', evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 };
const worker = { binary: 'test', accountFile: 'test', profile: 'test', model: 'test', evidenceRoot: 'test', timeoutMs: 1000 };

test('associates validated frozen output with selected scenarios', async () => {
  const result = await generateScenarioTests(evidence, selectScenarios([scenario]), worker, async ({ prompt }) => {
    assert.match(prompt, /untrusted source material/);
    return { test: freezeTest('src/test/java/GeneratedTest.java', Buffer.from('test')), evidenceDirectory: 'evidence', stderr: '' };
  });
  assert.equal(result[0]?.scenarioId, 'one');
  assert.equal(result[0]?.test.path, 'src/test/java/GeneratedTest.java');
});

test('rejects duplicate generated paths and corrupted frozen tests', async () => {
  const selection = selectScenarios([scenario, { ...scenario, id: 'two' }]);
  const generated = freezeTest('src/test/java/GeneratedTest.java', Buffer.from('test'));
  await assert.rejects(generateScenarioTests(evidence, selection, worker, async () => ({ test: generated, evidenceDirectory: 'evidence', stderr: '' })), /distinct/);
  await assert.rejects(generateScenarioTests(evidence, selection, worker, async () => ({ test: { ...generated, sha256: '0'.repeat(64) }, evidenceDirectory: 'evidence', stderr: '' })));
});
