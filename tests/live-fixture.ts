import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, cpSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureGeneratedTests, snapshotWorkspace } from '../src/sandbox/workspace-snapshot.js';
import { runInvestigationWorkflow } from '../src/workflow/investigation-workflow.js';
import type { PreparedRevisions } from '../src/contracts/index.js';
import { generateWithTirion } from '../src/sandbox/tirion-worker.js';
import { FIXTURE_IMAGE } from '../src/config.js';

// Real Docker/Git/Omega demonstration; the optional input is a Tirion JSON result.
const startedAt = new Date().toISOString();
const cache = process.env.TENET_MAVEN_CACHE;
if (!cache) throw new Error('TENET_MAVEN_CACHE must name a prepared fixture volume');
const runs = resolve('runs');
mkdirSync(runs, { recursive: true });
const root = mkdtempSync(join(runs, 'live-fixture-'));
const repo = join(root, 'source');
const runDir = join(root, 'investigation');
cpSync(resolve('tests/fixtures/maven'), repo, { recursive: true });
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Tenet fixture', '-c', 'user.email=tenet@invalid', ...args], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git('init'); git('add', '.'); git('commit', '-m', 'fixture base');
const baseSha = git('rev-parse', 'HEAD');
const source = join(repo, 'src/main/java/example/Shipping.java');
const original = readFileSync(source, 'utf8');
if (!original.includes('amount >= 500')) throw new Error('Fixture does not contain the expected boundary');
writeFileSync(source, original.replace('amount >= 500', 'amount > 500'));
git('add', '.'); git('commit', '-m', 'fixture regression');
const headSha = git('rev-parse', 'HEAD');
const resultArg = process.argv.find((arg) => arg.startsWith('--tirion-result='));
let resultPath = resultArg ? resolve(resultArg.slice('--tirion-result='.length)) : undefined;
if (process.argv.includes('--generate-tirion')) {
  const binary = process.env.TENET_TIRION_BINARY;
  const accountFile = process.env.TENET_TIRION_ACCOUNT;
  if (!binary || !accountFile) throw new Error('TENET_TIRION_BINARY and TENET_TIRION_ACCOUNT are required');
  const worker = await generateWithTirion({
    binary, accountFile, profile: 'chatgpt', model: 'gpt-6.1-terra', evidenceRoot: root,
    prompt: readFileSync(resolve('tests/fixtures/tirion-prompt.txt'), 'utf8'), timeoutMs: 120_000
  });
  resultPath = join(worker.evidenceDirectory, 'work/result.json');
  writeFileSync(join(worker.evidenceDirectory, 'worker.log'), worker.stderr, { mode: 0o600 });
}
const generatedResult: unknown = resultPath ? JSON.parse(readFileSync(resultPath, 'utf8')) : {
  path: 'src/test/java/example/GeneratedBoundaryTest.java',
  content: ['package example;', 'import org.junit.jupiter.api.Test;', 'import static org.junit.jupiter.api.Assertions.assertTrue;', 'class GeneratedBoundaryTest {', '  @Test void thresholdIsFree() { assertTrue(Shipping.isFree(500)); }', '}', ''].join('\n')
};
if (!generatedResult || typeof generatedResult !== 'object' || Array.isArray(generatedResult) ||
    Object.keys(generatedResult).sort().join(',') !== 'content,path' || !('path' in generatedResult) ||
    generatedResult.path !== 'src/test/java/example/GeneratedBoundaryTest.java' || !('content' in generatedResult) ||
    typeof generatedResult.content !== 'string' || Buffer.byteLength(generatedResult.content) > 65_536) {
  throw new Error('Invalid generated test result');
}
const worker = join(root, 'worker-scratch');
cpSync(resolve('tests/fixtures/maven'), worker, { recursive: true });
const before = snapshotWorkspace(worker);
for (const part of ['src', 'src/test', 'src/test/java', 'src/test/java/example']) {
  if (!lstatSync(join(worker, part)).isDirectory()) throw new Error(`Unsafe generated-test directory: ${part}`);
}
const generatedFile = join(worker, generatedResult.path);
const fd = openSync(generatedFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
try { writeFileSync(fd, generatedResult.content); } finally { closeSync(fd); }
const generatedTests = captureGeneratedTests(before, snapshotWorkspace(worker));
if (generatedTests.length !== 1) throw new Error('Expected one frozen generated test');
const generated = generatedTests[0]!;
const input = {
  repository: repo, dataDirectory: root, baseSha, headSha,
  image: FIXTURE_IMAGE,
  cache, cacheType: 'volume' as const, timeoutMs: 120_000,
  tests: [generated]
};
const inputFile = join(root, 'input.json');
writeFileSync(inputFile, JSON.stringify(input, null, 2));
const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/crash-investigation.js', import.meta.url)), runDir, inputFile], { timeout: 30_000 });
if (child.error || child.signal !== 'SIGKILL') throw new Error(`Expected hard kill after preparation: ${child.error?.message ?? child.stderr.toString()}`);
const checkpoint = JSON.parse(readFileSync(join(runDir, 'checkpoint.json'), 'utf8')) as { investigationId: string; omegaRunId: string };
const resumed = await runInvestigationWorkflow(runDir, input, { resume: true });
if (resumed.result.status !== 'succeeded') throw new Error(`Resumed workflow failed: ${resumed.result.status}`);
const results = JSON.parse(readFileSync(join(runDir, 'results.json'), 'utf8')) as { base: { code: number | null }; candidate: { code: number | null }; generatedOutcomes: Array<{ base: string; candidate: string }> };
if (results.base.code !== 0 || results.candidate.code !== 1 || results.generatedOutcomes[0]?.base !== 'passed' || results.generatedOutcomes[0]?.candidate !== 'test_failure') throw new Error(`Unexpected Maven outcomes: ${JSON.stringify(results)}`);
const prepared = JSON.parse(readFileSync(join(runDir, 'prepared.json'), 'utf8')) as PreparedRevisions;
const baseReport = join(prepared.base, 'target/surefire-reports/TEST-example.GeneratedBoundaryTest.xml');
const candidateReport = join(prepared.candidate, 'target/surefire-reports/TEST-example.GeneratedBoundaryTest.xml');
const baseXml = readFileSync(baseReport, 'utf8');
const candidateXml = readFileSync(candidateReport, 'utf8');
if (!baseXml.includes('failures="0"') || !candidateXml.includes('<failure')) throw new Error('Expected test reports were not found');
const events = readFileSync(join(runDir, 'events.jsonl'), 'utf8').trim().split('\n').map((line: string) => JSON.parse(line) as { kind: string; nodeId?: string });
if (events.filter((event) => event.kind === 'workflow.step.started' && event.nodeId === 'prepare').length !== 1) throw new Error('Preparation unexpectedly repeated');
const summary = { startedAt, endedAt: new Date().toISOString(), investigationId: resumed.investigationId, initialOmegaRunId: checkpoint.omegaRunId, resumedOmegaRunId: resumed.result.id, baseSha, headSha, testSha256: generated.sha256, baseCode: results.base.code, candidateCode: results.candidate.code, baseReport, candidateReport, testOrigin: resultPath ? 'Tirion structured output; agent tools disabled' : 'hand-authored fixture, not Tirion', generationEvidence: resultPath ?? null };
writeFileSync(join(root, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify({ evidenceDirectory: root, ...summary }, null, 2));
