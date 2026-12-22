import { closeSync, fstatSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProcessResult } from "../contracts/index.js";
import { compareWorkspaceNames } from "../sandbox/string-order.js";
import { isDirectoryNoFollow, openReadNoFollow } from "../storage/fs.js";

export interface ExistingSuiteVerification {
  passed: boolean;
  reportCount: number;
  testCount: number;
  failureCount: number;
  errorCount: number;
  skippedCount: number;
  reason?: string;
}

const MAX_XML_BYTES = 4 * 1024 * 1024;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(value: string): string | undefined {
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#(?:[0-9]+|x[0-9a-fA-F]+);)/.test(value)) return undefined;
  try {
    return value.replace(
      /&(amp|lt|gt|quot|apos|#(?:[0-9]+|x[0-9a-fA-F]+));/g,
      (_, entity: string) => {
        const named = NAMED_ENTITIES[entity];
        if (named !== undefined) return named;
        const code = entity.startsWith("#x")
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
        if (
          !Number.isInteger(code) ||
          code === 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          throw new Error("invalid entity");
        }
        return String.fromCodePoint(code);
      },
    );
  } catch {
    return undefined;
  }
}

function parseSingleSurefireXml(xml: string):
  | { ok: true; tests: number; failures: number; errors: number; skipped: number }
  | { ok: false; reason: string } {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    return { ok: false, reason: "Surefire XML contains forbidden DTD or ENTITY declaration" };
  }
  const stack: string[] = [];
  let cursor = 0;
  let rootCount = 0;
  let testCount = 0;
  let expectedTests = 0;
  let expectedFailures = 0;
  let expectedErrors = 0;
  let expectedSkipped = 0;
  const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?xml\s[^?]*\?>|<[^>]*>|[^<]+/g;

  for (const match of xml.matchAll(tokens)) {
    if (match.index !== cursor) {
      return { ok: false, reason: "Malformed Surefire XML token" };
    }
    const token = match[0];
    cursor += token.length;
    if (token.startsWith("<!--") || token.startsWith("<![CDATA[")) {
      if (!stack.length) return { ok: false, reason: "Unexpected XML node outside root" };
      continue;
    }
    if (token.startsWith("<?xml")) {
      if (rootCount || stack.length || xml.slice(0, match.index).trim()) {
        return { ok: false, reason: "Misplaced XML declaration" };
      }
      continue;
    }
    if (!token.startsWith("<")) {
      if (decodeXmlEntities(token) === undefined || (!stack.length && token.trim())) {
        return { ok: false, reason: "Invalid XML text content" };
      }
      continue;
    }
    if (token.startsWith("</")) {
      const close = /^<\/([A-Za-z_][\w.:-]*)\s*>$/.exec(token);
      if (!close || stack.pop() !== close[1]) {
        return { ok: false, reason: "Mismatched closing tag in Surefire XML" };
      }
      continue;
    }
    const tag = /^<([A-Za-z_][\w.:-]*)([\s\S]*?)(\/?)>$/.exec(token);
    const name = tag?.[1];
    if (!tag || !name) return { ok: false, reason: "Malformed XML tag" };
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let rest = tag[2] ?? "";
    while (rest.trim()) {
      const attr = /^\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/.exec(rest);
      const attrName = attr?.[1];
      const rawValue = attr?.[2] ?? attr?.[3];
      if (!attr || !attrName || rawValue === undefined || Object.hasOwn(attrs, attrName)) {
        return { ok: false, reason: "Malformed or duplicate attribute in Surefire XML" };
      }
      const value = decodeXmlEntities(rawValue);
      if (value === undefined) {
        return { ok: false, reason: "Invalid entity in Surefire XML attribute" };
      }
      attrs[attrName] = value;
      rest = rest.slice(attr[0].length);
    }
    const parent = stack.at(-1);
    if (!parent) {
      if (++rootCount !== 1 || name !== "testsuite") {
        return { ok: false, reason: "Surefire XML root must be a single <testsuite>" };
      }
      const counts = [attrs.tests, attrs.failures, attrs.errors, attrs.skipped];
      if (counts.some((v) => v === undefined || !/^\d+$/.test(v))) {
        return { ok: false, reason: "Surefire <testsuite> missing numeric count attributes" };
      }
      expectedTests = Number(attrs.tests);
      expectedFailures = Number(attrs.failures);
      expectedErrors = Number(attrs.errors);
      expectedSkipped = Number(attrs.skipped);
      if (
        ![expectedTests, expectedFailures, expectedErrors, expectedSkipped].every(
          Number.isSafeInteger,
        )
      ) {
        return { ok: false, reason: "Surefire count attribute out of safe integer range" };
      }
    } else if (name === "testsuite") {
      return { ok: false, reason: "Nested <testsuite> is not supported" };
    }
    if (name === "testcase") {
      if (parent !== "testsuite") {
        return { ok: false, reason: "Invalid <testcase> nesting" };
      }
      testCount++;
    }
    if (name === "failure" || name === "error" || name === "skipped") {
      return { ok: false, reason: `Surefire XML reports <${name}>` };
    }
    if (!tag[3]) stack.push(name);
  }
  if (cursor !== xml.length || rootCount !== 1 || stack.length !== 0) {
    return { ok: false, reason: "Incomplete Surefire XML document" };
  }
  if (testCount !== expectedTests) {
    return { ok: false, reason: "Surefire XML <testcase> count does not match tests attribute" };
  }
  if (expectedFailures > 0 || expectedErrors > 0 || expectedSkipped > 0) {
    return { ok: false, reason: "Surefire XML reports failures, errors, or skipped tests" };
  }
  return {
    ok: true,
    tests: expectedTests,
    failures: expectedFailures,
    errors: expectedErrors,
    skipped: expectedSkipped,
  };
}

/**
 * Strictly verify all `target/surefire-reports/TEST-*.xml` reports for an existing suite run.
 * Requires exit code 0, no timeout, no symlinks, no DTD/ENTITY, zero failures/errors/skipped,
 * and strictly more than zero executed tests.
 */
export function verifyExistingSuiteReports(
  workspace: string,
  result: ProcessResult,
): ExistingSuiteVerification {
  const baseFail = (reason: string): ExistingSuiteVerification => ({
    passed: false,
    reportCount: 0,
    testCount: 0,
    failureCount: 0,
    errorCount: 0,
    skippedCount: 0,
    reason,
  });
  if (result.timedOut) return baseFail("Existing suite execution timed out");
  if (result.code !== 0) return baseFail(`Existing suite exited with code ${result.code}`);

  let reportsDir = workspace;
  try {
    for (const segment of ["target", "surefire-reports"]) {
      reportsDir = join(reportsDir, segment);
      if (!isDirectoryNoFollow(reportsDir)) {
        return baseFail(`Unsafe or missing Surefire directory: ${segment}`);
      }
    }
  } catch {
    return baseFail("Missing target/surefire-reports directory");
  }

  let reportFiles: string[];
  try {
    reportFiles = readdirSync(reportsDir)
      .filter((name) => name.startsWith("TEST-") && name.endsWith(".xml"))
      .sort(compareWorkspaceNames);
  } catch {
    return baseFail("Cannot list target/surefire-reports directory");
  }
  if (reportFiles.length === 0) {
    return baseFail("No Surefire TEST-*.xml reports produced");
  }

  let totalTests = 0;
  for (const name of reportFiles) {
    const filePath = join(reportsDir, name);
    try {
      const info = lstatSync(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_XML_BYTES) {
        return baseFail(`Unsafe or oversized Surefire report: ${name}`);
      }
      const fd = openReadNoFollow(filePath);
      let xml: string;
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.nlink !== 1) {
          return baseFail(`Surefire report changed while reading: ${name}`);
        }
        xml = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const parsed = parseSingleSurefireXml(xml);
      if (!parsed.ok) return baseFail(`${name}: ${parsed.reason}`);
      totalTests += parsed.tests;
    } catch {
      return baseFail(`Failed to read Surefire report safely: ${name}`);
    }
  }
  if (totalTests < 1) {
    return baseFail("Existing suite executed zero tests");
  }
  return {
    passed: true,
    reportCount: reportFiles.length,
    testCount: totalTests,
    failureCount: 0,
    errorCount: 0,
    skippedCount: 0,
  };
}
