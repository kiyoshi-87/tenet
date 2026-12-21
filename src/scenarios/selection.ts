export interface Scenario {
  id: string;
  behavior: string;
  input: string;
  expected: string;
  rationale: string;
  evidenceRefs: string[];
  risk: number;
  relevance: number;
  confidence: number;
}

export interface ScenarioSelection {
  selected: Array<{ scenario: Scenario; reason: string }>;
  omitted: Array<{ scenario: Scenario; reason: string }>;
  coverage: string;
}

export function selectScenarios(scenarios: readonly Scenario[], maxScenarios = 3): ScenarioSelection {
  if (!Number.isSafeInteger(maxScenarios) || maxScenarios < 1 || maxScenarios > 20)
    throw new Error("Scenario cap must be an integer between 1 and 20");
  const ids = new Set<string>();
  for (const scenario of scenarios) {
    if (
      !scenario || typeof scenario !== "object" ||
      typeof scenario.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(scenario.id) ||
      [scenario.id, scenario.behavior, scenario.input, scenario.expected, scenario.rationale]
        .some((value) => typeof value !== "string" || value.trim().length === 0) ||
      !Array.isArray(scenario.evidenceRefs) ||
      scenario.evidenceRefs.some((value) => typeof value !== "string" || value.trim().length === 0) ||
      [scenario.risk, scenario.relevance, scenario.confidence]
        .some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) ||
      ids.has(scenario.id)
    ) throw new Error("Invalid or duplicate scenario");
    ids.add(scenario.id);
  }
  const ranked = [...scenarios].sort((a, b) =>
    b.risk - a.risk || b.relevance - a.relevance || a.id.localeCompare(b.id, "en"),
  );
  return {
    selected: ranked.slice(0, maxScenarios).map((scenario) => ({
      scenario,
      reason: `Selected by risk ${scenario.risk} and relevance ${scenario.relevance}; ${scenario.evidenceRefs.length ? "intent evidence needs review" : "intent evidence is missing"}.`,
    })),
    omitted: ranked.slice(maxScenarios).map((scenario) => ({ scenario, reason: "Scenario cap reached." })),
    coverage: `Selected ${Math.min(ranked.length, maxScenarios)} of ${ranked.length} proposed scenarios; this is not a measurement of behavioral coverage.`,
  };
}
