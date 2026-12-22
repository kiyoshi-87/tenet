import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { durableWrite } from "../storage/fs.js";
import { acquireDirectoryGuard } from "../workflow/directory-guard.js";
import { redactSecrets } from "../diagnostics/failure.js";
import { stablePrKey } from "../workflow/stable-pr-workflow.js";

export type Revision = { number: number; baseSha: string; headSha: string; draft: boolean };
export type Job = { repository: string; number: number; baseSha: string; headSha: string; key: string; status: "queued" | "running" | "publishing" | "completed" | "blocked" | "superseded"; reason?: string; supersededFrom?: "queued" | "running" | "publishing" };
type Event = { timestamp: string; type: string; key?: string; reason?: string };
type State = { version: 1; repository: string; jobs: Job[]; events: Event[] };
export type MonitorOptions = {
  directory: string;
  repository: string;
  list(): Promise<Revision[]>;
  investigate(job: Job, resume: boolean): Promise<{ status: "completed" | "blocked"; reason?: string }>;
  publish?(job: Job): Promise<void>;
};

/**
 * Experimental queue seam; not an unattended shift runner. Its caller must
 * enforce real stage limits, reconcile interrupted children and publication,
 * and invoke poll continuously. A process guard alone cannot stop orphaned
 * subprocesses or containers after a crash.
 */
export function createMonitor(options: MonitorOptions) {
  const directory = resolve(options.directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const guard = acquireDirectoryGuard(join(directory, "monitor"));
  const path = join(directory, "monitor.json");
  let state: State;
  try {
    state = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as State : { version: 1, repository: options.repository, jobs: [], events: [] };
    if (state.version !== 1 || state.repository.toLowerCase() !== options.repository.toLowerCase() || !Array.isArray(state.jobs) || !Array.isArray(state.events)) throw new Error("Invalid monitor state");
  } catch (error) { guard.release(); throw error; }
  const save = () => { guard.assertOwned(); durableWrite(path, JSON.stringify(state)); };
  const event = (type: string, key?: string, reason?: string) => {
    const entry = { timestamp: new Date().toISOString(), type, ...(key ? { key } : {}), ...(reason ? { reason } : {}) };
    state.events.push(entry);
    appendFileSync(join(directory, "monitor-events.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
  };
  let working = false, closed = false;
  let polling: Promise<void> | undefined;
  const poll = async () => {
    if (closed) throw new Error("Monitor is closed");
    if (polling) return polling;
    polling = (async () => {
      let revisions: Revision[];
      try { revisions = await options.list(); } catch (error) { event("poll_failed", undefined, redactSecrets(error instanceof Error ? error.message : "Polling failed")); save(); throw error; }
      guard.assertOwned();
      const eligible = revisions.filter(r => !r.draft);
      for (const revision of revisions) stablePrKey({ repository: options.repository, ...revision });
      const keys = new Set<string>();
      for (const revision of eligible) {
        const job = { repository: options.repository, ...revision };
        const key = stablePrKey(job);
        keys.add(key);
        const existing = state.jobs.find(j => j.key === key);
        if (!existing) state.jobs.push({ repository: options.repository, number: revision.number, baseSha: revision.baseSha, headSha: revision.headSha, key, status: "queued" });
        else if (existing.status === "superseded" && existing.supersededFrom === "queued") { existing.status = "queued"; delete existing.supersededFrom; }
      }
      for (const job of state.jobs) if ((job.status === "queued" || job.status === "running" || job.status === "publishing") && !keys.has(job.key)) { job.supersededFrom = job.status; job.status = "superseded"; }
      event("poll"); save();
    })();
    try { await polling; } finally { polling = undefined; }
  };
  return {
    poll,
    async work() {
      if (closed || working) throw new Error("Monitor is busy or closed");
      working = true;
      try {
        const job = state.jobs.find(j => j.status === "running" || j.status === "publishing") ?? state.jobs.find(j => j.status === "queued");
        if (!job) return;
        const resume = job.status === "running";
        const publishing = job.status === "publishing";
        if (!publishing) job.status = "running"; event("investigation_started", job.key); save();
        try {
          const result = publishing ? { status: "completed" as const } : await options.investigate({ ...job }, resume);
          guard.assertOwned();
          if ((job as Job).status !== "superseded" && result.status === "completed" && options.publish) {
            // A fresh complete snapshot is required before every publication attempt.
            await poll();
            if ((job as Job).status !== "superseded") {
              job.status = "publishing"; save();
              await options.publish({ ...job });
            }
          }
          if ((job as Job).status !== "superseded") { job.status = result.status; job.reason = result.reason; }
        } catch (error) {
          if ((job as Job).status !== "superseded") { job.status = "blocked"; job.reason = redactSecrets(error instanceof Error ? error.message : "Investigation failed"); }
        }
        event("investigation_finished", job.key, job.reason); save();
      } finally { working = false; }
    },
    snapshot() { return structuredClone(state); },
    close() { if (working || polling) throw new Error("Monitor work is still running"); if (!closed) { closed = true; guard.release(); } },
  };
}
