import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAnalystProvider, readInvestigationConfig } from '../scripts/investigate-pr.js';
import { analyzeScenarios } from '../src/scenarios/analyst.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';

const config: NodeJS.ProcessEnv = { TENET_REPOSITORY: 'owner/repo', TENET_PR_NUMBER: '5', OMEGA_LIVE_MODEL: 'openrouter:openai/example', OPENROUTER_API_KEY: 'test-only', TENET_LOCAL_REPOSITORY: '.', TENET_DATA_DIRECTORY: '.', TENET_INVESTIGATION_DIRECTORY: './runs/example', TENET_MAVEN_IMAGE: `maven@sha256:${'a'.repeat(64)}`, TENET_MAVEN_SEED: '.', TENET_TIRION_BINARY: '.', TENET_TIRION_ACCOUNT: '.', TENET_TIRION_PROFILE: 'test', TENET_TIRION_MODEL: 'model' };

test('uses the selected Responses provider without transport fallback', () => {
  const provider = createAnalystProvider('openrouter:openai/gpt-6.1-terra', 'test-only');
  assert.equal(provider.apiMode, 'responses');
  assert.equal(provider.activeTransport, 'responses');
  assert.equal(provider.requestModel, 'openai/gpt-6.1-terra');
  assert.equal(provider.didFallbackToChat, false);
  assert.equal(createAnalystProvider('openrouter:nvidia/nemotron-3.5-lightning:free', 'test-only').requestModel, 'nvidia/nemotron-3.5-lightning:free');
  assert.throws(() => createAnalystProvider('unknown:model', 'test-only'), /Invalid/);
  for (const model of ['openrouter:nvidia/nemotron:', 'openrouter:nvidia/nemotron:paid', 'openrouter:nvidia/nemotron:free:free']) {
    assert.throws(() => createAnalystProvider(model, 'test-only'), /Invalid/);
  }
});

test('sends medium reasoning to the Responses API and records reported usage', async () => {
  let endpoint = ''; let requestBody: Record<string, unknown> = {};
  const mockFetch: typeof fetch = async (url, init) => {
    endpoint = String(url);
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ id: 'resp_test', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '[]', annotations: [] }] }], usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = createAnalystProvider('openrouter:openai/gpt-6.1-terra', 'test-only', mockFetch);
  const evidence: PrEvidence = { repository: 'owner/repo', number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: 'title', body: '', diff: '', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '' };
  const entries: Array<{ usage: unknown; estimatedCostUsd: null }> = [];
  await analyzeScenarios(evidence, provider, 3, (entry) => entries.push(entry));
  assert.equal(endpoint, 'https://openrouter.ai/api/v1/responses');
  assert.equal(requestBody.model, 'openai/gpt-6.1-terra');
  assert.equal((requestBody.reasoning as { effort?: string }).effort, 'medium');
  assert.equal(requestBody.max_output_tokens, 8192);
  assert.equal((entries[0]?.usage as { inputTokens?: number }).inputTokens, 7);
  assert.equal(entries[0]?.estimatedCostUsd, null);
});

test('requires explicit model, pinned toolchain, repository and credentials before execution', () => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-config-'));
  const binary = join(root, 'tirion'); const account = join(root, 'TIRION_CREDENTIAL_0123456789ABCDEF0123456789ABCDEF.json');
  writeFileSync(binary, 'test'); writeFileSync(account, 'not a credential');
  const valid = { ...config, TENET_TIRION_BINARY: binary, TENET_TIRION_ACCOUNT: account };
  try {
    const result = readInvestigationConfig(valid, false);
    assert.equal(result.input.repository, 'owner/repo');
    assert.equal(result.input.maxScenarios, 3);
    assert.equal(readInvestigationConfig({ ...valid, TENET_ANALYST_MAX_CALLS: '1' }, false).maxModelCalls, 1);
    assert.throws(() => readInvestigationConfig({ ...valid, TENET_ANALYST_MAX_CALLS: '3' }, false), /analyst call limit/);
    assert.equal(readInvestigationConfig({ ...valid, OMEGA_LIVE_MODEL: undefined }, false).model, 'openrouter:openai/gpt-6.1-terra');
    assert.equal(readInvestigationConfig({ ...valid, OMEGA_LIVE_MODEL: 'openrouter:nvidia/nemotron-3.5-lightning:free' }, false).model, 'openrouter:nvidia/nemotron-3.5-lightning:free');
    for (const model of ['openrouter:nvidia/nemotron:', 'openrouter:nvidia/nemotron:paid', 'openrouter:nvidia/nemotron:free:free']) {
      assert.throws(() => readInvestigationConfig({ ...valid, OMEGA_LIVE_MODEL: model }, false), /Invalid Omega model/);
    }
    assert.notEqual(readInvestigationConfig({ ...valid, OMEGA_LIVE_MODEL: 'openrouter:openai/another' }, false).input.configurationIdentity, result.input.configurationIdentity);
    assert.equal(readInvestigationConfig({ ...valid, TENET_MAX_SCENARIOS: '5' }, false).input.maxScenarios, 5);
    assert.throws(() => readInvestigationConfig({ ...valid, TENET_MAX_SCENARIOS: '0' }, false), /scenario limit/);
    assert.throws(() => readInvestigationConfig({ ...valid, TENET_TIRION_PROFILE: 'bad profile' }, false), /worker configuration/);
    assert.throws(() => readInvestigationConfig({ ...valid, OPENROUTER_API_KEY: '', OPENAI_API_KEY: 'not-a-substitute' }, false), /OPENROUTER_API_KEY/);
    assert.throws(() => readInvestigationConfig({ ...valid, OMEGA_LIVE_MODEL: 'openai:gpt-6.1-terra' }, false), /Invalid Omega model/);
    assert.throws(() => readInvestigationConfig({ ...valid, TENET_MAVEN_IMAGE: 'maven:latest' }, false), /pinned/);
    assert.throws(() => readInvestigationConfig({ ...valid, TENET_REPOSITORY: '../bad' }, false), /Invalid PR/);
    assert.throws(() => readInvestigationConfig(valid, true), /TENET_GITHUB_TOKEN/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
