import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareRevisions, RevisionPreparationError } from '../src/git/revisions.js';
import { runPinnedDifferential } from '../src/runner/pinned-differential.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import { reconcileInterruptedInvestigation, runInvestigationWorkflow } from '../src/workflow/investigation-workflow.js';
import type { InvestigationAdapter } from '../src/runner/adapter.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tenet-revisions-test-'));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@invalid', ...args], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  writeFileSync(join(root, 'base.txt'), 'base');
  git('add', '.'); git('commit', '-m', 'base');
  const common = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'candidate');
  writeFileSync(join(root, 'candidate.txt'), 'candidate');
  git('add', '.'); git('commit', '-m', 'candidate');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '--detach', common);
  writeFileSync(join(root, 'base-only.txt'), 'base only');
  git('add', '.'); git('commit', '-m', 'base change');
  const base = git('rev-parse', 'HEAD');
  return { root, git, common, base, head };
}

test('prepares isolated pinned base and integrated candidate without changing the source', () => {
  const { root, git, base, head } = fixture();
  try {
    const prepared = prepareRevisions({ repository: root, dataDirectory: tmpdir(), baseSha: base, headSha: head });
    try {
      assert.equal(readFileSync(join(prepared.base, 'base-only.txt'), 'utf8'), 'base only');
      assert.equal(readFileSync(join(prepared.candidate, 'base-only.txt'), 'utf8'), 'base only');
      assert.equal(readFileSync(join(prepared.candidate, 'candidate.txt'), 'utf8'), 'candidate');
      assert.throws(() => readFileSync(join(prepared.base, 'candidate.txt')));
      assert.equal(git('rev-parse', 'HEAD'), base);
      assert.equal(statSync(prepared.directory).mode & 0o077, 0);
      assert.equal(statSync(prepared.candidate).mode & 0o007, 0o007);
      assert.equal(statSync(join(prepared.candidate, 'candidate.txt')).mode & 0o006, 0o006);
    } finally { rmSync(prepared.directory, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('runs frozen tests on the pinned base and integrated candidate', async () => {
  const { root, base, head } = fixture();
  try {
    const seen: string[] = [];
    const outcome = await runPinnedDifferential({
      repository: root, dataDirectory: tmpdir(), baseSha: base, headSha: head,
      image: 'unused', cache: root, timeoutMs: 1000,
      tests: [freezeTest('src/test/java/Test.java', Buffer.from('frozen test'))]
    }, async ({ workspace }) => {
      seen.push(readFileSync(join(workspace, 'src/test/java/Test.java'), 'utf8'));
      return { code: seen.length === 1 ? 0 : 1, stdout: '', stderr: '', timedOut: false };
    });
    try {
      assert.deepEqual(seen, ['frozen test', 'frozen test']);
      assert.equal(outcome.results.base.code, 0);
      assert.equal(outcome.results.candidate.code, 1);
      assert.equal(readFileSync(join(outcome.revisions.candidate, 'candidate.txt'), 'utf8'), 'candidate');
    } finally { rmSync(outcome.revisions.directory, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Omega resumes a hard-killed pinned revision investigation without repeating preparation', async () => {
  const { root, base, head } = fixture();
  const dir = join(root, 'investigation');
  const cache = join(root, 'cache');
  mkdirSync(cache);
  const input = { repository: root, dataDirectory: root, baseSha: base, headSha: head, image: 'unused', cache, timeoutMs: 1000, tests: [freezeTest('src/test/java/Test.java', Buffer.from('test'))] };
  try {
    const inputFile = join(root, 'input.json');
    writeFileSync(inputFile, JSON.stringify(input));
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/crash-investigation.js', import.meta.url)), dir, inputFile], { timeout: 20_000 });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, 'SIGKILL');
    const checkpoint = JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8')) as { investigationId: string };
    let calls = 0;
    const next = await runInvestigationWorkflow(dir, input, { resume: true, execute: async () => {
      calls++;
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    } });
    assert.equal(next.investigationId, checkpoint.investigationId);
    assert.equal(next.result.status, 'succeeded');
    assert.equal(calls, 2);
    const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line: string) => JSON.parse(line) as { kind: string; nodeId?: string });
    assert.equal(events.filter((event) => event.kind === 'workflow.step.started' && event.nodeId === 'prepare').length, 1);
    await assert.rejects(runInvestigationWorkflow(dir, { ...input, headSha: base }, { resume: true }), /does not match/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Omega does not repeat an interrupted differential stage without reconciliation', async () => {
  const { root, base, head } = fixture();
  const dir = join(root, 'investigation');
  const cache = join(root, 'cache');
  mkdirSync(cache);
  const input = { repository: root, dataDirectory: root, baseSha: base, headSha: head, image: 'unused', cache, timeoutMs: 1000, tests: [freezeTest('src/test/java/Test.java', Buffer.from('test'))] };
  try {
    let calls = 0;
    let actualIdentity: unknown;
    const first = await runInvestigationWorkflow(dir, input, { execute: async ({ identity }) => { calls++; actualIdentity = identity; throw new Error('interrupted'); } });
    assert.equal(first.result.status, 'failed');
    const marker = JSON.parse(readFileSync(join(dir, 'execution-started.json'), 'utf8')) as { investigationId: string };
    assert.deepEqual(actualIdentity, { investigationId: marker.investigationId, role: 'base' });
    const reconciled: string[][] = [];
    await reconcileInterruptedInvestigation(dir, async (_program, args) => {
      reconciled.push(args);
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    });
    assert.equal(reconciled.length, 2);
    assert.ok(reconciled.every((args) => args.includes(`label=io.tenet.investigation=${marker.investigationId}`)));
    const second = await runInvestigationWorkflow(dir, input, { resume: true, execute: async () => { calls++; return { code: 0, stdout: '', stderr: '', timedOut: false }; } });
    assert.equal(second.result.status, 'failed');
    assert.equal(calls, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('investigation uses an injected adapter for preparation, comparison and reconciliation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-adapter-'));
  const dir = join(root, 'investigation');
  const input = { repository: root, dataDirectory: root, baseSha: 'base', headSha: 'head', image: 'unused', cache: root, timeoutMs: 1000, tests: [freezeTest('src/test/java/Test.java', Buffer.from('test'))] };
  const prepared = { directory: root, base: join(root, 'base'), candidate: join(root, 'candidate'), baseSha: input.baseSha, headSha: input.headSha };
  const result = { code: 0, stdout: '', stderr: '', timedOut: false };
  const calls: string[] = [];
  const adapter: InvestigationAdapter = {
    prepare(received) { assert.equal(received, input); calls.push('prepare'); return prepared; },
    async compare(received, revisions, id) {
      assert.equal(received, input);
      assert.deepEqual(revisions, prepared);
      assert.ok(id);
      assert.ok(readFileSync(join(dir, 'execution-started.json'), 'utf8').includes(id));
      calls.push('compare');
      return { base: result, candidate: result, generatedOutcomes: [] };
    },
    async reconcile(id) { assert.ok(id); calls.push('reconcile'); },
  };
  try {
    const run = await runInvestigationWorkflow(dir, input, { adapter });
    assert.equal(run.result.status, 'succeeded');
    await reconcileInterruptedInvestigation(dir, undefined, adapter);
    assert.deepEqual(calls, ['prepare', 'compare', 'reconcile']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'container-reconciliation.json'), 'utf8')).investigationId, run.investigationId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rejects non-pinned IDs and reports merge conflicts as preparation failures', async () => {
  const { root, git, common } = fixture();
  try {
    assert.throws(() => prepareRevisions({ repository: root, dataDirectory: root, baseSha: 'main', headSha: common }), /full lowercase/);
    const tree = git('rev-parse', `${common}^{tree}`);
    assert.throws(() => prepareRevisions({ repository: root, dataDirectory: root, baseSha: common, headSha: tree }), /must identify commit objects/);
    git('checkout', '--detach', common);
    writeFileSync(join(root, 'base.txt'), 'first');
    git('add', '.'); git('commit', '-m', 'first');
    const first = git('rev-parse', 'HEAD');
    git('branch', 'first-pinned', first);
    git('checkout', '--detach', common);
    writeFileSync(join(root, 'base.txt'), 'second');
    git('add', '.'); git('commit', '-m', 'second');
    const second = git('rev-parse', 'HEAD');
    assert.throws(() => prepareRevisions({ repository: root, dataDirectory: root, baseSha: first, headSha: second }), (error: unknown) => error instanceof RevisionPreparationError && error.kind === 'merge_conflict');
    const runDir = join(root, 'conflict-investigation');
    const workflow = await runInvestigationWorkflow(runDir, {
      repository: root, dataDirectory: root, baseSha: first, headSha: second,
      image: 'unused', cache: root, timeoutMs: 1000, tests: [freezeTest('src/test/java/Test.java', Buffer.from('test'))]
    });
    assert.equal(workflow.result.status, 'failed');
    const failure = JSON.parse(readFileSync(join(runDir, 'preparation-failure.json'), 'utf8')) as { kind: string };
    assert.equal(failure.kind, 'merge_conflict');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
