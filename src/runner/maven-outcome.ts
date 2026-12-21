import { createHash } from "node:crypto";
import { redactSecrets } from "../diagnostics/failure.js";
import {
  closeSync,
  fstatSync,
  lstatSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDirectoryNoFollow, openReadNoFollow } from "../storage/fs.js";
import type { MavenOutcome, ProcessResult } from "../contracts/index.js";
export type { MavenOutcome } from "../contracts/index.js";

function reportComponents(testPath: string): string[] | undefined {
  if (
    !/^src\/test\/java\/(?:[A-Za-z_$][\w$]*\/)*[A-Za-z_$][\w$]*\.java$/.test(
      testPath,
    )
  )
    return undefined;
  const className = testPath
    .slice("src/test/java/".length, -".java".length)
    .replaceAll("/", ".");
  return ["target", "surefire-reports", `TEST-${className}.xml`];
}

/** A pre-existing report cannot prove that this execution ran the frozen test. */
export function rejectExistingGeneratedReport(
  workspace: string,
  testPath: string,
): void {
  const components = reportComponents(testPath);
  if (!components)
    throw new Error(`Unsupported generated test path: ${testPath}`);
  let path = workspace;
  for (const [index, part] of components.entries()) {
    path = join(path, part);
    try {
      const info = lstatSync(path);
      if (index === components.length - 1)
        throw new Error(`Generated test report already exists: ${testPath}`);
      if (!info.isDirectory())
        throw new Error(`Unsafe report directory: ${testPath}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

/** Read a Surefire XML report without following symlinks, enforcing size and DTD/entity bans. */
function readReportXml(workspace: string, components: string[]): string | undefined {
  let path = workspace;
  for (const part of components.slice(0, -1)) {
    path = join(path, part);
    if (!isDirectoryNoFollow(path)) return undefined;
  }
  const fileName = components.at(-1);
  if (!fileName) return undefined;
  const fd = openReadNoFollow(join(path, fileName));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return undefined;
    const xml = readFileSync(fd, "utf8");
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return undefined;
    return xml;
  } finally {
    closeSync(fd);
  }
}

/** Conservative, fixture-compatible Surefire summary; never treat a missing or unrecognized report as a pass. */
export function classifyGeneratedTest(
  workspace: string,
  testPath: string,
  result: ProcessResult,
): MavenOutcome {
  if (
    result.timedOut ||
    result.code === null ||
    [125, 126, 127, 137].includes(result.code)
  )
    return "infrastructure_error";
  const components = reportComponents(testPath);
  if (!components) return "invalid_report";
  const className = testPath
    .slice("src/test/java/".length, -".java".length)
    .replaceAll("/", ".");
  try {
    const xml = readReportXml(workspace, components);
    if (xml === undefined || !/<\/testsuite>\s*$/.test(xml))
      return "invalid_report";
    const root = /^\s*(?:<\?xml[^?]*\?>\s*)?<testsuite\s+([^<>]*?)>/.exec(
      xml,
    );
    if (!root) return "invalid_report";
    const attr = (name: string): string | undefined => {
      const matches = [
        ...(root[1] ?? "").matchAll(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "g")),
      ];
      return matches.length === 1 ? matches[0]?.[1] : undefined;
    };
    const numbers = ["tests", "failures", "errors", "skipped"].map(attr);
    if (
      attr("name") !== className ||
      numbers.some((value) => value === undefined || !/^\d+$/.test(value))
    )
      return "invalid_report";
    const [tests, failures, errors, skipped] = numbers.map(Number) as [
      number,
      number,
      number,
      number,
    ];
    if (
      ![tests, failures, errors, skipped].every(Number.isSafeInteger) ||
      tests < 1 ||
      failures + errors + skipped > tests ||
      skipped > 0 ||
      [...xml.matchAll(/<testcase(?:\s|>)/g)].length !== tests
    )
      return "invalid_report";
    if (result.code === 0 && failures === 0 && errors === 0) return "passed";
    if (result.code !== 0 && failures + errors > 0) return "test_failure";
    return "invalid_report";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      return "invalid_report";
    if (result.code === 0) return "missing_report";
    const log = `${result.stdout}\n${result.stderr}`;
    if (
      /maven-compiler-plugin[^\n]*:testCompile/.test(log) &&
      log.includes(testPath)
    )
      return "incompatible_test";
    return "build_failure";
  }
}

/**
 * A deliberately narrow signature: exactly one reported failure/error, with a
 * test identity, exception type and non-empty message. Unsupported XML is
 * inconclusive, never evidence that two failures match.
 */
export function generatedFailureEvidence(workspace: string, testPath: string, result: ProcessResult): { signature: string; summary: string } | undefined {
  if (classifyGeneratedTest(workspace, testPath, result) !== "test_failure") return undefined;
  const components = reportComponents(testPath);
  if (!components) return undefined;
  const expectedClass = testPath.slice("src/test/java/".length, -".java".length).replaceAll("/", ".");
  try {
    const xml = readReportXml(workspace, components);
    if (xml === undefined) return undefined;
    const stack: string[] = [];
    let cursor = 0, rootCount = 0, testCount = 0, failureCount = 0;
    let expectedTests = 0, expectedFailures = 0, expectedErrors = 0;
    let caseName: string | undefined, caseClass: string | undefined;
    let evidence: { signature: string; summary: string } | undefined;
    const namedEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    const decode = (value: string): string | undefined => {
      if (/&(?!amp;|lt;|gt;|quot;|apos;|#(?:[0-9]+|x[0-9a-fA-F]+);)/.test(value)) return undefined;
      try {
        return value.replace(/&(amp|lt|gt|quot|apos|#(?:[0-9]+|x[0-9a-fA-F]+));/g, (_, entity: string) => {
          const named = namedEntities[entity];
          if (named !== undefined) return named;
          const n = entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
          if (!Number.isInteger(n) || n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) throw new Error("invalid entity");
          return String.fromCodePoint(n);
        });
      } catch { return undefined; }
    };
    const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?xml\s[^?]*\?>|<[^>]*>|[^<]+/g;
    for (const match of xml.matchAll(tokens)) {
      if (match.index !== cursor) return undefined;
      const token = match[0]; cursor += token.length;
      if (token.startsWith("<!--") || token.startsWith("<![CDATA[")) {
        if (!stack.length) return undefined;
        continue;
      }
      if (token.startsWith("<?xml")) {
        if (rootCount || stack.length || xml.slice(0, match.index).trim()) return undefined;
        continue;
      }
      if (!token.startsWith("<")) {
        if (decode(token) === undefined || (!stack.length && token.trim())) return undefined;
        continue;
      }
      if (token.startsWith("</")) {
        const close = /^<\/([A-Za-z_][\w.:-]*)\s*>$/.exec(token);
        if (!close || stack.pop() !== close[1]) return undefined;
        if (close[1] === "testcase") { caseName = undefined; caseClass = undefined; }
        continue;
      }
      const tag = /^<([A-Za-z_][\w.:-]*)([\s\S]*?)(\/?)>$/.exec(token);
      const name = tag?.[1];
      if (!tag || !name) return undefined;
      const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
      let rest = tag[2] ?? "";
      while (rest.trim()) {
        const attr = /^\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/.exec(rest);
        const attrName = attr?.[1];
        const rawValue = attr?.[2] ?? attr?.[3];
        if (!attr || !attrName || rawValue === undefined || Object.hasOwn(attrs, attrName)) return undefined;
        const value = decode(rawValue);
        if (value === undefined) return undefined;
        attrs[attrName] = value;
        rest = rest.slice(attr[0].length);
      }
      const parent = stack.at(-1);
      if (!parent) {
        if (++rootCount !== 1 || name !== "testsuite" || attrs.name !== expectedClass) return undefined;
        if (![attrs.tests, attrs.failures, attrs.errors, attrs.skipped].every((n) => n !== undefined && /^\d+$/.test(n))) return undefined;
        expectedTests = Number(attrs.tests); expectedFailures = Number(attrs.failures); expectedErrors = Number(attrs.errors);
        if (![expectedTests, expectedFailures, expectedErrors, Number(attrs.skipped)].every(Number.isSafeInteger) || expectedTests < 1 || Number(attrs.skipped) !== 0 || expectedFailures + expectedErrors !== 1) return undefined;
      } else if (name === "testsuite") return undefined;
      if (name === "testcase") {
        if (parent !== "testsuite") return undefined;
        testCount++;
        caseName = attrs.name; caseClass = attrs.classname;
      }
      if (name === "skipped") return undefined;
      if (name === "failure" || name === "error") {
        if (parent !== "testcase" || ++failureCount !== 1 || !caseName?.trim() || caseClass !== expectedClass || !attrs.type?.trim() || !attrs.message?.trim()) return undefined;
        if ((name === "failure" ? expectedFailures : expectedErrors) !== 1) return undefined;
        evidence = {
          signature: createHash("sha256").update(JSON.stringify([caseClass, caseName, name, attrs.type, attrs.message])).digest("hex"),
          summary: redactSecrets(`${caseClass}.${caseName}: ${attrs.type}: ${attrs.message}`).slice(0, 1500),
        };
      }
      if (!tag[3]) stack.push(name);
      else if (name === "testcase") { caseName = undefined; caseClass = undefined; }
    }
    return cursor === xml.length && rootCount === 1 && stack.length === 0 && testCount === expectedTests && failureCount === 1 ? evidence : undefined;
  } catch { return undefined; }
}

export function generatedFailureSignature(workspace: string, testPath: string, result: ProcessResult): string | undefined {
  return generatedFailureEvidence(workspace, testPath, result)?.signature;
}
