import { inspect } from "node:util";

const MAX_TEXT_BYTES = 16 * 1024;
const MAX_CAUSE_DEPTH = 5;
const MAX_METADATA_DEPTH = 4;

const SECRET_ENV_NAMES = new Set([
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "TENET_GITHUB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SONAR_TOKEN",
]);

const SECRET_ENV_PATTERN = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PRIVATE_KEY)$/i;

const REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Authorization headers and schemes
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [REDACTED]"],
  [/(x-access-token:)[^\s@]+/gi, "$1[REDACTED]"],
  // Well-known provider and forge token prefixes
  [/\bsk-(?:or-v1-|proj-|ant-)?[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[REDACTED]"],
  // JSON string secret fields
  [
    /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|password|secret|authorization|cookie|set-cookie)"\s*:\s*")([^"]*)(")/gi,
    "$1[REDACTED]$3",
  ],
  // Query string / header / env-style key=value or key: value assignments
  [
    /((?:^|[\s?&;,])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization|password|secret|openrouter_api_key|openai_api_key|github_token|tenet_github_token|gh_token|sonar_token)\s*[:=]\s*)([^\s&;,"']+)/gi,
    "$1[REDACTED]",
  ],
];

export interface FailureRecord {
  name: string;
  message: string;
  code?: string | number;
  stack?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  stderr?: string;
  details?: Record<string, unknown>;
  cause?: FailureRecord;
}

export interface RedactOptions {
  extraSecrets?: readonly string[];
  maxBytes?: number;
}

export function collectEnvSecrets(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    const trimmed = value.trim();
    if (trimmed.length < 6) continue;
    if (SECRET_ENV_NAMES.has(key) || SECRET_ENV_PATTERN.test(key)) {
      secrets.add(trimmed);
    }
  }
  return [...secrets];
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "…[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  const buffer = Buffer.from(text, "utf8").subarray(0, budget);
  // Drop any trailing incomplete UTF-8 sequence.
  return buffer.toString("utf8").replace(/\uFFFD+$/, "") + suffix;
}

/** Redact explicit secrets and common credential patterns before writing logs or terminal output. */
export function redactSecrets(
  text: string,
  options: RedactOptions = {},
): string {
  let output = text;
  const secrets = options.extraSecrets ?? [];
  // Replace longer secrets first so partial overlaps don't leave fragments.
  const ordered = [...new Set(secrets.filter((s) => s.length >= 4))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of ordered) {
    output = output.split(secret).join("[REDACTED]");
  }
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return truncateUtf8(output, options.maxBytes ?? MAX_TEXT_BYTES);
}

/** Recursively redact strings inside structured metadata while keeping values JSON-safe. */
export function redactValue(
  value: unknown,
  options: RedactOptions = {},
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecrets(value, options);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value)) {
    return redactSecrets(value.toString("utf8"), options);
  }
  if (typeof value !== "object") return redactSecrets(String(value), options);
  if (seen.has(value)) return "[Circular]";
  if (depth >= MAX_METADATA_DEPTH) return "[Truncated]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((item) => redactValue(item, options, depth + 1, seen));
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 50)) {
    if (
      /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|password|secret|authorization|cookie|set-cookie)$/i.test(
        key,
      )
    ) {
      output[key] = "[REDACTED]";
      continue;
    }
    output[key] = redactValue(entry, options, depth + 1, seen);
  }
  return output;
}

export interface SubprocessFailureOptions {
  program: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | string | null;
  timedOut?: boolean;
  stderr?: string | Buffer;
  code?: string | number;
  cause?: unknown;
  extraSecrets?: readonly string[];
}

export class SubprocessFailureError extends Error {
  readonly program: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stderr: string;
  readonly code?: string | number;

  constructor(message: string, options: SubprocessFailureOptions) {
    const secrets = options.extraSecrets ?? collectEnvSecrets();
    const rawStderr =
      typeof options.stderr === "string"
        ? options.stderr
        : Buffer.isBuffer(options.stderr)
          ? options.stderr.toString("utf8")
          : "";
    const redactedStderr = rawStderr
      ? redactSecrets(rawStderr, { extraSecrets: secrets })
      : "";
    super(redactSecrets(message, { extraSecrets: secrets }), {
      ...(options.cause !== undefined ? { cause: options.cause } : {}),
    });
    this.name = "SubprocessFailureError";
    this.program = options.program;
    this.exitCode =
      typeof options.exitCode === "number" ? options.exitCode : null;
    this.signal = typeof options.signal === "string" ? options.signal : null;
    this.timedOut = Boolean(options.timedOut);
    this.stderr = redactedStderr;
    if (options.code !== undefined) this.code = options.code;
  }
}

export function extractSubprocessDetails(error: unknown): {
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  stderr?: string;
  code?: string | number;
} {
  if (!error || typeof error !== "object") return {};
  const record = error as Record<string, unknown>;
  const details: {
    exitCode?: number | null;
    signal?: string | null;
    timedOut?: boolean;
    stderr?: string;
    code?: string | number;
  } = {};
  if (typeof record.code === "string" || typeof record.code === "number") {
    details.code = record.code;
  }
  if (typeof record.exitCode === "number" || record.exitCode === null) {
    details.exitCode = record.exitCode;
  } else if (typeof record.status === "number" || record.status === null) {
    details.exitCode = record.status;
  } else if (typeof record.code === "number") {
    details.exitCode = record.code;
  }
  if (typeof record.signal === "string" || record.signal === null) {
    details.signal = record.signal;
  }
  if (typeof record.timedOut === "boolean") {
    details.timedOut = record.timedOut;
  } else if (typeof record.killed === "boolean") {
    details.timedOut = record.killed;
  }
  if (typeof record.stderr === "string") {
    details.stderr = record.stderr;
  } else if (Buffer.isBuffer(record.stderr)) {
    details.stderr = record.stderr.toString("utf8");
  }
  return details;
}

export function serializeFailure(
  error: unknown,
  options: { extraSecrets?: readonly string[]; maxDepth?: number } = {},
  depth = 0,
  seen = new WeakSet<object>(),
): FailureRecord {
  const extraSecrets = options.extraSecrets ?? collectEnvSecrets();
  const maxDepth = options.maxDepth ?? MAX_CAUSE_DEPTH;
  const redact = (value: string) => redactSecrets(value, { extraSecrets });

  if (!error || typeof error !== "object") {
    return {
      name: "NonError",
      message: redact(String(error)),
    };
  }

  if (seen.has(error)) {
    return { name: "CircularCause", message: "[Circular error cause]" };
  }
  seen.add(error);

  const obj = error as Record<string, unknown>;
  const name =
    error instanceof Error
      ? error.name || "Error"
      : typeof obj.name === "string"
        ? obj.name
        : "UnknownError";
  const message =
    error instanceof Error
      ? redact(error.message)
      : typeof obj.message === "string"
        ? redact(obj.message)
        : redact(inspect(error, { depth: 2, breakLength: 120 }));

  const record: FailureRecord = { name, message };
  const subprocess = extractSubprocessDetails(error);
  if (subprocess.code !== undefined) record.code = subprocess.code;
  if (error instanceof Error && error.stack) {
    record.stack = redact(error.stack);
  }
  if (subprocess.exitCode !== undefined) record.exitCode = subprocess.exitCode;
  if (subprocess.signal !== undefined) record.signal = subprocess.signal;
  if (subprocess.timedOut !== undefined && subprocess.timedOut) {
    record.timedOut = true;
  }
  if (subprocess.stderr && subprocess.stderr.trim().length > 0) {
    record.stderr = redact(subprocess.stderr.trim());
  }
  if (obj.details && typeof obj.details === "object" && !Array.isArray(obj.details)) {
    record.details = redactValue(obj.details, { extraSecrets }) as Record<
      string,
      unknown
    >;
  }
  if (depth < maxDepth && "cause" in obj && obj.cause !== undefined) {
    record.cause = serializeFailure(
      obj.cause,
      { extraSecrets, maxDepth },
      depth + 1,
      seen,
    );
  }
  return record;
}

export function formatFailureSummary(
  record: FailureRecord,
  context: {
    status?: string;
    nodeId?: string;
    statusReason?: string;
    stopReason?: string;
    logPaths?: readonly string[];
  } = {},
): string {
  const lines: string[] = [];
  const heading = context.nodeId
    ? `Investigation failed at node "${context.nodeId}"${context.status ? ` (status: ${context.status})` : ""}`
    : context.status
      ? `Investigation ended with status ${context.status}`
      : "Investigation failed";
  lines.push(heading);
  lines.push(`Reason: ${record.name}: ${record.message}`);
  if (context.statusReason) lines.push(`Status reason: ${context.statusReason}`);
  if (context.stopReason) lines.push(`Stop reason: ${context.stopReason}`);
  if (record.code !== undefined) lines.push(`Error code: ${record.code}`);
  if (record.exitCode !== undefined && record.exitCode !== null) {
    lines.push(`Exit code: ${record.exitCode}`);
  }
  if (record.signal) lines.push(`Signal: ${record.signal}`);
  if (record.timedOut) lines.push(`Timed out: true`);
  if (record.stderr) {
    const trimmed = record.stderr.trim();
    const preview =
      trimmed.length > 1000 ? `${trimmed.slice(0, 1000)}…[truncated]` : trimmed;
    lines.push(`Stderr:\n${preview}`);
  }
  let cause = record.cause;
  let depth = 0;
  while (cause && depth < MAX_CAUSE_DEPTH) {
    const parts = [`${cause.name}: ${cause.message}`];
    if (cause.code !== undefined) parts.push(`code=${cause.code}`);
    if (cause.exitCode !== undefined && cause.exitCode !== null) {
      parts.push(`exitCode=${cause.exitCode}`);
    }
    if (cause.signal) parts.push(`signal=${cause.signal}`);
    lines.push(`Cause: ${parts.join(" ")}`);
    if (cause.stderr) {
      const trimmed = cause.stderr.trim();
      const preview =
        trimmed.length > 500 ? `${trimmed.slice(0, 500)}…[truncated]` : trimmed;
      lines.push(`Cause stderr: ${preview}`);
    }
    cause = cause.cause;
    depth++;
  }
  if (context.logPaths && context.logPaths.length > 0) {
    lines.push(`Logs: ${context.logPaths.join(", ")}`);
  }
  return lines.join("\n");
}
