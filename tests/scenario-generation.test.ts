import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readGenerationContext } from '../src/scenarios/context.js';
import { generateScenarioTests } from '../src/scenarios/generate.js';
import { freezeTest } from '../src/sandbox/frozen-test.js';
import { selectScenarios } from '../src/scenarios/selection.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';

const evidence: PrEvidence = { repository: 'owner/repo', number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: 'Change', body: '', diff: 'diff', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
const scenario = { id: 'one', behavior: 'behavior', input: 'input', expected: 'expected', rationale: 'reason', evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 };
const worker = { binary: 'test', accountFile: 'test', profile: 'test', model: 'test', evidenceRoot: 'test', timeoutMs: 1000 };

test('associates validated frozen output with selected scenarios', async () => {
  const result = await generateScenarioTests(evidence, selectScenarios([scenario]), worker, async ({ prompt }) => {
    assert.match(prompt, /untrusted source material/);
    return { test: freezeTest('src/test/java/GeneratedTest.java', Buffer.from('test')), evidenceDirectory: 'evidence', stderr: '' };
  });
  assert.equal(result[0]?.scenarioId, 'one');
  assert.equal(result[0]?.test.path, 'src/test/java/GeneratedTest.java');
});

test('rejects duplicate generated paths and corrupted frozen tests', async () => {
  const selection = selectScenarios([scenario, { ...scenario, id: 'two' }]);
  const generated = freezeTest('src/test/java/GeneratedTest.java', Buffer.from('test'));
  await assert.rejects(generateScenarioTests(evidence, selection, worker, async () => ({ test: generated, evidenceDirectory: 'evidence', stderr: '' })), /distinct/);
  await assert.rejects(generateScenarioTests(evidence, selection, worker, async () => ({ test: { ...generated, sha256: '0'.repeat(64) }, evidenceDirectory: 'evidence', stderr: '' })));
});

test('rejects collisions against existing test paths and passes context to worker', async () => {
  const existing = 'src/test/java/org/example/FilterTest.java';
  const context = {
    existingTestPaths: [existing],
    sourceFiles: [{ path: 'src/main/java/org/example/Filter.java', revision: 'head' as const, content: 'class Filter {}' }],
  };
  await assert.rejects(
    generateScenarioTests(
      evidence,
      selectScenarios([scenario]),
      worker,
      async ({ prompt }) => {
        assert.match(prompt, /FilterTest\.java/);
        assert.match(prompt, /class Filter \{\}/);
        return { test: freezeTest(existing, Buffer.from('test')), evidenceDirectory: 'evidence', stderr: '' };
      },
      context,
    ),
    /Disallowed test edit/,
  );
});

test('readGenerationContext collects existing test paths, changed file, caller, and imports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-gen-ctx-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    mkdirSync(join(dir, 'src/main/java/org/example'), { recursive: true });
    mkdirSync(join(dir, 'src/test/java/org/example'), { recursive: true });
    writeFileSync(join(dir, 'src/main/java/org/example/Keywords.java'), 'package org.example;\nimport java.util.List;\nclass Keywords { static final List<String> ALL = List.of("a", "b"); }\n');
    writeFileSync(join(dir, 'src/main/java/org/example/Item.java'), 'package org.example;\nrecord Item(String title) {}\n');
    writeFileSync(join(dir, 'src/main/java/org/example/Filter.java'), 'package org.example;\nimport org.example.Item;\nclass Filter { boolean ok(Item i) { return Keywords.ALL.contains(i.title()); } }\n');
    writeFileSync(join(dir, 'src/test/java/org/example/FilterTest.java'), 'class FilterTest {}\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');

    writeFileSync(join(dir, 'src/main/java/org/example/Keywords.java'), 'package org.example;\nimport java.util.List;\nclass Keywords { static final List<String> ALL = List.of("a"); }\n');
    git('add', '.');
    git('commit', '-m', 'head');
    const headSha = git('rev-parse', 'HEAD');
    const diff = git('diff', `${baseSha}..${headSha}`);

    const ctx = readGenerationContext(dir, baseSha, headSha, diff);
    assert.deepEqual(ctx.existingTestPaths, ['src/test/java/org/example/FilterTest.java']);
    const paths = ctx.sourceFiles.map((file) => file.path);
    assert.ok(paths.includes('src/main/java/org/example/Keywords.java'));
    assert.ok(paths.includes('src/main/java/org/example/Filter.java'));
    assert.ok(paths.includes('src/main/java/org/example/Item.java'));
    assert.throws(() => readGenerationContext(dir, 'not-a-sha', headSha, diff), /Invalid commit SHA/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
