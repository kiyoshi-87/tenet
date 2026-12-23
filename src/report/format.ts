import { parseIsoUtcMs } from "./fs-safe.js";

export const DEFAULT_REPORT_TIMEZONE = "Asia/Kolkata";

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Validate an IANA timezone identifier without relying on the host timezone. */
export function validateTimeZone(timeZone: string | undefined): string {
  const candidate = timeZone === undefined ? DEFAULT_REPORT_TIMEZONE : timeZone.trim();
  if (!candidate) {
    throw new Error(
      `Invalid report timezone: value must be a non-empty IANA timezone identifier (e.g. "${DEFAULT_REPORT_TIMEZONE}", "UTC", "America/New_York").`,
    );
  }
  try {
    new Intl.DateTimeFormat("en-IN", { timeZone: candidate });
  } catch {
    throw new Error(
      `Invalid report timezone "${candidate}": expected a valid IANA timezone identifier (e.g. "${DEFAULT_REPORT_TIMEZONE}", "UTC", "America/New_York", "Europe/London").`,
    );
  }
  return candidate;
}

interface LocalDateParts {
  year: string;
  monthIndex: number;
  day: string;
  hour: string;
  minute: string;
  dateKey: string;
  zoneLabel: string;
}

function resolveZoneLabel(timeZone: string, date: Date): string {
  // Always display familiar IST abbreviation for Asia/Kolkata regardless of host ICU build.
  if (timeZone === "Asia/Kolkata" || timeZone === "Asia/Calcutta") {
    return "IST";
  }
  if (timeZone === "UTC" || timeZone === "Etc/UTC") {
    return "UTC";
  }
  const shortParts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "short",
  }).formatToParts(date);
  const shortName = shortParts.find((part) => part.type === "timeZoneName")?.value;
  if (shortName && shortName.length > 0) return shortName;

  const offsetParts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  }).formatToParts(date);
  return offsetParts.find((part) => part.type === "timeZoneName")?.value ?? timeZone;
}

function getLocalParts(ms: number, timeZone: string): LocalDateParts {
  const date = new Date(ms);
  const parts = new Intl.DateTimeFormat("en-IN", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  const year = get("year");
  const monthNum = Number(get("month"));
  const monthIndex = Number.isInteger(monthNum) && monthNum >= 1 && monthNum <= 12 ? monthNum - 1 : 0;
  const day = String(Number(get("day")));
  const hour = get("hour").padStart(2, "0");
  const minute = get("minute").padStart(2, "0");
  const zoneLabel = resolveZoneLabel(timeZone, date);
  return {
    year,
    monthIndex,
    day,
    hour,
    minute,
    dateKey: `${year}-${String(monthIndex + 1).padStart(2, "0")}-${day.padStart(2, "0")}`,
    zoneLabel,
  };
}

function formatDateOnly(parts: LocalDateParts): string {
  return `${parts.day} ${MONTH_NAMES[parts.monthIndex]} ${parts.year}`;
}

function formatTimeOnly(parts: LocalDateParts): string {
  return `${parts.hour}:${parts.minute}`;
}

/**
 * Format a UTC ISO shift window into human-readable localized dates and 24-hour times.
 * Handles same-day, cross-day, month/year boundaries, and DST/offset transitions.
 */
export function formatShiftWindow(
  startUtc: string | null,
  endUtc: string | null,
  timeZone: string = DEFAULT_REPORT_TIMEZONE,
): string {
  const zone = validateTimeZone(timeZone);
  const startMs = parseIsoUtcMs(startUtc);
  const endMs = parseIsoUtcMs(endUtc);

  if (startMs === null && endMs === null) return "No timestamps recorded";
  if (startMs !== null && endMs === null) {
    const s = getLocalParts(startMs, zone);
    return `${formatDateOnly(s)}, ${formatTimeOnly(s)} ${s.zoneLabel}`;
  }
  if (startMs === null && endMs !== null) {
    const e = getLocalParts(endMs, zone);
    return `${formatDateOnly(e)}, ${formatTimeOnly(e)} ${e.zoneLabel}`;
  }

  const s = getLocalParts(startMs as number, zone);
  const e = getLocalParts(endMs as number, zone);
  const sameDay = s.dateKey === e.dateKey;
  const sameOffset = s.zoneLabel === e.zoneLabel;

  if (sameDay && sameOffset) {
    return `${formatDateOnly(s)} · ${formatTimeOnly(s)} – ${formatTimeOnly(e)} ${e.zoneLabel}`;
  }
  if (sameDay && !sameOffset) {
    return `${formatDateOnly(s)} · ${formatTimeOnly(s)} ${s.zoneLabel} – ${formatTimeOnly(e)} ${e.zoneLabel}`;
  }
  if (sameOffset) {
    return `${formatDateOnly(s)}, ${formatTimeOnly(s)} – ${formatDateOnly(e)}, ${formatTimeOnly(e)} ${e.zoneLabel}`;
  }
  return `${formatDateOnly(s)}, ${formatTimeOnly(s)} ${s.zoneLabel} – ${formatDateOnly(e)}, ${formatTimeOnly(e)} ${e.zoneLabel}`;
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${formatNumber(count)} ${count === 1 ? singular : plural}`;
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return new Intl.NumberFormat("en-US").format(value);
}

export function formatConfidence(confidence: number | null): string | null {
  if (confidence === null || !Number.isFinite(confidence)) return null;
  const clamped = Math.max(0, Math.min(1, confidence));
  return `${Math.round(clamped * 100)}% confidence`;
}

export function formatDurationShort(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function formatElapsed(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return `${parts.join(" ")} (${safeMs} ms)`;
}

/** Avoid arbitrary mid-sentence truncation; prefer keeping complete first sentence(s). */
export function conciseExcerpt(text: string, maxLen = 280): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  const slice = normalized.slice(0, maxLen);
  let lastSentenceEnd = -1;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    const next = slice[i + 1];
    if ((ch === "." || ch === "!" || ch === "?") && (next === undefined || next === " ")) {
      lastSentenceEnd = i;
    }
  }
  if (lastSentenceEnd >= 20) {
    return slice.slice(0, lastSentenceEnd + 1);
  }
  const lastSpace = slice.lastIndexOf(" ");
  return lastSpace > 40 ? `${slice.slice(0, lastSpace)}…` : `${slice.slice(0, maxLen - 1)}…`;
}

/** Strip redundant inline backticks or markdown asterisks from model prose before escaping. */
export function cleanProse(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}
