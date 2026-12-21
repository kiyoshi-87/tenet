import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderReport, upsertReport, type CommentApi, type ReportInput } from '../src/github/report.js';

const input: ReportInput = { repository: 'owner/repo', number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), investigationId: 'investigation-1', issueNumbers: [4], issueReferencesTruncated: false, image: `maven@sha256:${'c'.repeat(64)}`, suiteBase: { code: 0, timedOut: false }, suiteCandidate: { code: 1, timedOut: false }, outcomes: [{ path: 'src/test/java/Test.java', sha256: 'd'.repeat(64), base: 'passed', candidate: 'test_failure' }] };
function fake() {
  const comments: Array<{ id: number; authorId: number; body: string }> = [];
  let creates = 0;
  const api: CommentApi = {
    async actor() { return 1; },
    async current() { return { state: 'open', draft: false, baseSha: input.baseSha, headSha: input.headSha }; },
    async comments() { return comments; },
    async create(body) { creates++; comments.push({ id: 12, authorId: 1, body }); return { id: 12 }; },
    async update(id, body) { const entry = comments.find((item) => item.id === id)!; entry.body = body; return { id }; },
  };
  return { api, comments, count: () => creates };
}

test('creates then reconciles one revision-specific comment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-report-')); const remote = fake();
  try {
    assert.equal((await upsertReport(dir, input, remote.api, 1)).action, 'created');
    assert.equal((await upsertReport(dir, input, remote.api, 1)).action, 'unchanged');
    assert.equal(remote.count(), 1);
    assert.match(remote.comments[0]!.body, /not confirmed regressions/);
    assert.match(remote.comments[0]!.body, /Linked issue #4/);
    assert.equal((await upsertReport(dir, { ...input, suiteBase: { code: 1, timedOut: false } }, remote.api, 1)).action, 'updated');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('updates a blocked report with later results without creating a second comment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-report-')); const remote = fake();
  try {
    const blocked = { ...input, status: 'blocked' as const, reason: 'missing_dependency' as const };
    const body = renderReport(blocked);
    assert.match(body, /not a regression finding/);
    assert.match(body, /No generated tests were run/);
    assert.equal((await upsertReport(dir, blocked, remote.api, 1)).action, 'created');
    assert.equal((await upsertReport(dir, input, remote.api, 1)).action, 'updated');
    assert.equal(remote.count(), 1);
    assert.throws(() => renderReport({ ...blocked, reason: '<script>' as never }), /Invalid blocked reason/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reconciles a lost create response instead of creating a duplicate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-report-')); const remote = fake();
  try {
    const create = remote.api.create;
    remote.api.create = async (body) => { await create(body); throw new Error('response lost'); };
    await assert.rejects(upsertReport(dir, input, remote.api, 1), /response lost/);
    assert.equal((await upsertReport(dir, input, remote.api, 1)).action, 'unchanged');
    assert.equal(remote.count(), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fails closed on stale PRs, duplicate comments, unsafe input and uncertain locks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-report-')); const remote = fake();
  try {
    remote.api.current = async () => ({ state: 'open', draft: false, baseSha: input.baseSha, headSha: 'c'.repeat(40) });
    await assert.rejects(upsertReport(dir, input, remote.api, 1), /no longer current/);
    assert.equal(remote.count(), 0);
    remote.api.actor = async () => 2;
    await assert.rejects(upsertReport(dir, input, remote.api, 1), /authenticated user/);
    remote.api.actor = async () => 1;
    remote.api.current = async () => ({ state: 'open', draft: false, baseSha: input.baseSha, headSha: input.headSha });
    const body = renderReport(input);
    remote.comments.push({ id: 1, authorId: 1, body }, { id: 2, authorId: 1, body });
    await assert.rejects(upsertReport(dir, input, remote.api, 1), /Duplicate/);
    writeFileSync(join(dir, 'publication.lock'), 'interrupted');
    await assert.rejects(upsertReport(dir, input, remote.api, 1), /locked/);
    assert.throws(() => renderReport({ ...input, outcomes: [{ ...input.outcomes[0]!, path: '../secret' }] }), /Invalid/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
