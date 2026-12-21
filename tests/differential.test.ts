import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runDifferential } from '../src/runner/differential.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import type { ProcessResult } from '../src/contracts/index.js';

const result: ProcessResult = { code: 0, stdout: '', stderr: '', timedOut: false };
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tenet-diff-'));
  for (const name of ['base', 'candidate', 'cache']) mkdirSync(join(root, name));
  return { root, options: { base: join(root, 'base'), candidate: join(root, 'candidate'), cache: join(root, 'cache'), image: 'unused', timeoutMs: 1000, tests: [freezeTest('src/test/java/ExampleTest.java', Buffer.from('same test'))] } };
}

test('runs the same frozen bytes on two workspaces and preserves raw outcomes', async () => {
  const { root, options } = setup();
  try {
    const seen: string[] = [];
    const output = await runDifferential(options, async ({ workspace }) => {
      seen.push(readFileSync(join(workspace, 'src/test/java/ExampleTest.java'), 'utf8'));
      return seen.length === 1 ? result : { ...result, code: 1 };
    });
    assert.deepEqual(seen, ['same test', 'same test']);
    assert.equal(output.base.code, 0);
    assert.equal(output.candidate.code, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('still rejects an empty generated-test list', async () => {
  const { root, options } = setup();
  try {
    await assert.rejects(runDifferential({ ...options, tests: [] }, async () => result), /No generated test files/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rejects overlap, existing test files, and symlink test directories', async () => {
  for (const scenario of ['overlap', 'existing', 'symlink']) {
    const { root, options } = setup();
    try {
      if (scenario === 'overlap') options.candidate = options.base;
      if (scenario === 'existing') {
        mkdirSync(join(options.base, 'src/test/java'), { recursive: true });
        writeFileSync(join(options.base, 'src/test/java/ExampleTest.java'), 'existing');
      }
      if (scenario === 'symlink') symlinkSync(options.cache, join(options.base, 'src'));
      await assert.rejects(runDifferential(options, async () => result));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('rejects a stale generated-test report before executing either revision', async () => {
  const { root, options } = setup();
  try {
    const reports = join(options.base, 'target/surefire-reports');
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, 'TEST-ExampleTest.xml'), 'stale');
    let calls = 0;
    await assert.rejects(runDifferential(options, async () => { calls++; return result; }), /report already exists/);
    assert.equal(calls, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rejects modified test bytes before running the second revision', async () => {
  const { root, options } = setup();
  try {
    let calls = 0;
    await assert.rejects(runDifferential(options, async ({ workspace }) => {
      calls++;
      writeFileSync(join(workspace, 'src/test/java/ExampleTest.java'), 'modified');
      return result;
    }), /Frozen test changed/);
    assert.equal(calls, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
