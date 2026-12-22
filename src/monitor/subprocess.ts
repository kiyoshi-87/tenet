import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { durableWrite, UUID_V4_PATTERN } from "../storage/fs.js";
import { reconcileMavenContainer } from "../runner/maven-runner.js";
import type { CommandExecutor } from "../contracts/index.js";
import { stablePrKey } from "../workflow/stable-pr-workflow.js";
import { UncertainWorkError } from "./monitor.js";
import { verifyStageArtifact } from "../workflow/pr-workflow.js";

type Record = { version: 1; key: string; pid: number; start: string; boot: string };
export function prepareInvestigationProcess(recordPath: string, key: string): void {
  durableWrite(recordPath, JSON.stringify({ version: 2, key, phase: "prestart" }));
}
function proc(pid: number): { group: number; start: string; state: string } | undefined {
  let text: string;
  try { text = readFileSync(`/proc/${pid}/stat`, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const end = text.lastIndexOf(")");
  const fields = text.slice(end + 2).split(" ");
  if (end < 0 || fields.length < 20 || !/^\d+$/.test(fields[2]!) || !/^\d+$/.test(fields[19]!)) throw new Error("Invalid process metadata");
  return { state: fields[0]!, group: Number(fields[2]), start: fields[19]! };
}
const bootId = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
function members(group: number): number[] {
  const result: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const info = proc(Number(name));
    if (info?.group === group && info.state !== "Z" && info.state !== "X") result.push(Number(name));
  }
  return result;
}

/** Stop only the recorded process group, then reconcile containers tied to its durable investigation ID. */
export async function reconcileInvestigationProcess(recordPath: string, key: string, jobDirectory: string, execute?: CommandExecutor): Promise<void> {
  let record: Record | { version: 2; key: string; phase: "prestart" };
  try { record = JSON.parse(readFileSync(recordPath, "utf8")) as typeof record; }
  catch { throw new Error("Worker identity missing or invalid; manual reconciliation required"); }
  if (record.version === 2 && record.key === key && record.phase === "prestart") return;
  if (record.version !== 1) throw new Error("Invalid worker identity");
  if (record.version !== 1 || record.key !== key || !Number.isSafeInteger(record.pid) || record.pid < 2 || !/^\d+$/.test(record.start) || !/^[a-f0-9-]{36}$/.test(record.boot)) throw new Error("Invalid worker identity");
  if (record.boot === bootId()) {
    const leader = proc(record.pid);
    const group = members(record.pid);
    if (leader && leader.start === record.start && leader.group === record.pid) {
      if (group.length) { try { process.kill(-record.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } }
      const deadline = Date.now() + 5000;
      while (members(record.pid).length) { if (Date.now() >= deadline) throw new Error("Worker processes did not stop"); await new Promise(resolve => setTimeout(resolve, 25)); }
    } else if (group.length || (leader && leader.start !== record.start)) {
      throw new Error("Worker process identity is ambiguous; manual reconciliation required");
    }
  }
  if (!existsSync(jobDirectory)) return;
  const identityPath = join(jobDirectory, "identity.json");
  if (!existsSync(identityPath)) {
    if (readdirSync(jobDirectory).length) throw new Error("Investigation identity missing; manual reconciliation required");
    return;
  }
  const identity = JSON.parse(readFileSync(identityPath, "utf8")) as { investigationId?: unknown; fingerprint?: unknown };
  if (typeof identity.investigationId !== "string" || !UUID_V4_PATTERN.test(identity.investigationId)) throw new Error("Invalid investigation identity");
  const configPath = join(jobDirectory, "configuration.json");
  if (!existsSync(configPath)) {
    if (readdirSync(jobDirectory).every(name => name === "identity.json")) return;
    throw new Error("Investigation configuration missing; manual reconciliation required");
  }
  const configText = readFileSync(configPath, "utf8");
  const config = JSON.parse(configText) as { repository: string; number: number; expectedRevision?: { baseSha: string; headSha: string } };
  if (createHash("sha256").update(JSON.stringify(config)).digest("hex") !== identity.fingerprint || !config.expectedRevision || stablePrKey({ repository: config.repository, number: config.number, ...config.expectedRevision }) !== key) throw new Error("Investigation configuration mismatch");
  await reconcileMavenContainer({ investigationId: identity.investigationId, role: "base" }, execute);
  await reconcileMavenContainer({ investigationId: identity.investigationId, role: "candidate" }, execute);
}

export async function runInvestigationProcess(program: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal, identity?: { recordPath: string; key: string; stageDirectory?: string; stageTimeoutMs?: number }): Promise<{ status: "completed" | "blocked"; reason?: string; publishable?: boolean }> {
  if (signal.aborted) throw new Error("Investigation timeout before start");
  const bootstrap = fileURLToPath(new URL("./worker-bootstrap.js", import.meta.url));
  const child = identity ? spawn(process.execPath, [bootstrap, program, ...args], { detached: true, stdio: ["pipe", "ignore", "ignore"], env }) : spawn(program, args, { detached: true, stdio: "ignore", env });
  const pid = child.pid;
  if (!pid) { child.once("error", () => {}); throw new Error("Could not start investigation worker"); }
  let terminated = false;
  let limitReason = "Investigation timeout; process and container reconciliation required";
  let limitKind: "investigation_timeout" | "stage_timeout" | undefined = "investigation_timeout";
  const abort = () => { terminated = true; try { process.kill(-pid, "SIGKILL"); } catch { /* Reconciliation verifies the result. */ } };
  signal.addEventListener("abort", abort, { once: true });
  let stageTimer: NodeJS.Timeout | undefined;
  const observations = new Map<string, number>();
  if (identity?.stageDirectory && identity.stageTimeoutMs !== undefined) {
    if (!Number.isSafeInteger(identity.stageTimeoutMs) || identity.stageTimeoutMs < 1 || identity.stageTimeoutMs > 86_400_000) { abort(); throw new UncertainWorkError("Invalid stage timeout"); }
    const dir = identity.stageDirectory, limit = identity.stageTimeoutMs;
    stageTimer = setInterval(() => {
      try {
        for (const stage of ["collect", "prepare", "analyze", "generate", "execute", "investigate"]) {
          const marker = join(dir, `${stage}.started`);
          if (!existsSync(marker) || existsSync(join(dir, `${stage}.receipt.json`))) continue;
          const now = Date.now();
          if (!observations.has(stage)) observations.set(stage, now);
          let started: { startedAt?: unknown };
          try {
            started = JSON.parse(readFileSync(marker, "utf8")) as { startedAt?: unknown };
            if (typeof started.startedAt !== "string" || !Number.isFinite(Date.parse(started.startedAt))) throw new Error("Invalid stage marker");
          } catch (error) {
            // Marker creation is exclusive but its JSON is written immediately
            // afterwards; allow the writer a short grace period to finish.
            if (now - observations.get(stage)! < Math.min(limit, 1000)) continue;
            throw error;
          }
          if (now - observations.get(stage)! >= limit || now - Date.parse(started.startedAt as string) >= limit) {
            limitReason = `${stage} stage timeout; process and container reconciliation required`; limitKind = "stage_timeout"; abort(); break;
          }
        }
      } catch { limitReason = "Stage state uncertain; process and container reconciliation required"; limitKind = undefined; abort(); }
    }, Math.min(250, limit));
  }
  try {
    if (identity) {
      const info = proc(pid);
      if (!info || info.group !== pid) { abort(); throw new UncertainWorkError("Cannot verify worker process identity"); }
      try { durableWrite(identity.recordPath, JSON.stringify({ version: 1, key: identity.key, pid, start: info.start, boot: bootId() } satisfies Record)); }
      catch { abort(); throw new UncertainWorkError("Cannot persist worker identity; reconciliation required"); }
      child.stdin!.on("error", () => {});
      child.stdin!.end("run\n");
    }
    if (signal.aborted) abort();
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", () => reject(new UncertainWorkError("Worker process state uncertain; reconciliation required")));
      child.once("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
    });
    if (terminated) throw new UncertainWorkError(limitReason, limitKind);
    if (members(pid).length) throw new UncertainWorkError("Investigation descendants remain; reconciliation required");
    if (result.code === 2 && !result.signal && identity?.stageDirectory) {
      try {
        const dir = identity.stageDirectory;
        const config = JSON.parse(readFileSync(join(dir, "configuration.json"), "utf8"));
        const record = JSON.parse(readFileSync(join(dir, "identity.json"), "utf8"));
        if (!UUID_V4_PATTERN.test(record.investigationId) || createHash("sha256").update(JSON.stringify(config)).digest("hex") !== record.fingerprint || !config.expectedRevision || stablePrKey({ repository: config.repository, number: config.number, ...config.expectedRevision }) !== identity.key) throw new Error();
        const preparation = JSON.parse(verifyStageArtifact(dir, record.investigationId, "prepare"));
        if (preparation.status !== "blocked" || typeof preparation.reason !== "string") throw new Error();
        return { status: "blocked", reason: preparation.reason, publishable: true };
      } catch { throw new UncertainWorkError("Blocked preparation evidence invalid; reconciliation required"); }
    }
    if (result.code !== 0 || result.signal) throw new UncertainWorkError("Investigation worker failed; process and container reconciliation required", "worker_failure");
    return { status: "completed" };
  } finally { if (stageTimer) clearInterval(stageTimer); signal.removeEventListener("abort", abort); }
}
