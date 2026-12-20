import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateWithTirion } from '../src/sandbox/tirion-worker.js';
import { restoreFrozenTest } from '../src/sandbox/frozen-test.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tenet-worker-'));
  const binary = join(root, 'tirion');
  const accountFile = join(root, 'TIRION_CREDENTIAL_0123456789ABCDEF0123456789ABCDEF.json');
  writeFileSync(binary, 'test binary'); writeFileSync(accountFile, 'not a real credential');
  return { root, options: { binary, accountFile, profile: 'chatgpt', model: 'gpt-6.1-terra', evidenceRoot: root, prompt: 'Generate a test', timeoutMs: 30_000 } };
}

test('constructs a no-tools namespace and freezes validated test output', async () => {
  const { root, options } = setup();
  try {
    const result = await generateWithTirion(options, async (args) => {
      assert.ok(args.includes('--unshare-all'));
      assert.ok(args.includes('--as-pid-1'));
      assert.ok(args.includes('--clearenv'));
      assert.ok(args.includes('--no-subagents'));
      assert.equal(args[args.indexOf('--deny-tool') + 1], '*');
      assert.equal(args[args.indexOf('--max-model-requests') + 1], '4');
      const config = args[args.indexOf('/tirion/config/user-settings.toml') - 1]!;
      assert.match(readFileSync(config, 'utf8'), /enabled = false/);
      const work = args[args.indexOf('/work') - 1]!;
      writeFileSync(join(work, 'result.json'), JSON.stringify({ path: 'src/test/java/Test.java', content: 'test source' }));
      return { stdout: '', stderr: 'completed' };
    });
    assert.equal(result.test.path, 'src/test/java/Test.java');
    assert.equal(restoreFrozenTest(result.test).toString(), 'test source');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rejects invalid settings and untrusted worker output', async () => {
  const { root, options } = setup();
  try {
    let calls = 0;
    await assert.rejects(generateWithTirion({ ...options, profile: 'x]\n[hooks' }, async () => { calls++; return { stdout: '', stderr: '' }; }), /Invalid provider/);
    assert.equal(calls, 0);
    await assert.rejects(generateWithTirion(options, async (args) => {
      const work = args[args.indexOf('/work') - 1]!;
      writeFileSync(join(work, 'result.json'), JSON.stringify({ path: 'src/main/java/Evil.java', content: 'bad' }));
      return { stdout: '', stderr: '' };
    }), /Disallowed test edit/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
