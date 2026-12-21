import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareRevisions } from '../src/git/revisions.js';
import { executeCommand } from '../src/runner/maven-runner.js';
import { executeWorker } from '../src/sandbox/tirion-worker.js';

test('host executors ignore an attacker-controlled PATH', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-path-'));
  const bin = join(root, 'bin');
  const marker = join(root, 'executed');
  mkdirSync(bin);
  for (const name of ['git', 'bwrap']) {
    writeFileSync(join(bin, name), `#!/bin/sh\n: > '${marker}'\nexit 0\n`, { mode: 0o755 });
  }
  const repository = join(root, 'repository');
  mkdirSync(repository);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@invalid', ...args], { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const oldPath = process.env.PATH;
  try {
    git('init');
    writeFileSync(join(repository, 'test.txt'), 'test');
    git('add', 'test.txt');
    git('commit', '-m', 'test');
    const sha = git('rev-parse', 'HEAD');
    process.env.PATH = bin;
    const prepared = prepareRevisions({ repository, dataDirectory: root, baseSha: sha, headSha: sha });
    assert.equal(prepared.baseSha, sha);
    const result = await executeCommand('git', ['--version'], 5000);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^git version /);
    await assert.rejects(executeWorker(['--not-a-valid-bwrap-option'], 5000), /Isolated Tirion failed/);
    assert.equal(existsSync(marker), false);
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
});
