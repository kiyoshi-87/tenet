import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { restoreFrozenTest } from '../src/sandbox/frozen-test.js';
import { captureGeneratedTests, snapshotWorkspace } from '../src/sandbox/workspace-snapshot.js';

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-snapshot-'));
  mkdirSync(join(dir, 'src/main/java'), { recursive: true });
  writeFileSync(join(dir, 'src/main/java/App.java'), 'original');
  return dir;
}

test('captures new test bytes without accepting later file mutations', () => {
  const dir = fixture();
  try {
    const before = snapshotWorkspace(dir);
    mkdirSync(join(dir, 'src/test/java'), { recursive: true });
    const file = join(dir, 'src/test/java/AppTest.java');
    writeFileSync(file, 'test bytes');
    const tests = captureGeneratedTests(before, snapshotWorkspace(dir));
    writeFileSync(file, 'changed afterwards');
    assert.equal(tests.length, 1);
    assert.equal(restoreFrozenTest(tests[0]!).toString(), 'test bytes');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects edits to existing files, ignored files, and symlink tests', () => {
  for (const scenario of ['modify', 'ignored', 'symlink', 'extra-directory', 'root-mode']) {
    const dir = fixture();
    try {
      const before = snapshotWorkspace(dir);
      mkdirSync(join(dir, 'src/test/java'), { recursive: true });
      const path = join(dir, 'src/test/java/AppTest.java');
      if (scenario === 'symlink') symlinkSync(join(dir, 'src/main/java/App.java'), path);
      else writeFileSync(path, 'test');
      if (scenario === 'modify') writeFileSync(join(dir, 'src/main/java/App.java'), 'changed');
      if (scenario === 'ignored') writeFileSync(join(dir, '.ignored-secret'), 'not allowed');
      if (scenario === 'extra-directory') mkdirSync(join(dir, 'other'));
      if (scenario === 'root-mode') chmodSync(dir, 0o755);
      assert.throws(() => captureGeneratedTests(before, snapshotWorkspace(dir)), scenario);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
