import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  conciseExcerpt,
  formatConfidence,
  formatDurationShort,
  formatNumber,
  formatShiftWindow,
  pluralize,
  validateTimeZone,
} from "../src/report/format.js";
import { renderProse } from "../src/report/render-markdown.js";
import { buildShiftReport } from "../src/report/shift-report.js";
import { readShiftReportConfig } from "../scripts/report-shift.js";

test("timezone formatting handles default IST, UTC, cross-day, month/year boundary, DST, and invalid zones", () => {
  assert.equal(validateTimeZone(undefined), "Asia/Kolkata");
  assert.equal(validateTimeZone("UTC"), "UTC");
  assert.throws(() => validateTimeZone("Mars/Olympus_Mons"), /Invalid report timezone/);
  assert.throws(() => validateTimeZone("   "), /Invalid report timezone/);

  // Same-day IST (from overnight run UTC timestamps)
  assert.equal(
    formatShiftWindow("2026-12-22T19:52:00.771Z", "2026-12-23T02:53:29.567Z"),
    "23 December 2026 · 01:22 – 08:23 IST",
  );
  // Cross-day IST
  assert.equal(
    formatShiftWindow("2026-12-22T18:00:00.000Z", "2026-12-23T01:00:00.000Z", "Asia/Kolkata"),
    "22 December 2026, 23:30 – 23 December 2026, 06:30 IST",
  );
  // UTC explicit
  assert.equal(
    formatShiftWindow("2026-12-22T19:52:00.771Z", "2026-12-23T02:53:29.567Z", "UTC"),
    "22 December 2026, 19:52 – 23 December 2026, 02:53 UTC",
  );
  // Year boundary
  assert.equal(
    formatShiftWindow("2026-12-31T23:30:00.000Z", "2027-01-01T00:30:00.000Z", "UTC"),
    "31 December 2026, 23:30 – 1 January 2027, 00:30 UTC",
  );
  // DST fall-back transition in America/New_York (EDT -> EST on 2026-11-01)
  const dst = formatShiftWindow(
    "2026-11-01T05:30:00.000Z",
    "2026-11-01T08:30:00.000Z",
    "America/New_York",
  );
  assert.match(dst, /EDT/);
  assert.match(dst, /EST/);

  // Config loading rejects invalid timezone
  assert.throws(
    () => readShiftReportConfig({ TENET_DATA_DIRECTORY: ".", TENET_REPORT_TIMEZONE: "Not/A_Zone" }),
    /Invalid report timezone/,
  );
});

test("formatting helpers produce natural grammar, percentages, separators, durations, and safe excerpts", () => {
  assert.equal(pluralize(1, "regression"), "1 regression");
  assert.equal(pluralize(2, "regression"), "2 regressions");
  assert.equal(pluralize(1, "attempt"), "1 attempt");
  assert.equal(pluralize(0, "investigation"), "0 investigations");
  assert.equal(formatNumber(5155), "5,155");
  assert.equal(formatConfidence(0.99), "99% confidence");
  assert.equal(formatConfidence(null), null);
  assert.equal(formatDurationShort(9 * 3600 * 1000), "9h");
  assert.equal(formatDurationShort(25_288_796), "7h 1m 28s");
  assert.equal(formatDurationShort(0), "0s");

  // Keeps full first sentence instead of truncating mid-sentence.
  const longText = "The loop skips the final keyword. A longer second sentence describes extra context that exceeds the limit.";
  assert.equal(conciseExcerpt(longText, 60), "The loop skips the final keyword.");

  // renderProse preserves legitimate backticked expressions while escaping untrusted HTML.
  assert.equal(
    renderProse("Uses `i < size() - 1` and <script>alert(1)</script> safely."),
    "Uses `i < size() - 1` and &lt;script&gt;alert\\(1\\)&lt;/script&gt; safely.",
  );
});

test("large shift collapses clean completed PRs and preserves UTC timestamps in JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "tenet-shift-large-"));
  const mon = join(dir, "monitor");
  mkdirSync(join(mon, "jobs"), { recursive: true });
  try {
    const jobs = Array.from({ length: 12 }, (_, idx) => ({
      repository: "owner/repo",
      number: idx + 1,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      key: `job-${idx + 1}`,
      status: "completed",
    }));
    writeFileSync(join(mon, "monitor.json"), JSON.stringify({ version: 1, repository: "owner/repo", jobs, events: [] }));
    writeFileSync(
      join(mon, "monitor-events.jsonl"),
      [
        JSON.stringify({ timestamp: "2026-12-22T19:52:00.771Z", type: "poll" }),
        JSON.stringify({ timestamp: "2026-12-23T02:53:29.567Z", type: "poll" }),
      ].join("\n"),
    );

    const { summary, markdown } = buildShiftReport({ dataDirectory: dir, timeZone: "UTC" });
    // JSON always keeps canonical UTC timestamps.
    assert.equal(summary.shiftStartUtc, "2026-12-22T19:52:00.771Z");
    assert.equal(summary.shiftEndUtc, "2026-12-23T02:53:29.567Z");
    assert.equal(summary.metadata.timeZone, "UTC");
    assert.equal(summary.overview.completed, 12);
    assert.match(markdown, /22 December 2026, 19:52 – 23 December 2026, 02:53 UTC/);
    assert.match(markdown, /<summary>12 completed investigations with no actionable findings<\/summary>/);
    assert.match(markdown, /No human action is required for this shift\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blocked investigations with unrelated generic fetch failed messages are NOT grouped together", () => {
  const dir = mkdtempSync(join(tmpdir(), "tenet-shift-distinct-blocked-"));
  const mon = join(dir, "monitor");
  const j1 = join(mon, "jobs", "j1");
  const j2 = join(mon, "jobs", "j2");
  mkdirSync(j1, { recursive: true });
  mkdirSync(j2, { recursive: true });
  try {
    writeFileSync(
      join(mon, "monitor.json"),
      JSON.stringify({
        version: 1,
        repository: "owner/repo",
        jobs: [
          { repository: "owner/repo", number: 1, key: "j1", status: "blocked" },
          { repository: "owner/repo", number: 2, key: "j2", status: "blocked" },
        ],
        events: [],
      }),
    );
    writeFileSync(
      join(j1, "errors.jsonl"),
      JSON.stringify({ timestamp: "2026-12-22T01:00:00.000Z", stage: "collect", error: { name: "TypeError", message: "fetch failed" } }),
    );
    writeFileSync(
      join(j2, "errors.jsonl"),
      JSON.stringify({ timestamp: "2026-12-22T01:01:00.000Z", stage: "collect", error: { name: "TypeError", message: "fetch failed" } }),
    );

    const { markdown } = buildShiftReport({ dataDirectory: dir });
    const matches = markdown.match(/🔴 \*\*Blocked during collect\*\*/g) ?? [];
    assert.equal(matches.length, 2, "unrelated generic fetch failed errors must remain separate groups");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
