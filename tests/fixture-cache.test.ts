import { strict as assert } from 'node:assert';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { prepareFixtureCache, FIXTURE_IMAGE } from '../src/runner/fixture-cache.js';
import type { CommandExecutor } from '../src/contracts/index.js';

const success = { code: 0, stdout: '', stderr: '', timedOut: false };

test('prepares a vetted fixture in an isolated cache without mounting credentials', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-cache-test-'));
  try {
    const calls: string[][] = [];
    const execute: CommandExecutor = async (_program, args) => {
      calls.push(args);
      return args[0] === 'volume' && args[1] === 'create' ? { ...success, stdout: args[2]! } : success;
    };
    const prepared = await prepareFixtureCache(resolve('tests/fixtures/maven'), root, execute);
    assert.equal(calls.length, 3);
    assert.match(prepared.volume, /^tenet-fixture-/);
    assert.ok(calls[1]?.includes('--network=none'));
    assert.ok(calls[2]?.includes('--cap-drop=ALL'));
    assert.ok(calls[2]?.includes(FIXTURE_IMAGE));
    assert.ok(calls[2]?.includes('/usr/bin/timeout'));
    assert.ok(calls[2]?.includes('590s'));
    assert.ok(calls[2]?.some((arg) => arg.endsWith(',target=/workspace,readonly')));
    assert.ok(calls[2]?.includes('-Dtenet.output.directory=/tmp/tenet-fixture-build'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rejects changed or extra fixture files before creating a volume', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-cache-test-'));
  try {
    const fixture = join(root, 'fixture');
    cpSync(resolve('tests/fixtures/maven'), fixture, { recursive: true });
    writeFileSync(join(fixture, 'pom.xml'), 'modified');
    let calls = 0;
    await assert.rejects(prepareFixtureCache(fixture, root, async () => { calls++; return success; }), /Untrusted fixture/);
    assert.equal(calls, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('removes only the newly created cache if preparation fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-cache-test-'));
  try {
    const calls: string[][] = [];
    await assert.rejects(prepareFixtureCache(resolve('tests/fixtures/maven'), root, async (_program, args) => {
      calls.push(args);
      if (args[0] === 'volume' && args[1] === 'create') return { ...success, stdout: args[2]! };
      if (args[0] === 'run') return { ...success, code: 1 };
      return success;
    }), /Cache initialization failed/);
    assert.deepEqual(calls[2], ['volume', 'rm', calls[0]![2]!]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
