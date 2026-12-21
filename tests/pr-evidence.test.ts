import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { fetchPrEvidence, type GitHubRead } from '../src/github/pr-evidence.js';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
function fixture(overrides: Record<string, unknown> = {}): GitHubRead {
  return async (path, accept) => {
    if (path.includes('/pulls/')) return { status: 200, body: accept.includes('diff') ? 'diff --git a/a b/a' : JSON.stringify({ number: 5, state: 'open', draft: false, title: 'Change', body: 'Closes #4 and fixes #9', base: { sha: base }, head: { sha: head }, ...overrides }) };
    if (path.endsWith('/issues/4')) return { status: 200, body: JSON.stringify({ number: 4, title: 'Requirement', body: 'Intent' }) };
    if (path.endsWith('/issues/9')) return { status: 404, body: '' };
    return { status: 200, body: '{}' };
  };
}

test('collects pinned PR data and records inaccessible intent', async () => {
  const result = await fetchPrEvidence('owner/repo', 5, fixture());
  assert.equal(result.baseSha, base);
  assert.equal(result.headSha, head);
  assert.equal(result.issues[0]?.body, 'Intent');
  assert.deepEqual(result.unavailableIssues, [9]);
  assert.equal(result.issueReferencesTruncated, false);
  assert.match(result.diff, /^diff/);
});

test('rejects draft PRs, invalid repositories and changed revisions', async () => {
  await assert.rejects(fetchPrEvidence('owner/repo', 5, fixture({ draft: true })), /open and not a draft/);
  await assert.rejects(fetchPrEvidence('../repo', 5, fixture()), /Invalid GitHub/);
  let calls = 0;
  const original = fixture();
  await assert.rejects(fetchPrEvidence('owner/repo', 5, async (path, accept) => {
    if (path.includes('/pulls/') && !accept.includes('diff') && ++calls === 2) return fixture({ head: { sha: 'c'.repeat(40) } })(path, accept);
    return original(path, accept);
  }), /changed during/);
});

test('reports when linked issue collection reaches its cap', async () => {
  const links = Array.from({ length: 11 }, (_, index) => `Closes #${index + 1}`).join(' ');
  const original = fixture({ body: links });
  const result = await fetchPrEvidence('owner/repo', 5, async (path, accept) => {
    if (path.includes('/issues/')) return { status: 404, body: '' };
    return original(path, accept);
  });
  assert.equal(result.issueReferencesTruncated, true);
  assert.equal(result.unavailableIssues.length, 10);
});

test('does not silently accept unavailable or truncated checks', async () => {
  const original = fixture();
  await assert.rejects(fetchPrEvidence('owner/repo', 5, async (path, accept) => path.includes('check-runs') ? { status: 200, body: '{}', link: '<next>; rel="next"' } : original(path, accept)), /exceed/);
  await assert.rejects(fetchPrEvidence('owner/repo', 5, async (path, accept) => path.includes('check-runs') ? { status: 500, body: '{}' } : original(path, accept)), /GitHub read failed/);
});
