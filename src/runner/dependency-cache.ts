import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import type { MavenExecutor, PinnedRevisions, ProcessResult } from "../contracts/index.js";
import { prepareRevisions } from "../git/revisions.js";
import { redactSecrets, serializeFailure, type FailureRecord } from "../diagnostics/failure.js";
import { durableWrite } from "../storage/fs.js";
import { runOfflineMaven } from "./maven-runner.js";

export type DependencyCheck = "ready" | "missing_dependency" | "infrastructure_error" | "validation_failed";
export interface DependencyCheckDetail {
  status: DependencyCheck;
  exitCode?: number | null;
  timedOut?: boolean;
  stderr?: string;
  error?: FailureRecord;
}
export class DependencyPreparationError extends Error {
  constructor(readonly directory: string, readonly base: DependencyCheck, readonly candidate: DependencyCheck) {
    super(`Dependency preparation did not validate both revisions; evidence retained at ${directory}`);
    this.name = "DependencyPreparationError";
  }
}
function overlaps(a: string, b: string): boolean {
  const rel = relative(a, b);
  return rel === "" || (!rel.startsWith("../") && rel !== ".." && !isAbsolute(rel));
}
function outcome(result: ProcessResult): DependencyCheck {
  if (result.timedOut || result.code === null || [125, 126, 127, 137].includes(result.code)) return "infrastructure_error";
  if (result.code === 0) return "ready";
  if (/cannot access .+ in offline mode|has not been downloaded|could not resolve (?:dependencies|artifact|plugin)|plugin .+ could not be resolved/i.test(`${result.stdout}\n${result.stderr}`)) return "missing_dependency";
  return "validation_failed";
}

/** Copy only Maven artifact data from an explicitly trusted, credential-free seed. */
function copySeed(seed: string, cache: string): { files: number; bytes: number } {
  let files = 0; let bytes = 0; let entries = 0;
  const visit = (source: string, destination: string): void => {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (++entries > 100_000) throw new Error("Maven seed entry limit exceeded");
      if (entry.name.startsWith(".")) continue;
      if (!/^[A-Za-z0-9_+.-]+$/.test(entry.name)) throw new Error("Unsafe Maven seed path");
      const from = join(source, entry.name); const to = join(destination, entry.name);
      const stat = lstatSync(from);
      if (stat.isSymbolicLink()) throw new Error("Maven seed contains a symlink");
      if (stat.isDirectory()) { visit(from, to); continue; }
      if (!stat.isFile()) throw new Error("Maven seed contains unsupported entries");
      if (!/(?:\.pom|\.jar|\.xml|\.sha1|\.sha256|\.sha512|\.module)$/.test(entry.name) && entry.name !== "_remote.repositories") continue;
      const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const current = fstatSync(fd);
        if (!current.isFile() || current.size > 128 * 1024 * 1024 || (bytes += current.size) > 1024 * 1024 * 1024) throw new Error("Maven seed size limit exceeded");
        mkdirSync(dirname(to), { recursive: true, mode: 0o755 });
        writeFileSync(to, readFileSync(fd), { mode: 0o644, flag: "wx" });
        files++;
      } finally { closeSync(fd); }
    }
  };
  visit(seed, cache);
  if (!files) throw new Error("Maven seed contains no artifacts");
  return { files, bytes };
}

/** Seed a private cache without network access, then validate both revisions offline with tests skipped. */
export async function prepareOfflineDependencyCache(input: PinnedRevisions & { image: string; timeoutMs: number; investigationId?: string }, seedDirectory: string, execute: MavenExecutor = runOfflineMaven) {
  const seed = realpathSync(seedDirectory); const data = realpathSync(input.dataDirectory);
  if (overlaps(seed, data) || overlaps(data, seed)) throw new Error("Maven seed and data directory must be separate");
  const revisions = prepareRevisions(input);
  const directory = mkdtempSync(join(data, "tenet-dependency-cache-"));
  const cache = join(directory, "repository");
  mkdirSync(cache, { mode: 0o755 });
  const seedSummary = copySeed(seed, cache);
  const investigationId = input.investigationId ?? randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(investigationId)) throw new Error("Invalid investigation identity");
  durableWrite(join(directory, "intent.json"), JSON.stringify({ baseSha: input.baseSha, headSha: input.headSha, image: input.image, investigationId, seedSummary }));
  const run = async (workspace: string, role: "base" | "candidate"): Promise<DependencyCheckDetail> => {
    try {
      const result = await execute({ image: input.image, workspace, cache, cacheType: "bind", timeoutMs: input.timeoutMs, purpose: "dependency-validation", identity: { investigationId, role } });
      const status = outcome(result);
      if (status === "ready") return { status };
      return {
        status,
        exitCode: result.code,
        timedOut: result.timedOut,
        ...(result.stderr.trim() ? { stderr: redactSecrets(result.stderr.trim()) } : {}),
      };
    } catch (error) {
      return { status: "infrastructure_error", error: serializeFailure(error) };
    }
  };
  const baseDetail = await run(revisions.base, "base");
  const candidateDetail = await run(revisions.candidate, "candidate");
  const base = baseDetail.status;
  const candidate = candidateDetail.status;
  durableWrite(join(directory, "result.json"), JSON.stringify({ baseSha: input.baseSha, headSha: input.headSha, image: input.image, base, candidate, checks: { base: baseDetail, candidate: candidateDetail }, seedSummary, revisions }));
  if (base !== "ready" || candidate !== "ready") throw new DependencyPreparationError(directory, base, candidate);
  return { directory, cache, baseSha: input.baseSha, headSha: input.headSha, image: input.image, revisions, seedSummary };
}
