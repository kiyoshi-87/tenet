import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { functionModel } from '@future-agi/omega-core/testing';
import {
  formatFailureSummary,
  redactSecrets,
  redactValue,
  serializeFailure,
  SubprocessFailureError,
} from '../src/diagnostics/failure.js';
import { analyzeScenarios } from '../src/scenarios/analyst.js';
import { runPrWorkflow, type PrWorkflowActions, type PrWorkflowInput } from '../src/workflow/pr-workflow.js';
import { createPrWorkflowActions } from '../src/workflow/pr-actions.js';
import { DependencyPreparationError, prepareOfflineDependencyCache } from '../src/runner/dependency-cache.js';
import { reconcileMavenContainer, runOfflineMaven } from '../src/runner/maven-runner.js';
import { buildInvestigationFailureSummary } from '../scripts/investigate-pr.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';
import type { ProcessResult } from '../src/contracts/index.js';

const baseEvidence: PrEvidence = {
  repository: 'owner/repo',
  number: 5,
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  title: 'Change',
  body: '',
  diff: 'diff',
  issues: [],
  unavailableIssues: [],
  issueReferencesTruncated: false,
  checks: {},
  commitStatus: {},
  fetchedAt: '2026-01-01T00:00:00Z',
};

const workflowInput: PrWorkflowInput = {
  repository: 'owner/repo',
  number: 5,
  localRepository: '/repo',
  dataDirectory: '/data',
  image: `maven@sha256:${'c'.repeat(64)}`,
  cache: 'cache',
  timeoutMs: 1000,
  maxScenarios: 3,
};

test('redacts credentials across strings, structured metadata, and nested causes', () => {
  const customSecret = 'super-secret-value-12345';
  const raw = [
    `Authorization: Bearer my-bearer-token-xyz`,
    `openrouter=sk-or-v1-abcdefghijklmnop1234`,
    `github=ghp_1234567890abcdefghijklmn`,
    `{"api_key":"top-secret-key","note":"ok"}`,
    `custom=${customSecret}`,
  ].join(' ');
  const redacted = redactSecrets(raw, { extraSecrets: [customSecret] });
  assert.doesNotMatch(redacted, /my-bearer-token-xyz|sk-or-v1-abcdef|ghp_1234567890|top-secret-key|super-secret-value-12345/);
  assert.match(redacted, /\[REDACTED\]/);

  const meta = redactValue(
    { authorization: 'Bearer hidden', nested: { api_key: 'also-hidden', safe: 'visible' } },
    { extraSecrets: [customSecret] },
  ) as { authorization: string; nested: { api_key: string; safe: string } };
  assert.equal(meta.authorization, '[REDACTED]');
  assert.equal(meta.nested.api_key, '[REDACTED]');
  assert.equal(meta.nested.safe, 'visible');

  const root = new SubprocessFailureError('bwrap failed with token ghp_1234567890abcdef', {
    program: '/usr/bin/bwrap',
    exitCode: 127,
    signal: null,
    timedOut: false,
    stderr: `execvp /app/tirion: No such file or directory (${customSecret})`,
    code: 'ENOENT',
  });
  const outer = new Error('stage failed', { cause: root });
  // Ensure circular causes terminate cleanly.
  (root as { cause?: unknown }).cause = outer;

  const serialized = serializeFailure(outer, { extraSecrets: [customSecret] });
  assert.equal(serialized.name, 'Error');
  assert.ok(serialized.stack);
  assert.equal(serialized.cause?.exitCode, 127);
  assert.equal(serialized.cause?.code, 'ENOENT');
  assert.doesNotMatch(serialized.cause?.message ?? '', /ghp_1234567890abcdef/);
  assert.doesNotMatch(serialized.cause?.stderr ?? '', /super-secret-value-12345/);
  assert.equal(serialized.cause?.cause?.name, 'CircularCause');

  const summary = formatFailureSummary(serialized, { nodeId: 'analyze', status: 'failed', logPaths: ['/tmp/errors.jsonl'] });
  assert.match(summary, /node "analyze"/);
  assert.match(summary, /exitCode=127/);
  assert.match(summary, /execvp \/app\/tirion: No such file or directory/);
  assert.match(summary, /Logs: \/tmp\/errors\.jsonl/);
});

test('analyst preserves invalid JSON parse cause, output diagnostics, and provider failure details', async () => {
  const badJson = functionModel({ id: 'bad-json', respond: () => 'Here is text with [not json]' });
  await assert.rejects(
    analyzeScenarios(baseEvidence, badJson),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /invalid JSON/);
      assert.match(error.message, /no_valid_array_found/);
      assert.ok(error.cause instanceof SyntaxError);
      const serialized = serializeFailure(error);
      assert.equal(serialized.cause?.name, 'SyntaxError');
      assert.equal(serialized.details?.fenced, false);
      assert.equal(serialized.details?.embeddedFailureReason, 'no_valid_array_found');
      return true;
    },
  );

  const entries: Array<{ status: string; error?: { name: string; message: string; code?: string | number } }> = [];
  const failingProvider = functionModel({
    id: 'failing-provider',
    respond: () => {
      const err = Object.assign(new Error('Request failed with Bearer secret-token-9999'), { code: 'ECONNRESET' });
      throw err;
    },
  });
  await assert.rejects(
    analyzeScenarios(baseEvidence, failingProvider, 3, (entry) => entries.push(entry)),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /did not return bounded output/);
      assert.match(error.message, /stepError=/);
      assert.ok(error.cause instanceof Error);
      const causeSerialized = serializeFailure(error.cause);
      assert.equal(causeSerialized.code, 'ECONNRESET');
      assert.doesNotMatch(causeSerialized.message, /secret-token-9999/);
      return true;
    },
  );
  assert.ok(entries.length >= 1);
  assert.equal(entries[0]?.status, 'failed');
  assert.equal(entries[0]?.error?.code, 'ECONNRESET');
  assert.doesNotMatch(entries[0]?.error?.message ?? '', /secret-token-9999/);
});

test('workflow records redacted failure details in events.jsonl and errors.jsonl and prints a summary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-pr-errors-'));
  const secret = 'openrouter-live-secret-abcdef';
  const actions: PrWorkflowActions = {
    async collect() { return baseEvidence; },
    async prepare() {
      return { status: 'ready', cache: '/cache', baseSha: baseEvidence.baseSha, headSha: baseEvidence.headSha, image: workflowInput.image };
    },
    async analyze() {
      const cause = new SubprocessFailureError(`subprocess failed with ${secret}`, {
        program: 'helper',
        exitCode: 42,
        stderr: `boom ${secret}`,
        code: 'EIO',
        extraSecrets: [secret],
      });
      throw new Error(`analyze crashed (${secret})`, { cause });
    },
    async generate() { return []; },
    async execute() { return {}; },
  };
  try {
    const prevKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = secret;
    try {
      const run = await runPrWorkflow(root, workflowInput, actions);
      assert.equal(run.result.status, 'failed');

      const events = readFileSync(join(root, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { kind: string; nodeId?: string; error?: string });
      const failedEvent = events.find((event) => event.kind === 'workflow.step.failed');
      assert.equal(failedEvent?.nodeId, 'analyze');
      assert.ok(failedEvent?.error);
      assert.doesNotMatch(failedEvent.error, new RegExp(secret));

      const errors = readFileSync(join(root, 'errors.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { stage: string; error: ReturnType<typeof serializeFailure> });
      assert.equal(errors.length, 1);
      assert.equal(errors[0]?.stage, 'analyze');
      assert.ok(errors[0]?.error.stack);
      assert.equal(errors[0]?.error.cause?.exitCode, 42);
      assert.equal(errors[0]?.error.cause?.code, 'EIO');
      assert.doesNotMatch(JSON.stringify(errors[0]), new RegExp(secret));

      const summary = buildInvestigationFailureSummary(run.result, root, process.env);
      assert.match(summary, /node "analyze"/);
      assert.match(summary, /exitCode=42/);
      assert.match(summary, /errors\.jsonl/);
      assert.doesNotMatch(summary, new RegExp(secret));
    } finally {
      if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevKey;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prepare action preserves unexpected exception details instead of discarding them', async () => {
  const actions = createPrWorkflowActions(
    { ...workflowInput, dependencySeed: '/seed' },
    async () => ({ status: 200, body: '{}' }),
    functionModel({ id: 'unused', respond: () => '[]' }),
    { binary: '/bin/false', accountFile: '/none', profile: 'p', model: 'm', evidenceRoot: '/tmp', timeoutMs: 1000 },
  );
  const blocked = await actions.prepare({ ...workflowInput, dependencySeed: '/definitely-missing-seed-path' }, baseEvidence);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /ENOENT|no such file/i);
  if (blocked.status === 'blocked') {
    assert.equal(blocked.error?.code, 'ENOENT');
    assert.ok(blocked.error?.stack);
  }
});

test('dependency cache records failed exit codes, stderr, and thrown errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-dep-diag-'));
  const repo = join(root, 'repo');
  const seed = join(root, 'seed');
  const data = join(root, 'data');
  for (const path of [repo, seed, data]) mkdirSync(path);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@invalid', ...args], {
      cwd: repo,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  writeFileSync(join(repo, 'a'), 'base');
  git('add', '.');
  git('commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'b'), 'head');
  git('add', '.');
  git('commit', '-m', 'head');
  const headSha = git('rev-parse', 'HEAD');
  mkdirSync(join(seed, 'org/example'), { recursive: true });
  writeFileSync(join(seed, 'org/example/test.jar'), 'artifact');
  try {
    let caught: DependencyPreparationError | undefined;
    try {
      await prepareOfflineDependencyCache(
        { repository: repo, dataDirectory: data, baseSha, headSha, image: workflowInput.image, timeoutMs: 1000 },
        seed,
        async ({ identity }) => {
          if (identity?.role === 'base') {
            return { code: 1, stdout: '', stderr: 'maven failed with Bearer hidden-token-123', timedOut: false };
          }
          throw Object.assign(new Error('docker spawn failed'), { code: 'ENOENT' });
        },
      );
    } catch (error) {
      if (error instanceof DependencyPreparationError) caught = error;
      else throw error;
    }
    assert.ok(caught);
    const saved = JSON.parse(readFileSync(join(caught.directory, 'result.json'), 'utf8')) as {
      checks: {
        base: { status: string; exitCode: number; stderr: string };
        candidate: { status: string; error: { code: string; message: string } };
      };
    };
    assert.equal(saved.checks.base.exitCode, 1);
    assert.match(saved.checks.base.stderr, /maven failed/);
    assert.doesNotMatch(saved.checks.base.stderr, /hidden-token-123/);
    assert.equal(saved.checks.candidate.error.code, 'ENOENT');
    assert.match(saved.checks.candidate.error.message, /docker spawn failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('maven runner preserves subprocess exit code, stderr, and original runError when cleanup fails', async () => {
  const identity = { investigationId: 'a1234567-1234-4567-8123-123456789abc', role: 'base' as const };
  const fail: ProcessResult = { code: 125, stdout: '', stderr: 'Cannot connect to Docker daemon', timedOut: false };
  await assert.rejects(
    reconcileMavenContainer(identity, async () => fail),
    (error: unknown) => {
      assert.ok(error instanceof SubprocessFailureError);
      assert.match(error.message, /Cannot establish container state/);
      assert.equal(error.exitCode, 125);
      assert.match(error.stderr, /Cannot connect to Docker daemon/);
      return true;
    },
  );

  let calls = 0;
  await assert.rejects(
    runOfflineMaven(
      { image: workflowInput.image, workspace: '/tmp/ws', cache: '/tmp/cache', timeoutMs: 1000, identity },
      async () => {
        calls++;
        if (calls === 1) throw new Error('original container launch error');
        return fail;
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof SubprocessFailureError);
      assert.equal(error.exitCode, 125);
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /original container launch error/);
      return true;
    },
  );
});
