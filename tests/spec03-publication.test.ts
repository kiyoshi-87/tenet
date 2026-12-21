import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishPrWorkflow } from '../src/workflow/publish-pr.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import { renderReport, type CommentApi } from '../src/github/report.js';

const revision = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };
const path = 'src/test/java/Test.java';
const outcome = { path, base: 'passed', candidate: 'test_failure', failureSignature: 'same', rerun: { base: 'passed', candidate: 'test_failure', failureSignature: 'same' } };
const assessment = { scenarioId: 'boundary', path, recommendation: 'confirmed_regression' as const, classification: 'confirmed_regression' as const, rootCause: '<script>alert(1)</script>', codeLocations: ['src/A.java:1'], minimalInput: '0', confidence: 0.8, action: 'review', supportingEvidence: [{ evidenceRef: 'pr:body', quote: 'Zero must remain valid.', relevance: 'Explicit boundary rule' }], contradictingEvidence: [] };

test('publishes recomputed findings, escapes model text, and checks confirmation revisions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-spec03-report-'));
  let posted = '';
  const api: CommentApi = { async actor() { return 1; }, async current() { return { state: 'open', draft: false, ...revision }; }, async comments() { return []; }, async create(body) { posted = body; return { id: 1 }; }, async update(id) { return { id }; } };
  const write = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value));
  try {
    const config = { repository: 'owner/repo', number: 5, image: `maven@sha256:${'d'.repeat(64)}` };
    write('identity.json', { investigationId: 'test-run', fingerprint: createHash('sha256').update(JSON.stringify(config)).digest('hex') });
    write('configuration.json', config);
    write('generate.json', [{ scenarioId: 'boundary', test: freezeTest(path, Buffer.from('test')) }]);
    write('analyze.json', { selected: [{ scenario: { id: 'boundary', evidenceRefs: ['pr:body'] } }] });
    write('collect.json', { repository: 'owner/repo', number: 5, title: 'title', body: 'Zero must remain valid.', issues: [], unavailableIssues: [], issueReferencesTruncated: false, ...revision });
    write('investigate.json', { status: 'complete', findings: [assessment] });
    const execution = { suites: { revisions: revision, base: { code: 0, timedOut: false }, candidate: { code: 0, timedOut: false } }, generated: { revisions: revision, outcomes: [outcome], rerun: { revisions: revision } } };
    write('execute.json', { ...execution, generated: { ...execution.generated, rerun: { revisions: { ...revision, headSha: 'c'.repeat(40) } } } });
    await assert.rejects(publishPrWorkflow(root, api, 1), /revision mismatch/);
    write('execute.json', { ...execution, generated: { ...execution.generated, rerun: undefined } });
    await assert.rejects(publishPrWorkflow(root, api, 1), /Missing confirmation revision/);
    write('execute.json', { ...execution, generated: { ...execution.generated, outcomes: [{ ...outcome, rerun: { ...outcome.rerun, failureSignature: 'changed' } }] } });
    await publishPrWorkflow(root, api, 1);
    assert.match(posted, /## Tenet investigation — classified findings/);
    assert.match(posted, /\*\*flaky\*\*/);
    assert.doesNotMatch(posted, /\*\*confirmed_regression\*\*/);
    assert.match(posted, /&lt;script&gt;/);
    assert.match(posted, /does not prove that no regressions exist/);
    assert.throws(() => renderReport({
      repository: 'owner/repo', number: 5, baseSha: revision.baseSha, headSha: revision.headSha,
      investigationId: 'test-run', image: config.image, issueNumbers: [], issueReferencesTruncated: false,
      suiteBase: { code: 0, timedOut: false }, suiteCandidate: { code: 0, timedOut: false },
      outcomes: [{ path, sha256: 'a'.repeat(64), scenarioId: 'boundary', base: 'passed', candidate: 'test_failure' }],
      findings: [{ ...assessment, classification: 'confirmed_regression', confidence: 1.5, outcome: { path, base: 'passed', candidate: 'test_failure' } }],
    }), /Invalid investigation findings/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
