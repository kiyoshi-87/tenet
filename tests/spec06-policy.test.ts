import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Finding } from "../src/investigation/investigator.js";
import type { WorkspaceSnapshot } from "../src/sandbox/workspace-snapshot.js";
import {
  DEFAULT_REPAIR_AUTHORIZATION,
  MAX_ALLOWED_REPAIR_FILES,
  MAX_REPAIR_ATTEMPTS,
  authorizeRepair,
  validateRepairEdits,
  validateRepairPath,
  verifySnapshotBoundary,
} from "../src/repair/policy.js";

const validSig = "a".repeat(64);

function confirmedFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    scenarioId: "free-shipping",
    path: "src/test/java/com/example/ShippingRegressionTest.java",
    recommendation: "confirmed_regression",
    classification: "confirmed_regression",
    rootCause: "Changed >= 500 to > 500",
    codeLocations: ["src/main/java/com/example/ShippingService.java:10"],
    minimalInput: "orderTotal = 500",
    confidence: 0.9,
    action: "Restore >= 500 threshold",
    supportingEvidence: [
      {
        evidenceRef: "pr:body",
        quote: "Orders of exactly 500 qualify for free shipping.",
        relevance: "Explicitly requires free shipping at 500.",
      },
    ],
    contradictingEvidence: [],
    outcome: {
      path: "src/test/java/com/example/ShippingRegressionTest.java",
      base: "passed",
      candidate: "test_failure",
      failureSignature: validSig,
      failureSummary: "ShippingRegressionTest.freeAt500: AssertionFailedError: expected true",
      rerun: {
        base: "passed",
        candidate: "test_failure",
        failureSignature: validSig,
        failureSummary: "ShippingRegressionTest.freeAt500: AssertionFailedError: expected true",
      },
    },
    ...overrides,
  };
}

test("defaults to report-only and rejects unauthorized, mismatched, or non-confirmed findings", () => {
  assert.equal(DEFAULT_REPAIR_AUTHORIZATION.enabled, false);
  assert.deepEqual(DEFAULT_REPAIR_AUTHORIZATION.allowedFiles, []);

  assert.equal(
    authorizeRepair({
      repository: "acme/orders",
      finding: confirmedFinding(),
    }).authorized,
    false,
  );
  assert.equal(
    authorizeRepair({
      authorization: DEFAULT_REPAIR_AUTHORIZATION,
      repository: "acme/orders",
      finding: confirmedFinding(),
    }).authorized,
    false,
  );
  const mismatch = authorizeRepair({
    authorization: {
      enabled: true,
      repository: "acme/other",
      allowedFiles: ["src/main/java/com/example/ShippingService.java"],
    },
    repository: "acme/orders",
    finding: confirmedFinding(),
  });
  assert.equal(mismatch.authorized, false);

  for (const classification of [
    "ambiguous",
    "expected_change",
    "no_regression",
    "flaky",
    "preexisting_or_invalid",
    "build_failure",
    "infrastructure_failure",
    "incompatible_test",
  ] as const) {
    const res = authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: ["src/main/java/com/example/ShippingService.java"],
      },
      repository: "acme/orders",
      finding: confirmedFinding({ classification }),
    });
    assert.equal(res.authorized, false, `expected ${classification} to be rejected`);
  }

  assert.equal(
    authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: ["src/main/java/com/example/ShippingService.java"],
      },
      repository: "acme/orders",
      finding: confirmedFinding({ supportingEvidence: [] }),
    }).authorized,
    false,
  );
  assert.equal(
    authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: ["src/main/java/com/example/ShippingService.java"],
      },
      repository: "acme/orders",
      finding: confirmedFinding({
        contradictingEvidence: [
          { evidenceRef: "pr:body", quote: "changed", relevance: "contradicts" },
        ],
      }),
    }).authorized,
    false,
  );
  assert.equal(
    authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: ["src/main/java/com/example/ShippingService.java"],
      },
      repository: "acme/orders",
      finding: confirmedFinding(),
      expectedFailureSignature: "b".repeat(64),
    }).authorized,
    false,
  );
  assert.equal(
    authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: ["src/main/java/com/example/ShippingService.java"],
      },
      repository: "acme/orders",
      finding: confirmedFinding({
        outcome: {
          path: "src/test/java/com/example/ShippingRegressionTest.java",
          base: "passed",
          candidate: "test_failure",
          failureSignature: validSig,
          rerun: { base: "passed", candidate: "test_failure", failureSignature: "c".repeat(64) },
        },
      }),
    }).authorized,
    false,
  );
});

test("rejects unsafe, test, wildcard, traversal, and oversized allowlists", () => {
  const unsafePaths = [
    "",
    "/src/main/java/A.java",
    "src/main/java/../test/java/A.java",
    "src\\main\\java\\A.java",
    "src/main/java/A.java\0.txt",
    "src/main/java/*.java",
    "src/main/java/?.java",
    "src/main/java/[A].java",
    "src/test/java/com/example/ShippingTest.java",
    "src/main/java/com/example/ShippingTest.java",
    "src/main/java/com/example/ShippingTests.java",
    "src/main/java/com/example/ShippingIT.java",
    "pom.xml",
    ".github/workflows/ci.yml",
    "src/main/java/com/example/AuthService.java",
    "src/main/java/com/example/OAuthClient.java",
    "src/main/java/com/example/JwtValidator.java",
    "src/main/java/com/example/PaymentProcessor.java",
    "src/main/java/com/example/BillingService.java",
    "src/main/java/com/example/SecurityFilter.java",
    "src/main/java/com/example/CryptoUtil.java",
    "src/main/java/com/example/PasswordHasher.java",
    "src/main/resources/db/migration/V1__init.sql",
    "src/main/java/com/example/migration/Migrator.java",
    "src/main/java/com/example/flyway/Runner.java",
    "src/main/java/com/example/TokenStore.java",
    "README.md",
  ];
  for (const path of unsafePaths) {
    assert.throws(() => validateRepairPath(path), `expected ${JSON.stringify(path)} to be rejected`);
  }

  assert.equal(
    authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: [],
      },
      repository: "acme/orders",
      finding: confirmedFinding(),
    }).authorized,
    false,
  );
  assert.equal(
    authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: Array.from(
          { length: MAX_ALLOWED_REPAIR_FILES + 1 },
          (_, i) => `src/main/java/com/example/Service${i}.java`,
        ),
      },
      repository: "acme/orders",
      finding: confirmedFinding(),
    }).authorized,
    false,
  );
});

test("authorizes safe production allowlist and caps maxAttempts at 2", () => {
  const result = authorizeRepair({
    authorization: {
      enabled: true,
      repository: "acme/orders",
      allowedFiles: [
        "src/main/java/com/example/ShippingService.java",
        "src/main/java/com/example/OrderCalculator.java",
      ],
      maxAttempts: 5,
    },
    repository: "acme/orders",
    finding: confirmedFinding(),
    expectedFailureSignature: validSig,
  });
  assert.equal(result.authorized, true);
  if (!result.authorized) return;
  assert.equal(result.policy.maxAttempts, MAX_REPAIR_ATTEMPTS);
  assert.deepEqual(result.policy.allowedFiles, [
    "src/main/java/com/example/OrderCalculator.java",
    "src/main/java/com/example/ShippingService.java",
  ]);

  assert.equal(
    authorizeRepair({
      authorization: {
        enabled: true,
        repository: "acme/orders",
        allowedFiles: ["src/main/java/com/example/ShippingService.java"],
        maxAttempts: 0,
      },
      repository: "acme/orders",
      finding: confirmedFinding(),
    }).authorized,
    false,
  );
});

test("validates proposed edits and enforces snapshot boundaries", () => {
  const allowed = ["src/main/java/com/example/ShippingService.java"];
  const existing = new Set([
    "src/main/java/com/example/ShippingService.java",
    "src/main/java/com/example/Other.java",
    "src/test/java/com/example/ShippingTest.java",
  ]);
  const valid = validateRepairEdits(
    [{ path: allowed[0]!, content: "class ShippingService {}" }],
    allowed,
    existing,
  );
  assert.equal(valid.length, 1);

  assert.throws(() => validateRepairEdits([], allowed, existing));
  assert.throws(() =>
    validateRepairEdits(
      [
        { path: allowed[0]!, content: "a" },
        { path: allowed[0]!, content: "b" },
      ],
      allowed,
      existing,
    ),
  );
  assert.throws(() =>
    validateRepairEdits(
      [{ path: "src/main/java/com/example/Other.java", content: "x" }],
      allowed,
      existing,
    ),
  );
  assert.throws(() =>
    validateRepairEdits(
      [{ path: allowed[0]!, content: "x" }],
      allowed,
      new Set(),
    ),
  );
  assert.throws(() =>
    validateRepairEdits([{ path: allowed[0]!, content: "a\0b" }], allowed, existing),
  );

  const base: WorkspaceSnapshot = new Map([
    [
      "src/main/java/com/example/ShippingService.java",
      { type: "file", mode: 0o100644, digest: "d1", bytes: Buffer.from("old") },
    ],
    [
      "src/test/java/com/example/ShippingTest.java",
      { type: "file", mode: 0o100644, digest: "t1", bytes: Buffer.from("test") },
    ],
  ]);
  const okAfter: WorkspaceSnapshot = new Map([
    [
      "src/main/java/com/example/ShippingService.java",
      { type: "file", mode: 0o100644, digest: "d2", bytes: Buffer.from("new") },
    ],
    [
      "src/test/java/com/example/ShippingTest.java",
      { type: "file", mode: 0o100644, digest: "t1", bytes: Buffer.from("test") },
    ],
  ]);
  assert.deepEqual(
    verifySnapshotBoundary(
      base,
      okAfter,
      allowed,
      new Set(["src/test/java/com/example/FrozenTest.java"]),
    ).changedFiles,
    allowed,
  );

  const added: WorkspaceSnapshot = new Map(okAfter);
  added.set("src/main/java/com/example/Extra.java", {
    type: "file",
    mode: 0o100644,
    digest: "x",
    bytes: Buffer.from("x"),
  });
  assert.throws(() => verifySnapshotBoundary(base, added, allowed));

  const deleted: WorkspaceSnapshot = new Map(okAfter);
  deleted.delete("src/test/java/com/example/ShippingTest.java");
  assert.throws(() => verifySnapshotBoundary(base, deleted, allowed));

  const testEdited: WorkspaceSnapshot = new Map(okAfter);
  testEdited.set("src/test/java/com/example/ShippingTest.java", {
    type: "file",
    mode: 0o100644,
    digest: "t2",
    bytes: Buffer.from("weakened"),
  });
  assert.throws(() => verifySnapshotBoundary(base, testEdited, allowed));

  const modeChanged: WorkspaceSnapshot = new Map(okAfter);
  modeChanged.set("src/main/java/com/example/ShippingService.java", {
    type: "file",
    mode: 0o100755,
    digest: "d2",
    bytes: Buffer.from("new"),
  });
  assert.throws(() => verifySnapshotBoundary(base, modeChanged, allowed));

  const symlinked: WorkspaceSnapshot = new Map(okAfter);
  symlinked.set("src/main/java/com/example/ShippingService.java", {
    type: "symlink",
    mode: 0o120777,
    digest: "/etc/passwd",
  });
  assert.throws(() => verifySnapshotBoundary(base, symlinked, allowed));
});
