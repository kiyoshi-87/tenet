import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { selectScenarios, type Scenario } from '../src/scenarios/selection.js';

function scenario(id: string, risk: number, relevance = 0.5): Scenario {
  return { id, risk, relevance, behavior: 'behavior', input: 'input', expected: 'expected', rationale: 'rationale', evidenceRefs: [], confidence: 0.5 };
}

test('ranks scenarios by risk and relevance, retaining missing intent uncertainty', () => {
  const output = selectScenarios([scenario('low', 0.1), scenario('high', 0.9), scenario('middle', 0.5), scenario('higher-relevance', 0.5, 0.9)]);
  assert.deepEqual(output.selected.map(({ scenario }) => scenario.id), ['high', 'higher-relevance', 'middle']);
  assert.match(output.selected[0]!.reason, /intent evidence is missing/);
  assert.equal(output.omitted[0]!.scenario.id, 'low');
  assert.match(output.coverage, /not a measurement/);
  assert.equal(selectScenarios([scenario('a', 1), scenario('b', 0)], 1).selected.length, 1);
});

test('rejects invalid caps, duplicate identifiers and invalid scenario fields', () => {
  for (const cap of [0, 21, 1.5, NaN]) assert.throws(() => selectScenarios([], cap));
  assert.throws(() => selectScenarios([scenario('a', 1), scenario('a', 0)]), /duplicate/);
  assert.throws(() => selectScenarios([scenario('a', NaN)]), /Invalid/);
  assert.throws(() => selectScenarios([scenario('unsafe id', 1)]), /Invalid/);
  assert.throws(() => selectScenarios([{ ...scenario('a', 1), evidenceRefs: [''] }]), /Invalid/);
});
