import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderReport, upsertReport, type CommentApi, type ReportInput } from '../src/github/report.js';

const input: ReportInput = {
  repository: 'owner/repo', number: 1, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
  investigationId: 'run-1', issueNumbers: [], issueReferencesTruncated: false,
  image: `maven@sha256:${'c'.repeat(64)}`, suiteBase: { code: 0, timedOut: false },
  suiteCandidate: { code: 0, timedOut: false }, outcomes: [],
};
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-publication-'));
  const comments: Array<{ id: number; authorId: number; body: string }> = [];
  let writes = 0;
  const api: CommentApi = {
    async actor() { return 1; },
    async current() { return { state: 'open', draft: false, baseSha: input.baseSha, headSha: input.headSha }; },
    async comments() { return comments; },
    async create(body) { writes++; comments.push({ id: 7, authorId: 1, body }); return { id: 7 }; },
    async update(id, body) { writes++; comments[0]!.body = body; return { id }; },
  };
  return { dir, comments, api, writes: () => writes, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeLegacyIntent(dir: string) {
  const body = renderReport(input);
  writeFileSync(join(dir, 'publication-intent.json'), JSON.stringify({
    marker: body.split('\n', 1)[0], authorId: 1,
    digest: createHash('sha256').update(body).digest('hex'),
    expectedBase: input.baseSha, expectedHead: input.headSha,
  }));
  return body;
}

test('legacy intent reconciles matching remote content before updating changed report', async () => {
  const f = fixture();
  try {
    const body = writeLegacyIntent(f.dir);
    f.comments.push({ id: 7, authorId: 1, body });
    const changed = { ...input, suiteBase: { code: 1, timedOut: false } };
    assert.equal((await upsertReport(f.dir, changed, f.api, 1)).action, 'updated');
    assert.equal(f.writes(), 1);
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'publication-intent.json'), 'utf8')).phase, 'ready');
  } finally { f.cleanup(); }
});

test('legacy intent blocks missing or mismatched remote content even with a receipt', async () => {
  const f = fixture();
  try {
    const body = writeLegacyIntent(f.dir);
    writeFileSync(join(f.dir, 'publication-receipt.json'), JSON.stringify({ id: 7, action: 'created' }));
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /Uncertain publication/);
    f.comments.push({ id: 7, authorId: 1, body: `${body}\nchanged` });
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /Uncertain publication/);
    assert.equal(f.writes(), 0);
    assert.ok(readFileSync(join(f.dir, 'publication-blocker.json'), 'utf8'));
  } finally { f.cleanup(); }
});

test('legacy intent with partial new-format fields fails closed', async () => {
  const f = fixture();
  try {
    const body = writeLegacyIntent(f.dir);
    const path = join(f.dir, 'publication-intent.json');
    const intent = JSON.parse(readFileSync(path, 'utf8'));
    intent.targetId = 7;
    writeFileSync(path, JSON.stringify(intent));
    f.comments.push({ id: 7, authorId: 1, body });
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /Unrecognized publication intent/);
    assert.equal(f.writes(), 0);
  } finally { f.cleanup(); }
});

test('uncertain missing create blocks replay and records blocker', async () => {
  const f = fixture();
  try {
    f.api.create = async () => { throw new Error('network failed'); };
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /network failed/);
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'publication-intent.json'), 'utf8')).phase, 'pending');
    assert.ok(readFileSync(join(f.dir, 'publication-blocker.json'), 'utf8'));
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /Uncertain publication/);
    assert.equal(f.writes(), 0);
  } finally { f.cleanup(); }
});

test('lost update response is reconciled and changed reports can then proceed', async () => {
  const f = fixture();
  try {
    await upsertReport(f.dir, input, f.api, 1);
    const updated = { ...input, suiteBase: { code: 1, timedOut: false } };
    const update = f.api.update;
    f.api.update = async (id, body) => { await update(id, body); throw new Error('lost response'); };
    await assert.rejects(upsertReport(f.dir, updated, f.api, 1), /lost response/);
    f.api.update = update;
    assert.equal((await upsertReport(f.dir, updated, f.api, 1)).action, 'unchanged');
    assert.equal((await upsertReport(f.dir, input, f.api, 1)).action, 'updated');
    assert.equal(f.writes(), 3);
  } finally { f.cleanup(); }
});

test('uncertain update with old remote body is never replayed', async () => {
  const f = fixture();
  try {
    await upsertReport(f.dir, input, f.api, 1);
    let attempts = 0;
    f.api.update = async () => { attempts++; throw new Error('timeout'); };
    const changed = { ...input, suiteBase: { code: 1, timedOut: false } };
    await assert.rejects(upsertReport(f.dir, changed, f.api, 1), /timeout/);
    await assert.rejects(upsertReport(f.dir, changed, f.api, 1), /Uncertain publication/);
    assert.equal(attempts, 1);
  } finally { f.cleanup(); }
});

test('missing previously published comment and malformed remote state block writes', async () => {
  const f = fixture();
  try {
    await upsertReport(f.dir, input, f.api, 1);
    f.comments.length = 0;
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /Remote publication state/);
    f.api.comments = async () => [{ id: 0, authorId: 1, body: '' }];
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /Invalid remote/);
    assert.equal(f.writes(), 1);
  } finally { f.cleanup(); }
});

test('lost lock ownership prevents writes and never unlinks replacement lock', async () => {
  const f = fixture();
  try {
    f.api.comments = async () => {
      unlinkSync(join(f.dir, 'publication.lock'));
      writeFileSync(join(f.dir, 'publication.lock'), 'replacement');
      return [];
    };
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /ownership lost/);
    assert.equal(readFileSync(join(f.dir, 'publication.lock'), 'utf8'), 'replacement');
    assert.equal(f.writes(), 0);
    assert.ok(readFileSync(join(f.dir, 'publication-blocker.json'), 'utf8'));
  } finally { f.cleanup(); }
});

test('killed publisher releases kernel guard and its pending write is reconciled', { timeout: 10000 }, async () => {
  const f = fixture();
  const moduleUrl = new URL('../src/github/report.js', import.meta.url).href;
  const script = `
    import { writeFileSync } from 'node:fs';
    import { upsertReport } from ${JSON.stringify(moduleUrl)};
    const input = ${JSON.stringify(input)};
    const dir = ${JSON.stringify(f.dir)};
    const api = {
      async actor() { return 1; },
      async current() { return { state: 'open', draft: false, baseSha: input.baseSha, headSha: input.headSha }; },
      async comments() { return []; },
      async create(body) {
        writeFileSync(dir + '/remote.json', JSON.stringify({ id: 7, authorId: 1, body }));
        process.stdout.write('ready\\n');
        setInterval(() => {}, 1000);
        return new Promise(() => {});
      },
      async update() { throw new Error('unexpected update'); },
    };
    await upsertReport(dir, input, api, 1);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await once(child.stdout, 'data');
    await assert.rejects(upsertReport(f.dir, input, f.api, 1), /locked/);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    f.comments.push(JSON.parse(readFileSync(join(f.dir, 'remote.json'), 'utf8')));
    assert.equal((await upsertReport(f.dir, input, f.api, 1)).action, 'unchanged');
    assert.equal(f.writes(), 0);
  } finally { child.kill('SIGKILL'); f.cleanup(); }
});

test('concurrent publisher is blocked while owner is active without writing an unowned blocker', async () => {
  const f = fixture();
  try {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.api.comments = async () => { entered(); await gate; return f.comments; };
    const first = upsertReport(f.dir, input, f.api, 1, { attemptId: 'attempt-1', omegaRunId: 'omega-1' });
    await waiting;
    try {
      await assert.rejects(upsertReport(f.dir, input, f.api, 1), /locked/);
      assert.equal(existsSync(join(f.dir, 'publication-blocker.json')), false);
    } finally { release(); }
    assert.equal((await first).action, 'created');
    assert.equal(f.writes(), 1);
    const intent = JSON.parse(readFileSync(join(f.dir, 'publication-intent.json'), 'utf8'));
    const receipt = JSON.parse(readFileSync(join(f.dir, 'publication-receipt.json'), 'utf8'));
    assert.equal(intent.investigationId, input.investigationId);
    assert.equal(intent.attemptId, 'attempt-1');
    assert.equal(intent.omegaRunId, 'omega-1');
    assert.equal(receipt.investigationId, input.investigationId);
    assert.equal(receipt.attemptId, 'attempt-1');
    assert.equal(receipt.omegaRunId, 'omega-1');
  } finally { f.cleanup(); }
});
