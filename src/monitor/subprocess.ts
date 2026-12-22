import { spawn } from "node:child_process";
import { UncertainWorkError } from "./monitor.js";

/**
 * Runs one worker in its own process group. A forced stop or unsuccessful exit
 * is uncertain: descendants or daemon-side containers may still exist, so the
 * caller must hold the queue until they have been reconciled.
 */
export async function runInvestigationProcess(program: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{ status: "completed" }> {
  if (signal.aborted) throw new Error("Investigation timeout before start");
  const child = spawn(program, args, { detached: true, stdio: "ignore", env });
  const pid = child.pid;
  if (!pid) { child.once("error", () => {}); throw new Error("Could not start investigation worker"); }
  let terminated = false;
  const abort = () => {
    terminated = true;
    try { process.kill(-pid, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") { /* Uncertain state is reported below. */ }
    }
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", () => reject(new UncertainWorkError("Worker process state uncertain; reconciliation required")));
      child.once("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
    });
    if (terminated) throw new UncertainWorkError("Investigation timeout; process and container reconciliation required");
    if (result.code !== 0 || result.signal) throw new UncertainWorkError("Investigation worker failed; process and container reconciliation required");
    try {
      process.kill(-pid, 0);
      throw new UncertainWorkError("Investigation descendants remain; reconciliation required");
    } catch (error) {
      if (error instanceof UncertainWorkError || (error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    return { status: "completed" };
  } finally { signal.removeEventListener("abort", abort); }
}
