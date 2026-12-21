import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { validateTestEdits } from '../src/sandbox/test-edit-policy.js';
import type { WorkspaceChange } from '../src/contracts/index.js';

const added = (path: string): WorkspaceChange => ({ path, kind: 'untracked', fileType: 'regular' });

test('accepts only new Java test files in a stable order', () => {
  assert.deepEqual(validateTestEdits([added('src/test/java/ZTest.java'), added('src/test/java/a/ATest.java')], new Set()),
    ['src/test/java/ZTest.java', 'src/test/java/a/ATest.java']);
});

test('rejects production, existing, modified, duplicate and non-regular entries', () => {
  for (const changes of [
    [added('src/main/java/Production.java')],
    [added('src/test/java/ExistingTest.java')],
    [{ ...added('src/test/java/NewTest.java'), kind: 'modified' as const }],
    [added('src/test/java/NewTest.java'), added('src/test/java/NewTest.java')],
    [{ ...added('src/test/java/NewTest.java'), fileType: 'symlink' as const }],
    [added('src/test/java/not-a-test.txt')],
    []
  ]) assert.throws(() => validateTestEdits(changes, new Set(['src/test/java/ExistingTest.java'])));
});

test('rejects paths that can escape or disguise the test directory', () => {
  for (const path of ['/src/test/java/A.java', 'src/test/java/../main/A.java', 'src/test/java//A.java',
    'src/test/java/./A.java', 'src/test/java\\A.java', 'src/test/java/A\0.java']) {
    assert.throws(() => validateTestEdits([added(path)], new Set()));
  }
});
