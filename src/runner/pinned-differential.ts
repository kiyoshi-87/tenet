import { runDifferential } from "./differential.js";
import { prepareRevisions } from "../git/revisions.js";
import type { MavenExecutor, PinnedDifferentialOptions, PreparedRevisions, ProcessResult } from "../contracts/index.js";
export type { PinnedDifferentialOptions } from "../contracts/index.js";

/** Workspaces are retained for inspection; raw process results are not regression findings. */
export async function runPinnedDifferential(
  input: PinnedDifferentialOptions,
  execute?: MavenExecutor,
): Promise<{
  revisions: PreparedRevisions;
  results: { base: ProcessResult; candidate: ProcessResult };
}> {
  const revisions = prepareRevisions(input);
  const results = await runDifferential(
    {
      base: revisions.base,
      candidate: revisions.candidate,
      image: input.image,
      cache: input.cache,
      cacheType: input.cacheType,
      timeoutMs: input.timeoutMs,
      tests: input.tests,
    },
    execute,
  );
  return { revisions, results };
}
