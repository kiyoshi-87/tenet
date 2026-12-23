import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { durableWrite } from "../storage/fs.js";
import { acquireDirectoryGuard } from "../workflow/directory-guard.js";
import { redactSecrets } from "../diagnostics/failure.js";
import { stablePrKey } from "../workflow/investigation-record.js";
import type { BlockedWorkReason } from "../workflow/publish-pr.js";

export class UncertainWorkError extends Error {
  constructor(message: string, readonly blockedReport?: BlockedWorkReason) { super(message); }
}

export type Revision = { number: number; baseSha: string; headSha: string; draft: boolean };
export type Job = { repository: string; number: number; baseSha: string; headSha: string; key: string; status: "queued" | "running" | "ready_to_publish" | "publishing" | "completed" | "blocked" | "superseded"; reason?: string; publicationReason?: string; publicationOutcome?: "completed" | "blocked"; blockedReport?: BlockedWorkReason; pendingFailure?: { reason: string; blockedReport?: BlockedWorkReason }; publicationReconciliation?: boolean; supersededFrom?: "queued" | "running" | "ready_to_publish" | "publishing" };
type Event = { timestamp: string; type: string; key?: string; reason?: string; outcome?: string; revisions?: Revision[]; counts?: { discovered: number; eligible: number; draft: number }; transitions?: Array<{ key: string; from: string | null; to: string }> };
type State = { version: 1; repository: string; jobs: Job[]; events: Event[]; activeKey?: string; reconciliationError?: string };
export type MonitorOptions = {
  directory: string;
  coordinationDirectory?: string;
  repository: string;
  list(): Promise<Revision[]>;
  timeoutMs?: number;
  investigate(job: Job, resume: boolean, signal: AbortSignal): Promise<{ status: "completed" | "blocked"; reason?: string; publishable?: boolean }>;
  /** Persist a pre-start marker before the monitor records an active worker. */
  prepareInvestigation?(job: Job): void;
  publish?(job: Job): Promise<void>;
  canPublishBlocked?(job: Job): Promise<boolean>;
  reconcilePublication?(job: Job): Promise<void>;
  /** Must establish that all work left by a prior process has stopped. */
  reconcile?(job: Job): Promise<void>;
};

/**
 * Experimental queue seam; not an unattended shift runner. Its caller must
 * enforce real stage limits, reconcile interrupted children and publication,
 * and invoke poll continuously. A process guard alone cannot stop orphaned
 * subprocesses or containers after a crash.
 */
export function createMonitor(options: MonitorOptions) {
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 86_400_000)) throw new Error("Invalid investigation timeout");
  const directory = resolve(options.directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const coordination = options.coordinationDirectory ? acquireDirectoryGuard(join(resolve(options.coordinationDirectory), ".tenet-monitor")) : undefined;
  let guard: ReturnType<typeof acquireDirectoryGuard>;
  try { guard = acquireDirectoryGuard(join(directory, "monitor")); } catch (error) { coordination?.release(); throw error; }
  const path = join(directory, "monitor.json");
  let state: State;
  try {
    state = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as State : { version: 1, repository: options.repository, jobs: [], events: [] };
    if (state.version !== 1 || typeof state.repository !== "string" || state.repository.toLowerCase() !== options.repository.toLowerCase() || !Array.isArray(state.jobs) || !Array.isArray(state.events)) throw new Error("Invalid monitor state");
    const keys = new Set<string>();
    for (const job of state.jobs) {
      try {
        if (!job || job.repository?.toLowerCase() !== state.repository.toLowerCase() || stablePrKey(job) !== job.key || keys.has(job.key) || !["queued", "running", "ready_to_publish", "publishing", "completed", "blocked", "superseded"].includes(job.status) || (job.supersededFrom !== undefined && !["queued", "running", "ready_to_publish", "publishing"].includes(job.supersededFrom)) || (job.publicationOutcome !== undefined && !["completed", "blocked"].includes(job.publicationOutcome)) || (job.blockedReport !== undefined && !["worker_failure", "stage_timeout", "investigation_timeout"].includes(job.blockedReport)) || (job.publicationReason !== undefined && typeof job.publicationReason !== "string") || (job.publicationReconciliation !== undefined && typeof job.publicationReconciliation !== "boolean")) throw new Error();
        if (job.pendingFailure !== undefined && (!job.pendingFailure || typeof job.pendingFailure.reason !== "string" || (job.pendingFailure.blockedReport !== undefined && !["worker_failure", "stage_timeout", "investigation_timeout"].includes(job.pendingFailure.blockedReport)))) throw new Error();
      } catch { throw new Error("Invalid monitor state job"); }
      keys.add(job.key);
    }
    const running = state.jobs.filter(job => job.status === "running");
    if (running.length > 1) throw new Error("Invalid monitor state: multiple active investigations");
    // Older state and a crash immediately after a settled action can both leave
    // a running job without an active marker. Treat either case as uncertain.
    if (!state.activeKey && running.length) state.activeKey = running[0]!.key;
    if ((state.activeKey !== undefined && !keys.has(state.activeKey)) || (state.reconciliationError !== undefined && typeof state.reconciliationError !== "string")) throw new Error("Invalid monitor state recovery");
  } catch (error) { guard.release(); coordination?.release(); throw error; }
  const save = () => { coordination?.assertOwned(); guard.assertOwned(); durableWrite(path, JSON.stringify(state)); };
  const event = (type: string, key?: string, reason?: string, details: Partial<Event> = {}) => {
    const entry: Event = { timestamp: new Date().toISOString(), type, ...(key ? { key } : {}), ...(reason ? { reason: redactSecrets(reason) } : {}), ...details };
    state.events.push(entry);
    if (state.events.length > 100) state.events.splice(0, state.events.length - 100);
    appendFileSync(join(directory, "monitor-events.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
  };
  let working = false, closed = false;
  let recoveryNeeded = !!state.activeKey;
  let recoveryFailed = false;
  const attemptedPublications = new Set<string>();
  const awaitingFreshPoll = new Set<string>();
  let lastEligibleKeys: Set<string> | undefined;
  let polling: Promise<void> | undefined;
  const poll = async () => {
    if (closed) throw new Error("Monitor is closed");
    if (polling) return polling;
    polling = (async () => {
      let revisions: Revision[];
      try { revisions = await options.list(); } catch (error) { event("poll_failed", undefined, redactSecrets(error instanceof Error ? error.message : "Polling failed")); save(); throw error; }
      guard.assertOwned();
      const before = new Map(state.jobs.map(job => [job.key, job.status]));
      const eligible = revisions.filter(r => !r.draft);
      for (const revision of revisions) stablePrKey({ repository: options.repository, ...revision });
      const keys = new Set<string>();
      for (const revision of eligible) {
        const job = { repository: options.repository, ...revision };
        const key = stablePrKey(job);
        keys.add(key);
        const existing = state.jobs.find(j => j.key === key);
        if (!existing) state.jobs.push({ repository: options.repository, number: revision.number, baseSha: revision.baseSha, headSha: revision.headSha, key, status: "queued" });
        else if (existing.status === "superseded" && (existing.supersededFrom === "queued" || existing.supersededFrom === "running" || existing.supersededFrom === "ready_to_publish" || existing.supersededFrom === "publishing")) {
          existing.status = existing.supersededFrom === "ready_to_publish" || existing.supersededFrom === "publishing" ? "ready_to_publish" : state.activeKey === key ? "running" : "queued";
          if (existing.status === "ready_to_publish") existing.reason = existing.publicationReason;
          delete existing.supersededFrom;
        }
      }
      for (const job of state.jobs) if ((job.status === "queued" || job.status === "running" || job.status === "ready_to_publish" || job.status === "publishing") && !keys.has(job.key)) {
        if (job.status === "publishing") { job.status = "blocked"; job.publicationReconciliation = true; attemptedPublications.delete(job.key); job.reason = "Stale publication requires reconciliation"; }
        else { job.supersededFrom = job.status; job.status = "superseded"; }
      }
      lastEligibleKeys = keys;
      awaitingFreshPoll.clear();
      const transitions = state.jobs.filter(job => before.get(job.key) !== job.status).map(job => ({ key: job.key, from: before.get(job.key) ?? null, to: job.status }));
      event("poll", undefined, undefined, { revisions: revisions.map(({ number, baseSha, headSha, draft }) => ({ number, baseSha, headSha, draft })), counts: { discovered: revisions.length, eligible: eligible.length, draft: revisions.length - eligible.length }, transitions }); save();
    })();
    try { await polling; } finally { polling = undefined; }
  };
  const finishFailure = async (job: Job) => {
    const failure = job.pendingFailure;
    if (!failure) return;
    const from = job.status;
    if (job.status !== "superseded") {
      job.status = "blocked"; job.reason = failure.reason;
      if (options.publish && options.canPublishBlocked && failure.blockedReport && await options.canPublishBlocked({ ...job })) {
        guard.assertOwned(); coordination?.assertOwned();
        job.status = "ready_to_publish"; job.publicationOutcome = "blocked"; job.publicationReason = failure.reason; job.blockedReport = failure.blockedReport;
      }
    }
    delete job.pendingFailure;
    event("investigation_finished", job.key, failure.reason, { outcome: job.status, ...(from !== job.status ? { transitions: [{ key: job.key, from, to: job.status }] } : {}) });
  };
  return {
    poll,
    async work() {
      if (closed || working) throw new Error("Monitor is busy or closed");
      working = true;
      try {
        if (recoveryFailed) return;
        if (recoveryNeeded) {
          const interrupted = state.jobs.find(j => j.key === state.activeKey);
          try {
            if (!interrupted || !options.reconcile) throw new Error("Interrupted work requires process and container reconciliation");
            await options.reconcile({ ...interrupted });
            guard.assertOwned();
            const failed = !!interrupted.pendingFailure;
            if (failed) await finishFailure(interrupted);
            delete state.activeKey; delete state.reconciliationError; recoveryNeeded = false; save();
            if (failed) return;
          } catch (error) {
            state.reconciliationError = redactSecrets(error instanceof Error ? error.message : "Reconciliation failed");
            recoveryFailed = true; event("reconciliation_failed", state.activeKey, state.reconciliationError); save(); return;
          }
        }
        const stale = state.jobs.find(j => j.publicationReconciliation && !attemptedPublications.has(j.key));
        if (stale && options.reconcilePublication) {
          attemptedPublications.add(stale.key);
          try {
            await options.reconcilePublication({ ...stale });
            guard.assertOwned(); coordination?.assertOwned();
            const from = stale.status;
            stale.status = lastEligibleKeys?.has(stale.key) ? "ready_to_publish" : "superseded";
            if (stale.status === "superseded") stale.supersededFrom = "publishing";
            else delete stale.supersededFrom;
            delete stale.publicationReconciliation; stale.reason = stale.publicationReason;
            attemptedPublications.delete(stale.key); event("publication_reconciled", stale.key, undefined, { transitions: [{ key: stale.key, from, to: stale.status }] });
          }
          catch (error) { stale.reason = redactSecrets(error instanceof Error ? error.message : "Publication reconciliation failed"); event("reconciliation_failed", stale.key, stale.reason); }
          save(); return;
        }
        const job = state.jobs.find(j => j.status === "running" || (j.status === "ready_to_publish" && !awaitingFreshPoll.has(j.key)) || (j.status === "publishing" && !attemptedPublications.has(j.key) && !awaitingFreshPoll.has(j.key))) ?? state.jobs.find(j => j.status === "queued");
        if (!job) return;
        const resume = job.status === "running";
        const publishing = job.status === "publishing" || job.status === "ready_to_publish";
        if (publishing && !options.publish) { job.status = "blocked"; job.reason = "Publication requires reconciliation"; save(); return; }
        if (!publishing && options.prepareInvestigation) {
          try { coordination?.assertOwned(); guard.assertOwned(); options.prepareInvestigation({ ...job }); }
          catch (error) { job.status = "blocked"; job.reason = redactSecrets(error instanceof Error ? error.message : "Worker preparation failed"); event("investigation_finished", job.key, job.reason, { outcome: job.status }); save(); return; }
        }
        const startStatus = job.status;
        let terminalFrom: Job["status"] | undefined;
        if (!publishing) { job.status = "running"; state.activeKey = job.key; } event("investigation_started", job.key, undefined, { transitions: [{ key: job.key, from: startStatus, to: job.status }] }); save();
        try {
          const controller = new AbortController();
          const timer = !publishing && options.timeoutMs !== undefined ? setTimeout(() => controller.abort(), options.timeoutMs) : undefined;
          let result: { status: "completed" | "blocked"; reason?: string; publishable?: boolean };
          try {
            result = publishing ? { status: job.publicationOutcome ?? "completed", reason: job.reason } : await options.investigate({ ...job }, resume, controller.signal);
          } finally { if (timer) clearTimeout(timer); }
          if (controller.signal.aborted) result = { status: "blocked", reason: "Investigation timeout reached" };
          guard.assertOwned();
          if (!publishing) {
            delete state.activeKey;
            if ((job as Job).status === "running" && !controller.signal.aborted && options.publish && (result.status === "completed" || result.publishable === true)) {
              job.status = "ready_to_publish"; job.publicationOutcome = result.status; job.reason = result.reason && redactSecrets(result.reason); job.publicationReason = job.reason;
              event("publication_ready", job.key, undefined, { transitions: [{ key: job.key, from: "running", to: job.status }] });
            }
            save();
          }
          if ((job as Job).status !== "superseded" && !controller.signal.aborted && options.publish && (publishing || result.status === "completed" || result.publishable === true)) {
            // A fresh complete snapshot is required before every publication attempt.
            try { await poll(); } catch (error) { awaitingFreshPoll.add(job.key); throw error; }
            if ((job as Job).status === "ready_to_publish" || (job as Job).status === "publishing") {
              const from = job.status;
              job.status = "publishing"; job.publicationOutcome = result.status; job.reason = result.reason && redactSecrets(result.reason); attemptedPublications.add(job.key);
              event("publication_started", job.key, undefined, { transitions: [{ key: job.key, from, to: job.status }] }); save();
              await options.publish({ ...job });
            }
          }
          if ((job as Job).status === "running" || (job as Job).status === "publishing") { terminalFrom = job.status; job.status = result.status; job.reason = result.reason && redactSecrets(result.reason); }
        } catch (error) {
          if (error instanceof UncertainWorkError) {
            const reason = redactSecrets(error.message);
            job.pendingFailure = { reason, ...(error.blockedReport ? { blockedReport: error.blockedReport } : {}) }; save();
            try {
              if (!options.reconcile) throw new Error("Process and container reconciliation required");
              await options.reconcile({ ...job });
              guard.assertOwned(); coordination?.assertOwned();
              await finishFailure(job);
              delete state.activeKey; delete state.reconciliationError;
              save(); return;
            } catch (cleanup) {
              state.reconciliationError = `${reason}; ${redactSecrets(cleanup instanceof Error ? cleanup.message : "Reconciliation failed")}`; recoveryNeeded = true; recoveryFailed = true;
              event("reconciliation_failed", job.key, state.reconciliationError); save(); return;
            }
          }
          if ((job as Job).status !== "superseded" && (job as Job).status !== "blocked") { if ((job as Job).status !== "publishing" && (job as Job).status !== "ready_to_publish") { terminalFrom = job.status; job.status = "blocked"; } if (!awaitingFreshPoll.has(job.key)) job.reason = redactSecrets(error instanceof Error ? error.message : "Investigation failed"); }
        }
        delete state.activeKey; event("investigation_finished", job.key, job.reason, { outcome: job.status, ...(terminalFrom ? { transitions: [{ key: job.key, from: terminalFrom, to: job.status }] } : {}) }); save();
      } finally { working = false; }
    },
    hasWork() { return !recoveryFailed && (recoveryNeeded || state.jobs.some(j => j.status === "queued" || j.status === "running" || (j.status === "ready_to_publish" && !awaitingFreshPoll.has(j.key)) || (j.status === "publishing" && !attemptedPublications.has(j.key) && !awaitingFreshPoll.has(j.key)) || (!!options.reconcilePublication && j.publicationReconciliation && !attemptedPublications.has(j.key)))); },
    snapshot() { return structuredClone(state); },
    close() { if (working || polling) throw new Error("Monitor work is still running"); if (!closed) { closed = true; try { guard.release(); } finally { coordination?.release(); } } },
  };
}

/** Poll immediately and periodically while a single worker drains the durable queue. */
export async function runMonitor(monitor: ReturnType<typeof createMonitor>, options: { intervalMs?: number; signal: AbortSignal }): Promise<void> {
  const interval = options.intervalMs ?? 120_000;
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 3_600_000) throw new Error("Invalid polling interval");
  const wait = () => new Promise<void>(resolve => {
    if (options.signal.aborted) return resolve();
    const timer = setTimeout(done, interval);
    function done() { clearTimeout(timer); options.signal.removeEventListener("abort", done); resolve(); }
    options.signal.addEventListener("abort", done, { once: true });
  });
  let active: Promise<void> | undefined;
  const drain = async () => {
    while (!options.signal.aborted && monitor.hasWork()) await monitor.work();
  };
  try {
    while (!options.signal.aborted) {
      let fresh = true;
      try { await monitor.poll(); } catch { fresh = false; /* Retry next interval. */ }
      if (fresh && !active) active = drain().finally(() => { active = undefined; });
      await wait();
    }
    if (active) await active;
  } finally { monitor.close(); }
}
