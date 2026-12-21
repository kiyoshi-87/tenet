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
  let path = workspace;
  try {
    for (const part of components.slice(0, -1)) {
      path = join(path, part);
      if (!isDirectoryNoFollow(path)) return "invalid_report";
    }
    path = join(path, components[components.length - 1]!);
    const fd = openReadNoFollow(path);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 4 * 1024 * 1024)
        return "invalid_report";
      const xml = readFileSync(fd, "utf8");
      if (/<!DOCTYPE|<!ENTITY/i.test(xml) || !/<\/testsuite>\s*$/.test(xml))
        return "invalid_report";
      const root = /^\s*(?:<\?xml[^?]*\?>\s*)?<testsuite\s+([^<>]*?)>/.exec(
        xml,
      );
      if (!root) return "invalid_report";
      const attr = (name: string): string | undefined => {
        const matches = [
          ...root[1]!.matchAll(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "g")),
        ];
        return matches.length === 1 ? matches[0]![1] : undefined;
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
    } finally {
      closeSync(fd);
    }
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
