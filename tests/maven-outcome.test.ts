import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyGeneratedTest } from '../src/runner/maven-outcome.js';
import type { ProcessResult } from '../src/contracts/index.js';

const path = 'src/test/java/example/BoundaryTest.java';
const pass: ProcessResult = { code: 0, stdout: '', stderr: '', timedOut: false };
function report(failures: number, errors = 0, skipped = 0): string {
  return `<?xml version="1.0"?><testsuite name="example.BoundaryTest" tests="1" failures="${failures}" errors="${errors}" skipped="${skipped}"><testcase name="boundary"/></testsuite>`;
}

test('separates passing, failing and inconsistent Surefire outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-outcome-'));
  try {
    const reports = join(dir, 'target/surefire-reports');
    mkdirSync(reports, { recursive: true });
    const file = join(reports, 'TEST-example.BoundaryTest.xml');
    writeFileSync(file, report(0));
    assert.equal(classifyGeneratedTest(dir, path, pass), 'passed');
    writeFileSync(file, report(1));
    assert.equal(classifyGeneratedTest(dir, path, { ...pass, code: 1 }), 'test_failure');
    assert.equal(classifyGeneratedTest(dir, path, pass), 'invalid_report');
    writeFileSync(file, report(0, 0, 1));
    assert.equal(classifyGeneratedTest(dir, path, pass), 'invalid_report');
    writeFileSync(file, '<!DOCTYPE testsuite>' + report(0));
    assert.equal(classifyGeneratedTest(dir, path, pass), 'invalid_report');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('distinguishes missing reports, compile failures and container errors without following symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-outcome-'));
  try {
    assert.equal(classifyGeneratedTest(dir, path, pass), 'missing_report');
    assert.equal(classifyGeneratedTest(dir, path, { ...pass, code: 1 }), 'build_failure');
    assert.equal(classifyGeneratedTest(dir, path, { ...pass, code: 1, stdout: `maven-compiler-plugin:3:testCompile\n${path}` }), 'incompatible_test');
    assert.equal(classifyGeneratedTest(dir, path, { ...pass, code: 125 }), 'infrastructure_error');
    assert.equal(classifyGeneratedTest(dir, path, { ...pass, timedOut: true }), 'infrastructure_error');
    symlinkSync(tmpdir(), join(dir, 'target'));
    assert.equal(classifyGeneratedTest(dir, path, pass), 'invalid_report');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
