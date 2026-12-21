import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createOpenAIAdaptiveProvider } from '@future-agi/omega-core';
import { functionModel } from '@future-agi/omega-core/testing';
import { analyzeScenarios } from '../src/scenarios/analyst.js';
import type { PrEvidence } from '../src/github/pr-evidence.js';

const evidence: PrEvidence = { repository: 'owner/repo', number: 5, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), title: 'Change', body: 'No linked intent', diff: 'diff', issues: [], unavailableIssues: [], issueReferencesTruncated: false, checks: {}, commitStatus: {}, fetchedAt: '2026-01-01T00:00:00Z' };

test('runs an Omega analyst and ranks hypotheses even without intent evidence', async () => {
  const model = functionModel({ id: 'analyst-test', respond: () => JSON.stringify([{ id: 'boundary', behavior: 'boundary', input: 'zero', expected: 'valid', rationale: 'changed branch', evidenceRefs: [], risk: 0.9, relevance: 0.8, confidence: 0.5 }]) });
  const result = await analyzeScenarios(evidence, model);
  assert.equal(result.selected[0]?.scenario.id, 'boundary');
  assert.match(result.selected[0]!.reason, /missing/);
});

test('accepts one fenced JSON array without accepting surrounding text or invalid scenarios', async () => {
  const scenario = { id: 'boundary', behavior: 'boundary', input: 'zero', expected: 'valid', rationale: 'changed branch', evidenceRefs: [], risk: 0.9, relevance: 0.8, confidence: 0.5 };
  const fenced = (content: string) => functionModel({ id: 'fenced', respond: () => content });
  assert.equal((await analyzeScenarios(evidence, fenced(`\`\`\`json\n${JSON.stringify([scenario])}\n\`\`\``))).selected[0]?.scenario.id, 'boundary');
  assert.deepEqual((await analyzeScenarios(evidence, fenced('```\r\n[]\r\n```'))).selected, []);
  await assert.rejects(analyzeScenarios(evidence, fenced('Explanation:\n```json\n[]\n```\nAnother: []')), /invalid JSON/);
  await assert.rejects(analyzeScenarios(evidence, fenced('```json\n[]\n```\n```json\n[]\n```')), /invalid JSON/);
  await assert.rejects(analyzeScenarios(evidence, fenced('```json\n[{"id":"invalid"}]\n```')), /Invalid or duplicate scenario/);
});

test('extracts only one unambiguous embedded JSON array and still validates scenarios', async () => {
  const scenario = { id: 'boundary', behavior: 'string with ] and \\"quotes\\"', input: 'zero', expected: 'valid', rationale: 'reason', evidenceRefs: ['issue:4'], risk: 1, relevance: 1, confidence: 0.5 };
  const model = (text: string) => functionModel({ id: 'embedded', respond: () => text });
  assert.equal((await analyzeScenarios(evidence, model(`Here are the scenarios:\n${JSON.stringify([scenario])}\nEnd.`))).selected[0]?.scenario.id, 'boundary');
  await assert.rejects(analyzeScenarios(evidence, model('Two arrays: [] and []')), /invalid JSON/);
  await assert.rejects(analyzeScenarios(evidence, model('Broken: [{"id":, "evidenceRefs": []}]')), /invalid JSON/);
  await assert.rejects(analyzeScenarios(evidence, model('Answer: [{"id":"incomplete"}]')), /Invalid or duplicate scenario/);
});

test('accepts only a single-key scenarios object without weakening scenario validation', async () => {
  const scenario = { id: 'boundary', behavior: 'boundary', input: 'zero', expected: 'valid', rationale: 'reason', evidenceRefs: [], risk: 1, relevance: 1, confidence: 0.5 };
  const model = (value: unknown) => functionModel({ id: 'wrapped', respond: () => JSON.stringify(value) });
  assert.equal((await analyzeScenarios(evidence, model({ scenarios: [scenario] }))).selected[0]?.scenario.id, 'boundary');
  await assert.rejects(analyzeScenarios(evidence, model({ scenarios: [scenario], other: 'ignored' })), /Invalid analyst scenarios/);
  await assert.rejects(analyzeScenarios(evidence, model({ scenarios: [{ id: 'incomplete' }] })), /Invalid or duplicate scenario/);
});

test('records reported token usage and leaves unknown cost explicitly unknown', async () => {
  const entries: unknown[] = [];
  const model = functionModel({ id: 'usage-test', respond: () => ({ content: '[]', usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 } }) });
  await analyzeScenarios(evidence, model, 3, (entry) => entries.push(entry));
  assert.deepEqual(entries, [{ model: 'usage-test', usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 }, estimatedCostUsd: null, status: 'completed', outputShape: { startsWithFence: false, startsWithArray: true, startsWithObject: false, containsArray: true, hasScenariosKey: false, containsFence: false, containsThinkTag: false } }]);
  await assert.rejects(analyzeScenarios(evidence, model, 3, undefined, 0), /Invalid analyst call limit/);
});

test('distinguishes empty model output after reasoning from invalid JSON', async () => {
  const model = functionModel({ id: 'reasoning-only', respond: () => ({ content: '', usage: { inputTokens: 12, outputTokens: 0, totalTokens: 4108, reasoningTokens: 4096 } }) });
  await assert.rejects(analyzeScenarios(evidence, model), /no scenario text after reasoning/);
  const empty = functionModel({ id: 'empty', respond: () => '' });
  await assert.rejects(analyzeScenarios(evidence, empty), /empty scenario text/);
});

test('rejects invalid analyst output and oversized PR evidence', async () => {
  const model = functionModel({ id: 'analyst-invalid', respond: () => 'not JSON' });
  await assert.rejects(analyzeScenarios(evidence, model), /invalid JSON/);
  await assert.rejects(analyzeScenarios({ ...evidence, diff: 'x'.repeat(120_001) }, model), /input limit/);
});

test('ignores reasoning items when Responses API omits top-level output_text', async () => {
  const scenario = { id: 'boundary', behavior: 'boundary', input: 'zero', expected: 'valid', rationale: 'changed branch', evidenceRefs: [], risk: 0.9, relevance: 0.8, confidence: 0.5 };
  const makeProvider = (body: unknown) =>
    createOpenAIAdaptiveProvider({
      id: 'openrouter:deepseek/deepseek-test',
      model: 'deepseek/deepseek-test',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'test-only',
      apiMode: 'responses',
      fetch: async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
    });

  // Reasoning item contains a draft array; message item contains the real output array.
  const entries: Array<{ outputShape?: { startsWithArray: boolean } }> = [];
  const withReasoning = makeProvider({
    id: 'resp_reasoning',
    object: 'response',
    status: 'completed',
    output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'We need to check draft [{"id":"draft"}] first.' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify([scenario]) }] },
    ],
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 250, output_tokens_details: { reasoning_tokens: 100 } },
  });
  const selection = await analyzeScenarios(evidence, withReasoning, 3, (entry) => entries.push(entry));
  assert.equal(selection.selected[0]?.scenario.id, 'boundary');
  assert.equal(entries[0]?.outputShape?.startsWithArray, true);

  // Reasoning-only payload (no message item) reports missing text after reasoning instead of invalid JSON.
  const reasoningOnly = makeProvider({
    id: 'resp_reasoning_only',
    object: 'response',
    status: 'completed',
    output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'We need to think [{"id":"draft"}]' }] },
    ],
    usage: { input_tokens: 100, output_tokens: 0, total_tokens: 200, output_tokens_details: { reasoning_tokens: 100 } },
  });
  await assert.rejects(analyzeScenarios(evidence, reasoningOnly), /no scenario text after reasoning/);

  // Multiple arrays inside the actual message item are still rejected strictly.
  const multiInMessage = makeProvider({
    id: 'resp_multi',
    object: 'response',
    status: 'completed',
    output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Thinking...' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'First [] and second []' }] },
    ],
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 150, output_tokens_details: { reasoning_tokens: 30 } },
  });
  await assert.rejects(analyzeScenarios(evidence, multiInMessage), /multiple_arrays_found/);
});
