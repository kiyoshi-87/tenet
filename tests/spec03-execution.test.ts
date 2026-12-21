import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generatedFailureEvidence, generatedFailureSignature } from "../src/runner/maven-outcome.js";
import { runSeparateExecutions } from "../src/runner/separate-executions.js";
import { freezeTest } from "../src/sandbox/frozen-test.js";

const path = "src/test/java/example/BoundaryTest.java";
const failed = { code: 1, stdout: "", stderr: "", timedOut: false };
const passed = { ...failed, code: 0 };
function report(fail: boolean, message = "expected 1 but was 2"): string {
  return `<?xml version="1.0"?><testsuite name="example.BoundaryTest" tests="1" failures="${fail ? 1 : 0}" errors="0" skipped="0"><testcase name="boundary" classname="example.BoundaryTest">${fail ? `<failure type="org.opentest4j.AssertionFailedError" message="${message}"><![CDATA[stack trace]]></failure>` : ""}</testcase></testsuite>`;
}
function put(workspace: string, xml: string): void {
  const dir = join(workspace, "target/surefire-reports");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "TEST-example.BoundaryTest.xml"), xml);
}

test("failure signatures are substantive, comparable, and fail closed", () => {
  const root = mkdtempSync(join(tmpdir(), "tenet-signature-"));
  try {
    put(root, report(true));
    const signature = generatedFailureSignature(root, path, failed);
    assert.ok(signature);
    assert.match(generatedFailureEvidence(root, path, failed)!.summary, /expected 1 but was 2/);
    assert.match(signature, /^[a-f0-9]{64}$/);
    put(root, report(true));
    assert.equal(generatedFailureSignature(root, path, failed), signature);
    put(root, report(true, "expected 1 but was 3"));
    assert.notEqual(generatedFailureSignature(root, path, failed), signature);
    put(root, report(true, ""));
    assert.equal(generatedFailureSignature(root, path, failed), undefined);
    put(root, report(true).replace('classname="example.BoundaryTest"', 'classname="other.Test"'));
    assert.equal(generatedFailureSignature(root, path, failed), undefined);
    put(root, report(true).replace("</testcase>", '<error type="Error" message="another"/></testcase>'));
    assert.equal(generatedFailureSignature(root, path, failed), undefined);
    put(root, report(true).replace('<failure ', '<failure type="duplicate" '));
    assert.equal(generatedFailureSignature(root, path, failed), undefined);
    put(root, report(true).replace('</testcase>', '<skipped/></testcase>'));
    assert.equal(generatedFailureSignature(root, path, failed), undefined);
    put(root, '<!DOCTYPE testsuite>' + report(true));
    assert.equal(generatedFailureSignature(root, path, failed), undefined);
    assert.equal(generatedFailureSignature(root, path, passed), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("signature extraction does not follow report symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "tenet-signature-link-"));
  const other = mkdtempSync(join(tmpdir(), "tenet-signature-other-"));
  try {
    put(other, report(true));
    symlinkSync(join(other, "target"), join(root, "target"));
    assert.equal(generatedFailureSignature(root, path, failed), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

test("reruns eligible differential on fresh pinned workspaces with frozen bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "tenet-confirm-"));
  const repo = join(root, "repo"), cache = join(root, "cache");
  mkdirSync(repo); mkdirSync(cache);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@invalid", ...args], { cwd: repo, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init"); writeFileSync(join(repo, "base.txt"), "base"); git("add", "."); git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "head.txt"), "head"); git("add", "."); git("commit", "-m", "head");
    const headSha = git("rev-parse", "HEAD");
    const calls: string[] = [];
    const result = await runSeparateExecutions({ repository: repo, dataDirectory: root, baseSha, headSha, image: "unused", cache, timeoutMs: 1000, tests: [freezeTest(path, Buffer.from("frozen"))] }, async ({ workspace, identity }) => {
      calls.push(workspace);
      assert.equal(identity?.investigationId, "investigation");
      if (calls.length <= 2) { assert.equal(existsSync(join(workspace, path)), false); return passed; }
      assert.equal(readFileSync(join(workspace, path), "utf8"), "frozen");
      assert.equal(readFileSync(join(workspace, "base.txt"), "utf8"), "base");
      const candidate = calls.length % 2 === 0;
      assert.equal(existsSync(join(workspace, "head.txt")), candidate);
      put(workspace, report(candidate, calls.length === 6 ? "changed reason" : undefined));
      return candidate ? failed : passed;
    }, "investigation");
    assert.equal(new Set(calls).size, 6);
    const outcome = result.generated.outcomes[0]!;
    assert.equal(outcome.base, "passed"); assert.equal(outcome.candidate, "test_failure");
    assert.equal(outcome.rerun?.base, "passed"); assert.equal(outcome.rerun?.candidate, "test_failure");
    assert.ok(outcome.failureSignature); assert.ok(outcome.rerun?.failureSignature);
    assert.notEqual(outcome.failureSignature, outcome.rerun?.failureSignature);
    assert.equal(result.generated.rerun?.revisions.baseSha, baseSha);
    assert.equal(result.generated.rerun?.revisions.headSha, headSha);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
