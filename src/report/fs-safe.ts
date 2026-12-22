import { closeSync, fstatSync, lstatSync, readdirSync, readSync } from "node:fs";
import { openReadNoFollow } from "../storage/fs.js";

export const MAX_EVENT_LOG_BYTES = 64 * 1024 * 1024;
export const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SAFE_JOB_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type BoundedReadErrorReason = "oversized" | "symlink" | "non_regular" | "io_error";

export type BoundedReadResult =
  | { status: "ok"; text: string }
  | { status: "missing" }
  | { status: "error"; reason: BoundedReadErrorReason };

export interface JsonlScanResult {
  status: BoundedReadResult["status"];
  reason?: BoundedReadErrorReason;
  skippedMalformedLines: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function getErrnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" ? code : undefined;
}

export function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

export function isSafeJobKey(key: string): boolean {
  if (key.length === 0 || key === "." || key === "..") return false;
  if (isForbiddenKey(key)) return false;
  if (key.includes("/") || key.includes("\\") || key.includes("..") || key.includes("\0")) {
    return false;
  }
  return SAFE_JOB_KEY_PATTERN.test(key);
}

export function createNullMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function hasOwnValue<T>(
  record: Record<string, T> | undefined,
  key: string,
): T | undefined {
  if (!record || isForbiddenKey(key) || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asFiniteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function asSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

export function parseIsoUtcMs(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  if (!iso.startsWith(value.slice(0, 19))) return null;
  return ms;
}

export function readBoundedFileText(
  path: string,
  maxBytes: number,
  warnings: string[],
  label: string,
): BoundedReadResult {
  let fd: number;
  try {
    fd = openReadNoFollow(path);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP") {
      warnings.push(`Skipped symlink ${label}`);
      return { status: "error", reason: "symlink" };
    }
    warnings.push(`Failed to open ${label}: ${code ?? "error"}`);
    return { status: "error", reason: "io_error" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      warnings.push(`Skipped non-regular file ${label}`);
      return { status: "error", reason: "non_regular" };
    }
    if (stat.size > maxBytes) {
      warnings.push(`Skipped oversized file ${label} (> ${maxBytes} bytes)`);
      return { status: "error", reason: "oversized" };
    }
    const buffer = Buffer.allocUnsafe(Math.min(stat.size + 1, maxBytes + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const chunk = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (chunk === 0) break;
      offset += chunk;
    }
    if (offset > maxBytes) {
      warnings.push(`Skipped oversized file ${label} (> ${maxBytes} bytes)`);
      return { status: "error", reason: "oversized" };
    }
    return { status: "ok", text: buffer.subarray(0, offset).toString("utf8") };
  } catch (error) {
    warnings.push(`Failed to read ${label}: ${getErrnoCode(error) ?? "error"}`);
    return { status: "error", reason: "io_error" };
  } finally {
    closeSync(fd);
  }
}

export function readJsonRecord(
  path: string,
  warnings: string[],
  label: string,
): Record<string, unknown> | null {
  const result = readBoundedFileText(path, MAX_JSON_FILE_BYTES, warnings, label);
  if (result.status !== "ok") return null;
  try {
    const parsed: unknown = JSON.parse(result.text);
    if (!isRecord(parsed)) {
      warnings.push(`Ignored non-object JSON in ${label}`);
      return null;
    }
    return parsed;
  } catch {
    warnings.push(`Ignored malformed JSON in ${label}`);
    return null;
  }
}

export function readJsonlRecords(
  path: string,
  maxBytes: number,
  warnings: string[],
  label: string,
  onRecord: (record: Record<string, unknown>) => void,
): JsonlScanResult {
  const result = readBoundedFileText(path, maxBytes, warnings, label);
  if (result.status !== "ok") {
    return {
      status: result.status,
      ...(result.status === "error" ? { reason: result.reason } : {}),
      skippedMalformedLines: 0,
    };
  }
  let skippedMalformedLines = 0;
  for (const rawLine of result.text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        skippedMalformedLines++;
        continue;
      }
      onRecord(parsed);
    } catch {
      skippedMalformedLines++;
    }
  }
  if (skippedMalformedLines > 0) {
    warnings.push(`Skipped ${skippedMalformedLines} malformed line(s) in ${label}`);
  }
  return { status: "ok", skippedMalformedLines };
}

export function isRegularFileNoFollow(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function isDirectoryNoFollowSafe(path: string, warnings: string[], label: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      warnings.push(`Skipped symlink directory ${label}`);
      return false;
    }
    if (!stat.isDirectory()) {
      warnings.push(`Skipped non-directory ${label}`);
      return false;
    }
    return true;
  } catch (error) {
    const code = getErrnoCode(error);
    if (code !== "ENOENT") {
      warnings.push(`Failed to inspect directory ${label}: ${code ?? "error"}`);
    }
    return false;
  }
}

export function listDirectoryEntries(path: string, warnings: string[], label: string): string[] {
  if (!isDirectoryNoFollowSafe(path, warnings, label)) return [];
  try {
    return readdirSync(path).sort((a, b) => a.localeCompare(b, "en"));
  } catch (error) {
    warnings.push(`Failed to list directory ${label}: ${getErrnoCode(error) ?? "error"}`);
    return [];
  }
}
