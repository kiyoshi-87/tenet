import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { WorkspaceSnapshot } from "../src/sandbox/workspace-snapshot.js";
import { buildDeterministicPatch, validatePatchPaths } from "../src/repair/patch.js";

const filePath = "src/main/java/com/example/ShippingService.java";

function makePair(beforeText: string, afterText: string): {
  before: WorkspaceSnapshot;
  after: WorkspaceSnapshot;
} {
  const before: WorkspaceSnapshot = new Map([
    [
      filePath,
      { type: "file", mode: 0o100644, digest: "before", bytes: Buffer.from(beforeText, "utf8") },
    ],
  ]);
  const after: WorkspaceSnapshot = new Map([
    [
      filePath,
      { type: "file", mode: 0o100644, digest: "after", bytes: Buffer.from(afterText, "utf8") },
    ],
  ]);
  return { before, after };
}

test("generates deterministic canonical unified diff with stable SHA-256", () => {
  const oldCode = "class ShippingService {\n  boolean free(int total) { return total > 500; }\n}\n";
  const newCode = "class ShippingService {\n  boolean free(int total) { return total >= 500; }\n}\n";
  const first = makePair(oldCode, newCode);
  const second = makePair(oldCode, newCode);

  const p1 = buildDeterministicPatch({
    before: first.before,
    after: first.after,
    allowedFiles: [filePath],
    changedFiles: [filePath],
  });
  const p2 = buildDeterministicPatch({
    before: second.before,
    after: second.after,
    allowedFiles: [filePath],
    changedFiles: [filePath],
  });

  assert.equal(p1.patch, p2.patch);
  assert.equal(p1.sha256, p2.sha256);
  assert.match(p1.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(p1.touchedFiles, [filePath]);
  assert.ok(p1.patch.includes(`diff --git a/${filePath} b/${filePath}\n`));
  assert.ok(p1.patch.includes(`--- a/${filePath}\n`));
  assert.ok(p1.patch.includes(`+++ b/${filePath}\n`));
  assert.ok(p1.patch.includes("-  boolean free(int total) { return total > 500; }"));
  assert.ok(p1.patch.includes("+  boolean free(int total) { return total >= 500; }"));
  assert.ok(!p1.patch.includes("/tmp/"));
});

test("rejects out-of-scope, empty, binary, rename, mode-change, and test patches", () => {
  const allowed = [filePath];
  const validPatch = [
    `diff --git a/${filePath} b/${filePath}`,
    "index 1111111..2222222 100644",
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  assert.deepEqual(validatePatchPaths(validPatch, allowed), [filePath]);

  const invalidPatches = [
    "",
    validPatch.replaceAll(filePath, "src/main/java/com/example/Other.java"),
    validPatch.replaceAll(filePath, "src/test/java/com/example/ShippingTest.java"),
    validPatch.replace(`b/${filePath}`, "b/src/main/java/com/example/Other.java"),
    validPatch.replace("index 1111111..2222222 100644", "new file mode 100644"),
    validPatch.replace("index 1111111..2222222 100644", "deleted file mode 100644"),
    validPatch.replace("index 1111111..2222222 100644", "old mode 100644\nnew mode 100755"),
    validPatch.replace("index 1111111..2222222 100644", "rename from a\nrename to b"),
    validPatch.replace("index 1111111..2222222 100644", "index 1111111..2222222 120000"),
    `${validPatch}GIT binary patch\n`,
    `${validPatch}${validPatch}`,
    `diff --git "a/${filePath}" "b/${filePath}"\n--- "a/${filePath}"\n+++ "b/${filePath}"\n`,
  ];
  for (const patch of invalidPatches) {
    assert.throws(() => validatePatchPaths(patch, allowed), `expected patch to fail:\n${patch}`);
  }

  const unchanged = makePair("same\n", "same\n");
  assert.throws(() =>
    buildDeterministicPatch({
      before: unchanged.before,
      after: unchanged.after,
      allowedFiles: allowed,
      changedFiles: allowed,
    }),
  );

  const outOfScope = makePair("a\n", "b\n");
  assert.throws(() =>
    buildDeterministicPatch({
      before: outOfScope.before,
      after: outOfScope.after,
      allowedFiles: ["src/main/java/com/example/Other.java"],
      changedFiles: allowed,
    }),
  );
});
