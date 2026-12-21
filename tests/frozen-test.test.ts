import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { freezeTest, restoreFrozenTest } from '../src/sandbox/frozen-test.js';

test('frozen test captures independent bytes for repeated execution', () => {
  const original = Buffer.from('class ExampleTest {}\n');
  const frozen = freezeTest('src/test/java/ExampleTest.java', original);
  original.fill(0);
  assert.equal(restoreFrozenTest(frozen).toString(), 'class ExampleTest {}\n');
  const first = restoreFrozenTest(frozen);
  first.fill(1);
  assert.equal(restoreFrozenTest(frozen).toString(), 'class ExampleTest {}\n');
});

test('frozen test rejects changed bytes, digest, and malformed encoding', () => {
  const frozen = freezeTest('src/test/java/ExampleTest.java', Buffer.from('test'));
  for (const changed of [
    { ...frozen, contentBase64: Buffer.from('other').toString('base64') },
    { ...frozen, sha256: '0'.repeat(64) },
    { ...frozen, contentBase64: frozen.contentBase64 + '!' }
  ]) assert.throws(() => restoreFrozenTest(changed), /integrity check failed/);
});
