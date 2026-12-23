import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishPrWorkflow } from '../src/workflow/publish-pr.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import type { CommentApi } from '../src/github/report.js';

function createFixture(root: string, config: Record<string, unknown>) {
  const investigationId = randomUUID();
  const attemptId = randomUUID();
  const write = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value));
  write('identity.json', { investigationId, fingerprint: createHash('sha256').update(JSON.stringify(config)).digest('hex') });
  write('configuration.json', config);
  write(`attempt-${attemptId}.json`, { investigationId, attemptId, startedAt: new Date().toISOString(), resumed: false });
  const writeStage = (stage: string, value: unknown) => {
    const json = JSON.stringify(value);
    writeFileSync(join(root, `${stage}.json`), json);
    write(`${stage}.started`, { investigationId, attemptId, startedAt: new Date().toISOString() });
    write(`${stage}.receipt.json`, { investigationId, attemptId, stage, sha256: createHash('sha256').update(json).digest('hex') });
  };
  return { investigationId, attemptId, writeStage };
}

test('publishes a dependency blocker without claiming a regression', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-blocked-report-'));
  const revision = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };
  let posted = '';
  const api: CommentApi = { async actor() { return 1; }, async current() { return { state: 'open', draft: false, ...revision }; }, async comments() { return []; }, async create(body) { posted = body; return { id: 1 }; }, async update(id) { return { id }; } };
  try {
    const config = { repository: 'owner/repo', number: 5, image: `maven@sha256:${'d'.repeat(64)}` };
    const { writeStage } = createFixture(root, config);
    writeStage('collect', { repository: 'owner/repo', number: 5, issues: [], issueReferencesTruncated: false, ...revision });
    writeStage('prepare', { status: 'blocked', reason: 'Dependency validation: base=missing_dependency, candidate=ready' });
    assert.equal((await publishPrWorkflow(root, api, 1)).action, 'created');
    assert.match(posted, /missing_dependency/);
    assert.match(posted, /not a regression finding/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('publishes only evidence tied to matching pinned execution revisions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-publish-'));
  const baseSha = 'a'.repeat(40), headSha = 'b'.repeat(40);
  const revision = { baseSha, headSha }; let creates = 0; let posted = '';
  const api: CommentApi = { async actor() { return 1; }, async current() { return { state: 'open', draft: false, ...revision }; }, async comments() { return []; }, async create(body) { creates++; posted = body; return { id: 1 }; }, async update(id) { return { id }; } };
  try {
    const config = { repository: 'owner/repo', number: 5, image: `maven@sha256:${'d'.repeat(64)}` };
    const { writeStage } = createFixture(root, config);
    writeStage('generate', [{ scenarioId: 'boundary', test: freezeTest('src/test/java/Test.java', Buffer.from('test')) }]);
    writeStage('analyze', { selected: [{ scenario: { id: 'boundary', evidenceRefs: ['issue:4', 'issue:999', 'pr:body'] } }] });
    writeStage('collect', { repository: 'owner/repo', number: 5, body: 'Relevant description', issues: [{ number: 4 }], issueReferencesTruncated: false, ...revision });
    const result = { suites: { revisions: revision, base: { code: 0, timedOut: false }, candidate: { code: 0, timedOut: false } }, generated: { revisions: revision, outcomes: [{ path: 'src/test/java/Test.java', base: 'passed', candidate: 'passed' }] } };
    writeStage('execute', { ...result, generated: { ...result.generated, revisions: { ...revision, headSha: 'c'.repeat(40) } } });
    await assert.rejects(publishPrWorkflow(root, api, 1), /revision mismatch/);
    assert.equal(creates, 0);
    writeStage('execute', result);
    assert.equal((await publishPrWorkflow(root, api, 1)).action, 'created');
    assert.equal(creates, 1);
    assert.match(posted, /analyst cited PR description, issue #4; relevance is unverified/);
    assert.doesNotMatch(posted, /issue #999/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
