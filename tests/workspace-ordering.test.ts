import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateTestEdits } from '../src/sandbox/test-edit-policy.js';
import { generateWithTirion } from '../src/sandbox/tirion-worker.js';
import { snapshotWorkspace } from '../src/sandbox/workspace-snapshot.js';

test('workspace names retain locale-independent ordering', () => {
  const names = ['é.java', 'a.java', 'Z.java', 'A.java'];
  const expected = ['A.java', 'Z.java', 'a.java', 'é.java'];
  const changes = names.map((name) => ({ path: `src/test/java/${name}`, kind: 'added' as const, fileType: 'regular' as const }));
  assert.deepEqual(validateTestEdits(changes, new Set()), expected.map((name) => `src/test/java/${name}`));
  const root = mkdtempSync(join(tmpdir(), 'tenet-order-'));
  try {
    for (const name of names) writeFileSync(join(root, name), 'test');
    assert.deepEqual([...snapshotWorkspace(root).keys()], ['', ...expected]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('worker output requires exactly the two expected properties', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-worker-keys-'));
  const binary = join(root, 'tirion');
  const accountFile = join(root, 'TIRION_CREDENTIAL_0123456789ABCDEF0123456789ABCDEF.json');
  writeFileSync(binary, 'binary');
  writeFileSync(accountFile, 'not a real credential');
  const options = { binary, accountFile, profile: 'chatgpt', model: 'gpt-6.1-terra', evidenceRoot: root, prompt: 'Generate a test', timeoutMs: 30_000 };
  try {
    for (const output of [
      { path: 'src/test/java/Test.java', content: 'source', extra: true },
      { path: 'src/test/java/Test.java' },
      { content: 'source' },
      { 'content,path': 'source' },
      { path: 'src/test/java/Test.java', content: '' },
      { path: 'src/test/java/Test.java', content: 1 },
    ]) {
      await assert.rejects(generateWithTirion(options, async (args) => {
        const work = args[args.indexOf('/work') - 1]!;
        writeFileSync(join(work, 'result.json'), JSON.stringify(output));
        return { stdout: '', stderr: '' };
      }), /Invalid generated test output/);
    }
    await generateWithTirion(options, async (args) => {
      const work = args[args.indexOf('/work') - 1]!;
      writeFileSync(join(work, 'result.json'), JSON.stringify({ content: 'source', path: 'src/test/java/Test.java' }));
      return { stdout: '', stderr: '' };
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
