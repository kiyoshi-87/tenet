import type {
  CommandExecutor,
  MavenExecutor,
  MavenOutcome,
  PinnedDifferentialOptions,
  PreparedRevisions,
  ProcessResult,
} from "../contracts/index.js";
import { prepareRevisions } from "../git/revisions.js";
import { runDifferential } from "./differential.js";
import { classifyGeneratedTest } from "./maven-outcome.js";
import { reconcileMavenContainer } from "./maven-runner.js";

export interface InvestigationAdapter {
  prepare(input: PinnedDifferentialOptions): PreparedRevisions;
  compare(
    input: PinnedDifferentialOptions,
    prepared: PreparedRevisions,
    investigationId: string,
    execute?: MavenExecutor,
  ): Promise<{
    base: ProcessResult;
    candidate: ProcessResult;
    generatedOutcomes: Array<{ path: string; base: MavenOutcome; candidate: MavenOutcome }>;
  }>;
  reconcile(investigationId: string, execute?: CommandExecutor): Promise<void>;
}

export const mavenDockerAdapter: InvestigationAdapter = {
  prepare: prepareRevisions,
  async compare(input, prepared, investigationId, execute) {
    const results = await runDifferential({
      base: prepared.base,
      candidate: prepared.candidate,
      image: input.image,
      cache: input.cache,
      cacheType: input.cacheType,
      timeoutMs: input.timeoutMs,
      tests: input.tests,
      investigationId,
    }, execute);
    const generatedOutcomes = input.tests.map((test) => ({
      path: test.path,
      base: classifyGeneratedTest(prepared.base, test.path, results.base),
      candidate: classifyGeneratedTest(prepared.candidate, test.path, results.candidate),
    }));
    return { ...results, generatedOutcomes };
  },
  async reconcile(investigationId, execute) {
    await reconcileMavenContainer({ investigationId, role: "base" }, execute);
    await reconcileMavenContainer({ investigationId, role: "candidate" }, execute);
  },
};
