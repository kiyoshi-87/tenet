import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { MAVEN_LIMITS } from "../config.js";
import { redactSecrets, SubprocessFailureError } from "../diagnostics/failure.js";

import type { MavenRun, ContainerIdentity, ProcessResult, CommandExecutor } from "../contracts/index.js";
export type { MavenRun, ContainerIdentity, ProcessResult, CommandExecutor } from "../contracts/index.js";

/** Command execution never invokes a host shell or inherits the host environment. */
export const executeCommand: CommandExecutor = (program, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { PATH: "/usr/bin:/bin" },
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number" && !error.killed) {
          reject(error);
          return;
        }
        resolve({
          code: error
            ? typeof error.code === "number"
              ? error.code
              : null
            : 0,
          stdout,
          stderr,
          timedOut: error?.killed ?? false,
        });
      },
    );
  });

function mountPath(path: string): string {
  if (
    !isAbsolute(path) ||
    path.includes(",") ||
    path.includes("\0") ||
    path.includes("\n")
  ) {
    throw new Error(
      "Mount path must be an absolute path without commas or control characters",
    );
  }
  return path;
}

function containerName(identity: ContainerIdentity): string {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      identity.investigationId,
    ) ||
    !["base", "candidate", "single", "repaired"].includes(identity.role)
  )
    throw new Error("Invalid container identity");
  return `tenet-maven-${identity.investigationId}-${identity.role}`;
}

/** Remove only a container matching both the recorded name and investigation labels. */
export async function reconcileMavenContainer(
  identity: ContainerIdentity,
  execute: CommandExecutor = executeCommand,
): Promise<void> {
  const name = containerName(identity);
  const listed = await execute(
    "docker",
    [
      "container",
      "ls",
      "--all",
      "--filter",
      `label=io.tenet.investigation=${identity.investigationId}`,
      "--filter",
      `label=io.tenet.role=${identity.role}`,
      "--filter",
      `name=^/${name}$`,
      "--format",
      "{{.ID}} {{.Names}}",
    ],
    MAVEN_LIMITS.dockerTimeoutMs,
  );
  if (listed.code !== 0 || listed.timedOut)
    throw new SubprocessFailureError(
      `Cannot establish container state (exitCode=${listed.code}, timedOut=${listed.timedOut})`,
      {
        program: "docker",
        exitCode: listed.code,
        timedOut: listed.timedOut,
        stderr: listed.stderr,
      },
    );
  const lines = listed.stdout.trim() ? listed.stdout.trim().split("\n") : [];
  if (lines.length > 1) throw new Error("Ambiguous container state");
  if (lines.length === 0) return;
  const [id, foundName, extra] = lines[0]!.trim().split(/\s+/);
  if (
    !id ||
    !/^[a-f0-9]{12,64}$/.test(id) ||
    foundName !== name ||
    extra !== undefined
  )
    throw new Error("Unexpected container identity");
  const removed = await execute("docker", ["rm", "--force", id], MAVEN_LIMITS.dockerTimeoutMs);
  if (removed.code !== 0 || removed.timedOut)
    throw new SubprocessFailureError(
      `Container cleanup failed (exitCode=${removed.code}, timedOut=${removed.timedOut}): ${redactSecrets(removed.stderr)}`,
      {
        program: "docker",
        exitCode: removed.code,
        timedOut: removed.timedOut,
        stderr: removed.stderr,
      },
    );
}

/** Run a disposable, offline container. The caller must provide a disposable writable workspace. */
export async function runOfflineMaven(
  options: MavenRun,
  execute: CommandExecutor = executeCommand,
): Promise<ProcessResult> {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*@sha256:[a-f0-9]{64}$/.test(options.image)
  ) {
    throw new Error("Container image must be pinned by SHA-256 digest");
  }
  if (
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > MAVEN_LIMITS.maxTimeoutMs
  ) {
    throw new Error("Invalid execution timeout");
  }
  if (options.purpose !== undefined && options.purpose !== "test" && options.purpose !== "dependency-validation") throw new Error("Invalid Maven purpose");
  const workspace = mountPath(options.workspace);
  const cacheType = options.cacheType ?? "bind";
  if (cacheType !== "bind" && cacheType !== "volume")
    throw new Error("Invalid cache type");
  const cache = cacheType === "bind" ? mountPath(options.cache) : options.cache;
  if (
    cacheType === "volume" &&
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(cache)
  )
    throw new Error("Invalid cache volume name");
  if (cacheType === "bind" && workspace === cache)
    throw new Error("Workspace and cache must be separate");
  if (cacheType === "volume") {
    const inspected = await execute(
      "docker",
      ["volume", "inspect", cache],
      MAVEN_LIMITS.dockerTimeoutMs,
    );
    if (inspected.code !== 0 || inspected.timedOut)
      throw new SubprocessFailureError(
        `Cache volume is unavailable (exitCode=${inspected.code}, timedOut=${inspected.timedOut})`,
        {
          program: "docker",
          exitCode: inspected.code,
          timedOut: inspected.timedOut,
          stderr: inspected.stderr,
        },
      );
  }
  const identity = options.identity ?? {
    investigationId: randomUUID(),
    role: "single",
  };
  const name = containerName(identity);
  const args = [
    "run",
    "--name",
    name,
    "--label",
    `io.tenet.investigation=${identity.investigationId}`,
    "--label",
    `io.tenet.role=${identity.role}`,
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${MAVEN_LIMITS.pids}`,
    `--memory=${MAVEN_LIMITS.runnerMemory}`,
    `--cpus=${MAVEN_LIMITS.cpus}`,
    "--user=65534:65534",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,noexec,size=${MAVEN_LIMITS.runnerTmpfs}`,
    "--mount",
    `type=bind,source=${workspace},target=/workspace`,
    "--mount",
    `type=${cacheType},source=${cache},target=/cache,readonly`,
    "--workdir",
    "/workspace",
    "--entrypoint",
    "mvn",
    options.image,
    "--offline",
    "--batch-mode",
    "-Dmaven.repo.local=/cache",
    ...(options.purpose === "dependency-validation" ? ["-DskipTests"] : []),
    "test",
  ];
  let runError: unknown;
  let result: ProcessResult | undefined;
  try {
    result = await execute("docker", args, options.timeoutMs);
  } catch (error) {
    runError = error;
  }
  // Remove even after timeout or a failed start. A failed cleanup is not a pass:
  // a daemon-side container could otherwise survive the client process.
  try {
    await reconcileMavenContainer(identity, execute);
  } catch (cleanupError) {
    if (runError !== undefined) {
      if (cleanupError instanceof SubprocessFailureError) {
        throw new SubprocessFailureError(cleanupError.message, {
          program: cleanupError.program,
          exitCode: cleanupError.exitCode,
          signal: cleanupError.signal,
          timedOut: cleanupError.timedOut,
          stderr: cleanupError.stderr,
          code: cleanupError.code,
          cause: runError,
        });
      }
      throw new Error(
        cleanupError instanceof Error
          ? `${cleanupError.message} (after container run failure)`
          : "Container cleanup failed after container run failure",
        { cause: runError },
      );
    }
    throw cleanupError;
  }
  if (runError) throw runError;
  if (!result) throw new Error("Container did not return a result");
  return result;
}
