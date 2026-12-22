import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { reconcileMavenContainer, runOfflineMaven } from '../src/runner/maven-runner.js';
import type { CommandExecutor, ProcessResult } from '../src/contracts/index.js';

const ok: ProcessResult = { code: 0, stdout: '', stderr: '', timedOut: false };
const image = `maven@sha256:${'a'.repeat(64)}`;
const options = { image, workspace: '/tmp/workspace', cache: '/tmp/cache', timeoutMs: 1000 };

test('runs offline with fixed restrictions and removes the container', async () => {
  const calls: string[][] = [];
  const execute: CommandExecutor = async (_program, args) => { calls.push(args); return ok; };
  assert.deepEqual(await runOfflineMaven(options, execute), ok);
  assert.equal(calls.length, 2);
  for (const arg of ['--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534', '--offline']) assert.ok(calls[0]?.includes(arg));
  assert.ok(calls[0]?.includes('type=bind,source=/tmp/cache,target=/cache,readonly'));
  assert.deepEqual(calls[1]?.slice(0, 3), ['container', 'ls', '--all']);
  assert.ok(calls[1]?.some((arg) => arg.includes(calls[0]![2]!)));
});

test('dependency validation remains offline and skips tests', async () => {
  const calls: string[][] = [];
  await runOfflineMaven({ ...options, purpose: 'dependency-validation' }, async (_program, args) => { calls.push(args); return ok; });
  assert.ok(calls[0]?.includes('--network=none'));
  assert.ok(calls[0]?.includes('--offline'));
  assert.ok(calls[0]?.includes('-DskipTests'));
  await assert.rejects(runOfflineMaven({ ...options, purpose: 'bad' as never }, async () => ok), /Invalid Maven purpose/);
});

test('uses only an existing read-only named cache volume', async () => {
  const calls: string[][] = [];
  await runOfflineMaven({ ...options, cache: 'tenet-cache', cacheType: 'volume' }, async (_program, args) => {
    calls.push(args);
    return ok;
  });
  assert.deepEqual(calls[0], ['volume', 'inspect', 'tenet-cache']);
  assert.ok(calls[1]?.includes('type=volume,source=tenet-cache,target=/cache,readonly'));
  await assert.rejects(runOfflineMaven({ ...options, cache: 'missing', cacheType: 'volume' }, async () => ({ ...ok, code: 1 })), /Cache volume is unavailable/);
  await assert.rejects(runOfflineMaven({ ...options, cache: '../unsafe', cacheType: 'volume' }, async () => ok), /Invalid cache volume/);
});

test('fails closed on unsafe configuration and cleanup failure', async () => {
  let calls = 0;
  const execute: CommandExecutor = async () => { calls++; return ok; };
  for (const invalid of [{ ...options, image: 'maven:latest' }, { ...options, workspace: '/tmp/a,target=/escape' }, { ...options, timeoutMs: 0 }, { ...options, cache: options.workspace }]) {
    await assert.rejects(runOfflineMaven(invalid, execute));
  }
  assert.equal(calls, 0);
  let count = 0;
  await assert.rejects(runOfflineMaven(options, async () => ++count === 1 ? ok : { ...ok, code: 1, stderr: 'daemon unavailable' }), /Cannot establish container state/);
});

test('reconciliation removes only a matching labelled container by ID', async () => {
  const identity = { investigationId: 'a1234567-1234-4567-8123-123456789abc', role: 'base' as const };
  const name = `tenet-maven-${identity.investigationId}-base`;
  const calls: string[][] = [];
  await reconcileMavenContainer(identity, async (_program, args) => {
    calls.push(args);
    return calls.length === 1 ? { ...ok, stdout: `abcdef123456 ${name}\n` } : ok;
  });
  assert.deepEqual(calls[1], ['rm', '--force', 'abcdef123456']);
  await assert.rejects(reconcileMavenContainer(identity, async () => ({ ...ok, stdout: 'abcdef123456 unrelated\n' })), /Unexpected container identity/);
  await assert.rejects(reconcileMavenContainer(identity, async () => ({ ...ok, code: 1 })), /Cannot establish container state/);
});

test('removes the container after an execution error or timeout', async () => {
  let calls = 0;
  await assert.rejects(runOfflineMaven(options, async () => { calls++; if (calls === 1) throw new Error('launch failed'); return ok; }), /launch failed/);
  assert.equal(calls, 2);
  calls = 0;
  const timeout: ProcessResult = { ...ok, code: null, timedOut: true };
  assert.equal((await runOfflineMaven(options, async () => ++calls === 1 ? timeout : ok)).timedOut, true);
  assert.equal(calls, 2);
});

test('supports repaired container role identity and reconciliation', async () => {
  const identity = { investigationId: 'b1234567-1234-4567-8123-123456789abc', role: 'repaired' as const };
  const name = `tenet-maven-${identity.investigationId}-repaired`;
  const calls: string[][] = [];
  await runOfflineMaven({ ...options, identity }, async (_program, args) => {
    calls.push(args);
    return calls.length === 2 ? { ...ok, stdout: `abcdef123456 ${name}\n` } : ok;
  });
  assert.ok(calls[0]?.includes(name));
  assert.ok(calls[0]?.includes('io.tenet.role=repaired'));
  assert.ok(calls[1]?.includes('label=io.tenet.role=repaired'));
  assert.deepEqual(calls[2], ['rm', '--force', 'abcdef123456']);
});
