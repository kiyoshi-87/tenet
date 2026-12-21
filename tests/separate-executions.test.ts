import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSeparateExecutions } from '../src/runner/separate-executions.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';

test('runs existing suites without generated tests in workspaces separate from frozen-test runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-separate-'));
  const repo = join(root, 'repo'); const cache = join(root, 'cache');
  mkdirSync(repo); mkdirSync(cache);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@invalid', ...args], { cwd: repo, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init'); writeFileSync(join(repo, 'base.txt'), 'base'); git('add', '.'); git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'head.txt'), 'head'); git('add', '.'); git('commit', '-m', 'head');
    const headSha = git('rev-parse', 'HEAD');
    const calls: string[] = []; const identities: unknown[] = [];
    const output = await runSeparateExecutions({ repository: repo, dataDirectory: root, baseSha, headSha, image: 'unused', cache, timeoutMs: 1000, tests: [freezeTest('src/test/java/Test.java', Buffer.from('frozen'))] }, async ({ workspace, identity }) => {
      calls.push(workspace); identities.push(identity);
      const generated = join(workspace, 'src/test/java/Test.java');
      if (calls.length <= 2) assert.equal(existsSync(generated), false);
      else assert.equal(readFileSync(generated, 'utf8'), 'frozen');
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    });
    assert.equal(new Set(calls).size, 4);
    assert.equal(new Set(identities.map((value) => (value as { investigationId: string }).investigationId)).size, 1);
    assert.equal(output.suites.base.code, 0);
    assert.equal(output.generated.outcomes[0]?.base, 'missing_report');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
