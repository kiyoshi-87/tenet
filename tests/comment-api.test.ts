import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { githubCommentApi } from '../src/github/comment-api.js';

test('reads all pages and uses fixed PR comment endpoints', async () => {
  const requests: string[] = [];
  const api = githubCommentApi('owner/repo', 5, async (method, path) => {
    requests.push(`${method} ${path}`);
    if (path.endsWith('&page=1')) return { status: 200, body: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { id: 2 }, body: 'body' }))) };
    if (path.endsWith('&page=2')) return { status: 200, body: '[]' };
    if (method === 'POST') return { status: 201, body: '{"id":123}' };
    return { status: 200, body: JSON.stringify({ number: 5, state: 'open', draft: false, base: { sha: 'a' }, head: { sha: 'b' } }) };
  });
  assert.equal((await api.comments()).length, 100);
  assert.equal((await api.current()).headSha, 'b');
  assert.equal((await api.create('body')).id, 123);
  assert.ok(requests.some((value) => value === 'POST /repos/owner/repo/issues/5/comments'));
});

test('rejects malformed data and refuses incomplete reconciliation', async () => {
  assert.throws(() => githubCommentApi('../repo', 5, async () => ({ status: 200, body: '{}' })), /Invalid/);
  const malformed = githubCommentApi('owner/repo', 5, async () => ({ status: 200, body: '[{"id":1,"user":null,"body":"x"}]' }));
  await assert.rejects(malformed.comments(), /Invalid/);
  const full = githubCommentApi('owner/repo', 5, async () => ({ status: 200, body: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { id: 1 }, body: '' }))) }));
  await assert.rejects(full.comments(), /exceeds/);
});
