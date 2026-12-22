import { execFile } from "node:child_process";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { WORKER_LIMITS } from "../config.js";
import { extractSubprocessDetails, SubprocessFailureError } from "../diagnostics/failure.js";
import { openReadNoFollow } from "../storage/fs.js";
import { freezeTest } from "./frozen-test.js";
import type { FrozenTest } from "../contracts/index.js";
import { validateTestEdits } from "./test-edit-policy.js";

export interface TirionWorkerOptions {
  binary: string;
  accountFile: string;
  profile: string;
  model: string;
  evidenceRoot: string;
  prompt: string;
  timeoutMs: number;
}
export type WorkerExecutor = (
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

const schema = JSON.stringify({
  type: "object",
  properties: { path: { type: "string" }, content: { type: "string" } },
  required: ["path", "content"],
  additionalProperties: false,
});

/** The outer namespace, not Tirion's own shell sandbox, is the security boundary. */
export const executeWorker: WorkerExecutor = (args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/bwrap",
      args,
      {
        timeout: timeoutMs,
        maxBuffer: WORKER_LIMITS.outputBufferBytes,
        env: { PATH: "/usr/bin:/bin" },
      },
      (error, stdout, stderr) => {
        if (error) {
          const details = extractSubprocessDetails(error);
          const failure = new SubprocessFailureError(
            `Isolated Tirion failed: ${error.message}`,
            {
              program: "/usr/bin/bwrap",
              exitCode: details.exitCode ?? null,
              signal: details.signal ?? null,
              timedOut: details.timedOut ?? false,
              stderr: stderr || details.stderr || "",
              code: details.code,
              cause: error,
            },
          );
          reject(failure);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });

export interface TirionInvocation {
  args: string[];
  work: string;
  evidenceDirectory: string;
  timeoutMs: number;
}

/**
 * Validate worker configuration, stage an isolated scratch directory, and build
 * hardened bubblewrap + Tirion arguments with no agent tools or GitHub credentials.
 */
export function prepareTirionInvocation(
  input: TirionWorkerOptions,
  outputSchema: string,
): TirionInvocation {
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/.test(input.profile) ||
    !/^[a-zA-Z0-9._-]{1,100}$/.test(input.model)
  )
    throw new Error("Invalid provider or model");
  const binary = realpathSync(input.binary);
  const account = realpathSync(input.accountFile);
  const accountId = basename(account, ".json");
  if (
    !/^TIRION_CREDENTIAL_[A-F0-9]{32}$/.test(accountId) ||
    basename(account) !== `${accountId}.json` ||
    !lstatSync(account).isFile()
  )
    throw new Error("Invalid OAuth account file");
  if (
    !Number.isSafeInteger(input.timeoutMs) ||
    input.timeoutMs < WORKER_LIMITS.minTimeoutMs ||
    input.timeoutMs > WORKER_LIMITS.maxTimeoutMs
  )
    throw new Error("Invalid worker timeout");
  if (Buffer.byteLength(input.prompt) > WORKER_LIMITS.promptBytes || input.prompt.length === 0)
    throw new Error("Invalid prompt size");
  const root = realpathSync(input.evidenceRoot);
  const evidenceDirectory = mkdtempSync(join(root, "tirion-worker-"));
  const work = join(evidenceDirectory, "work");
  mkdirSync(work, { mode: 0o700 });
  const config = join(evidenceDirectory, "user-settings.toml");
  writeFileSync(
    config,
    `[provider_profiles.${input.profile}]\nservice = "openai_codex"\n\n[provider_profiles.${input.profile}.authentication.primary]\nsource = "oauth"\nscope = "user"\nid = "${accountId}"\n\n[hooks]\nenabled = false\nskills_enabled = false\n`,
    { mode: 0o600 },
  );
  writeFileSync(join(work, "prompt.txt"), input.prompt, { mode: 0o600 });
  const args = [
    "--unshare-all",
    "--share-net",
    "--as-pid-1",
    "--die-with-parent",
    "--clearenv",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--symlink",
    "usr/lib",
    "/lib",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/etc",
    "--ro-bind",
    "/etc/ssl",
    "/etc/ssl",
    "--ro-bind",
    "/etc/pki",
    "/etc/pki",
    "--ro-bind",
    "/etc/resolv.conf",
    "/etc/resolv.conf",
    "--ro-bind",
    "/etc/hosts",
    "/etc/hosts",
    "--ro-bind",
    "/etc/nsswitch.conf",
    "/etc/nsswitch.conf",
    "--dir",
    "/app",
    "--ro-bind",
    binary,
    "/app/tirion",
    "--dir",
    "/tirion",
    "--dir",
    "/tirion/config",
    "--ro-bind",
    config,
    "/tirion/config/user-settings.toml",
    "--dir",
    "/tirion/auth",
    "--dir",
    "/tirion/auth/accounts",
    "--dir",
    "/tirion/auth/accounts/openai_codex",
    "--ro-bind",
    account,
    `/tirion/auth/accounts/openai_codex/${accountId}.json`,
    "--dir",
    "/home",
    "--dir",
    "/home/worker",
    "--bind",
    work,
    "/work",
    "--setenv",
    "HOME",
    "/home/worker",
    "--setenv",
    "TIRION_HOME",
    "/tirion",
    "--setenv",
    "PATH",
    "/usr/bin",
    "--setenv",
    "TIRION_DISABLE_TELEMETRY",
    "1",
    "--setenv",
    "TIRION_DISABLE_TRACE_UPLOADS",
    "1",
    "--chdir",
    "/work",
    "--",
    "/app/tirion",
    "--build-provider-profile",
    input.profile,
    "--build-base-model",
    input.model,
    "--mode",
    "build",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--deny-tool",
    "*",
    "--no-subagents",
    "--max-model-requests",
    String(WORKER_LIMITS.maxModelRequests),
    "--timeout",
    String(Math.floor(input.timeoutMs / 1000)),
    "--ephemeral",
    "--output-schema",
    outputSchema,
    "--output-last-message",
    "/work/result.json",
    "--prompt",
    "@/work/prompt.txt",
  ];
  return {
    args,
    work,
    evidenceDirectory,
    timeoutMs: input.timeoutMs + WORKER_LIMITS.timeoutGraceMs,
  };
}

/** Read and parse `/work/result.json` rejecting symlinks, special files, hardlinks, and oversized payloads. */
export function readWorkerOutputFile(work: string): unknown {
  const file = join(work, "result.json");
  const fd = openReadNoFollow(file);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > WORKER_LIMITS.outputFileBytes) {
      throw new Error("Invalid worker output file");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

/** Generate only structured test text; no agent tools, host home, or GitHub credentials are exposed. */
export async function generateWithTirion(
  input: TirionWorkerOptions,
  execute: WorkerExecutor = executeWorker,
): Promise<{ test: FrozenTest; evidenceDirectory: string; stderr: string }> {
  const { args, work, evidenceDirectory, timeoutMs } = prepareTirionInvocation(input, schema);
  const result = await execute(args, timeoutMs);
  const output: unknown = readWorkerOutputFile(work);
  if (
    !output ||
    typeof output !== "object" ||
    Array.isArray(output) ||
    Object.keys(output).length !== 2 ||
    !Object.hasOwn(output, "path") ||
    !Object.hasOwn(output, "content") ||
    !("path" in output) ||
    typeof output.path !== "string" ||
    !("content" in output) ||
    typeof output.content !== "string" ||
    output.content.length === 0 ||
    Buffer.byteLength(output.content) > WORKER_LIMITS.contentBytes
  )
    throw new Error("Invalid generated test output");
  validateTestEdits(
    [{ path: output.path, kind: "added", fileType: "regular" }],
    new Set(),
  );
  return {
    test: freezeTest(output.path, Buffer.from(output.content)),
    evidenceDirectory,
    stderr: result.stderr,
  };
}
