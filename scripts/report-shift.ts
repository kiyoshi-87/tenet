import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectEnvSecrets, formatFailureSummary, serializeFailure } from "../src/diagnostics/failure.js";
import { createNullMap, isRecord, isSafeJobKey } from "../src/report/fs-safe.js";
import { validateTimeZone } from "../src/report/format.js";
import { writeShiftReport, type ShiftReportOptions } from "../src/report/shift-report.js";

function parseDirectoryMap(raw: string | undefined, envName: string): Record<string, string> | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid ${envName}: must be a JSON object mapping job keys to directory paths`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid ${envName}: must be a JSON object mapping job keys to directory paths`);
  }
  const map = createNullMap<string>();
  for (const [key, value] of Object.entries(parsed)) {
    if (!isSafeJobKey(key)) {
      throw new Error(`Invalid ${envName}: unsafe or forbidden job key "${key.slice(0, 80)}"`);
    }
    if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
      throw new Error(`Invalid ${envName}: value for "${key}" must be a non-empty directory path`);
    }
    map[key] = resolve(value);
  }
  return map;
}

export function readShiftReportConfig(env: NodeJS.ProcessEnv = process.env): ShiftReportOptions {
  const dataDir = env.TENET_DATA_DIRECTORY?.trim();
  if (!dataDir) {
    throw new Error("TENET_DATA_DIRECTORY is required");
  }
  const reportDir = env.TENET_REPORT_DIRECTORY?.trim();
  const timeZone = validateTimeZone(env.TENET_REPORT_TIMEZONE);
  const requiredChecks = env.TENET_REQUIRED_CHECKS
    ?.split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const requiredQualityGate = env.TENET_REQUIRED_QUALITY_GATE?.trim() || undefined;
  const repairDirectories = parseDirectoryMap(env.TENET_REPAIR_DIRECTORIES, "TENET_REPAIR_DIRECTORIES");
  const proposalDirectories = parseDirectoryMap(env.TENET_PROPOSAL_DIRECTORIES, "TENET_PROPOSAL_DIRECTORIES");

  return {
    dataDirectory: resolve(dataDir),
    ...(reportDir ? { reportDirectory: resolve(reportDir) } : {}),
    timeZone,
    ...(repairDirectories ? { repairDirectories } : {}),
    ...(proposalDirectories ? { proposalDirectories } : {}),
    ...(requiredChecks && requiredChecks.length > 0 ? { requiredChecks } : {}),
    ...(requiredQualityGate ? { requiredQualityGate } : {}),
    env,
  };
}

export function main(env: NodeJS.ProcessEnv = process.env): void {
  const options = readShiftReportConfig(env);
  const result = writeShiftReport(options);
  console.log(
    `Shift report written: ${result.summaryPath}, ${result.markdownPath} (status=${result.summary.overview.status}, events=${result.summary.events.total}, jobs=${result.summary.overview.investigationsTotal}, completed=${result.summary.overview.completed}, blocked=${result.summary.overview.blocked}, idleOnly=${result.summary.idleOnly}, interrupted=${result.summary.interrupted})`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(formatFailureSummary(serializeFailure(error, { extraSecrets: collectEnvSecrets(process.env) })));
    process.exitCode = 1;
  }
}
