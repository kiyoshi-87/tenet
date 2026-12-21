import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DependencyPreparationError, prepareOfflineDependencyCache } from '../src/runner/dependency-cache.js';
import type { MavenRun } from '../src/contracts/index.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tenet-dependency-'));
  const repo = join(root, 'repo'), seed = join(root, 'seed'), data = join(root, 'data');
  for (const path of [repo, seed, data]) mkdirSync(path);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@invalid', ...args], { cwd: repo, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init'); writeFileSync(join(repo, 'a'), 'base'); git('add', '.'); git('commit', '-m', 'base'); const baseSha = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'b'), 'head'); git('add', '.'); git('commit', '-m', 'head'); const headSha = git('rev-parse', 'HEAD');
  mkdirSync(join(seed, 'org/example'), { recursive: true }); writeFileSync(join(seed, 'org/example/test.jar'), 'artifact'); writeFileSync(join(seed, 'settings.xml.secret'), 'secret');
  return { root, seed, input: { repository: repo, dataDirectory: data, baseSha, headSha, image: `maven@sha256:${'a'.repeat(64)}`, timeoutMs: 1000 } };
}

test('copies only artifacts to a private cache and validates both revisions offline before use', async () => {
  const { root, seed, input } = fixture(); const calls: MavenRun[] = [];
  try {
    const result = await prepareOfflineDependencyCache(input, seed, async (options) => { calls.push(options); return { code: 0, stdout: '', stderr: '', timedOut: false }; });
    assert.deepEqual(calls.map((call) => call.identity?.role), ['base', 'candidate']);
    assert.ok(calls.every((call) => call.purpose === 'dependency-validation' && call.cacheType === 'bind'));
    assert.equal(readFileSync(join(result.cache, 'org/example/test.jar'), 'utf8'), 'artifact');
    assert.equal(existsSync(join(result.cache, 'settings.xml.secret')), false);
    assert.equal(JSON.parse(readFileSync(join(result.directory, 'result.json'), 'utf8')).candidate, 'ready');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('reports missing dependencies separately and rejects symlink seeds', async () => {
  const { root, seed, input } = fixture();
  try {
    await assert.rejects(prepareOfflineDependencyCache(input, seed, async ({ identity }) => ({ code: identity?.role === 'base' ? 1 : 0, stdout: 'artifact has not been downloaded', stderr: '', timedOut: false })), (error: unknown) => error instanceof DependencyPreparationError && error.base === 'missing_dependency' && error.candidate === 'ready');
    symlinkSync('/etc/passwd', join(seed, 'leak.jar'));
    await assert.rejects(prepareOfflineDependencyCache(input, seed, async () => ({ code: 0, stdout: '', stderr: '', timedOut: false })), /symlink/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
