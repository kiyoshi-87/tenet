import { strict as assert } from "node:assert";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { functionModel } from "@future-agi/omega-core/testing";
import { freezeTest } from "../src/sandbox/frozen-test.js";
import { readWorkerOutputFile } from "../src/sandbox/tirion-worker.js";
import {
  buildRepairPrompt,
  proposeRepairWithTirion,
  type RepairPromptInput,
} from "../src/repair/worker.js";
import { reviewRepair, type RepairReviewInput } from "../src/repair/reviewer.js";

const allowedPath = "src/main/java/com/example/ShippingService.java";
const frozenTest = freezeTest(
  "src/test/java/com/example/ShippingRegressionTest.java",
  Buffer.from("class ShippingRegressionTest {}\n", "utf8"),
);

function setupWorker() {
  const root = mkdtempSync(join(tmpdir(), "tenet-repair-worker-"));
  const binary = join(root, "tirion");
  const accountFile = join(root, "TIRION_CREDENTIAL_0123456789ABCDEF0123456789ABCDEF.json");
  writeFileSync(binary, "test binary");
  writeFileSync(accountFile, "not a real credential");
  const promptInput: RepairPromptInput = {
    repository: "acme/orders",
    prTitle: "Refactor shipping",
    prBody: "Orders of exactly 500 qualify for free shipping.",
    intentQuotes: [
      {
        evidenceRef: "pr:body",
        quote: "Orders of exactly 500 qualify for free shipping.",
        relevance: "Defines boundary behavior",
      },
    ],
    rootCause: "Used > 500 instead of >= 500",
    failureSummary: "ShippingRegressionTest.freeAt500: expected true",
    frozenTest,
    allowedFiles: [
      {
        path: allowedPath,
        content: "class ShippingService { boolean free(int t) { return t > 500; } }\n",
      },
    ],
    attempt: 2,
    maxAttempts: 2,
    previousFeedback: "Attempt 1 still failed existing suite: null handling broken",
  };
  return {
    root,
    options: {
      binary,
      accountFile,
      profile: "chatgpt",
      model: "gpt-6.1-terra",
      evidenceRoot: root,
      timeoutMs: 30_000,
      promptInput,
      allowedFiles: [allowedPath],
      existingPaths: new Set([allowedPath]),
    },
  };
}

test("Tirion repair worker uses hardened namespace, scoped prompt, and validates edits", async () => {
  const { root, options } = setupWorker();
  try {
    const prompt = buildRepairPrompt(options.promptInput);
    assert.ok(prompt.includes("Orders of exactly 500 qualify for free shipping."));
    assert.ok(prompt.includes(frozenTest.sha256));
    assert.ok(prompt.includes(allowedPath));
    assert.ok(prompt.includes("Attempt 1 still failed existing suite"));
    assert.ok(prompt.includes("Do not modify or weaken any test"));

    const result = await proposeRepairWithTirion(options, async (args) => {
      assert.ok(args.includes("--unshare-all"));
      assert.ok(args.includes("--as-pid-1"));
      assert.ok(args.includes("--clearenv"));
      assert.ok(args.includes("--no-subagents"));
      assert.equal(args[args.indexOf("--deny-tool") + 1], "*");
      assert.equal(args[args.indexOf("--max-model-requests") + 1], "4");
      assert.ok(!args.some((arg) => arg.includes("GITHUB_TOKEN")));
      const config = args[args.indexOf("/tirion/config/user-settings.toml") - 1]!;
      assert.match(readFileSync(config, "utf8"), /enabled = false/);
      const work = args[args.indexOf("/work") - 1]!;
      writeFileSync(
        join(work, "result.json"),
        JSON.stringify({
          summary: "Restore >= 500 free-shipping threshold",
          edits: [
            {
              path: allowedPath,
              content: "class ShippingService { boolean free(int t) { return t >= 500; } }\n",
            },
          ],
        }),
      );
      return { stdout: "", stderr: "ok" };
    });
    assert.equal(result.summary, "Restore >= 500 free-shipping threshold");
    assert.equal(result.edits.length, 1);
    assert.equal(result.edits[0]?.path, allowedPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Tirion repair worker rejects out-of-scope edits, test edits, and malformed output", async () => {
  const { root, options } = setupWorker();
  try {
    for (const badPayload of [
      {
        summary: "bad scope",
        edits: [{ path: "src/main/java/com/example/Other.java", content: "x" }],
      },
      {
        summary: "bad test",
        edits: [{ path: frozenTest.path, content: "weakened" }],
      },
      {
        summary: "",
        edits: [{ path: allowedPath, content: "x" }],
      },
      {
        summary: "extra key",
        edits: [{ path: allowedPath, content: "x" }],
        extra: true,
      },
      {
        summary: "empty edits",
        edits: [],
      },
    ]) {
      await assert.rejects(
        proposeRepairWithTirion(options, async (args) => {
          const work = args[args.indexOf("/work") - 1]!;
          writeFileSync(join(work, "result.json"), JSON.stringify(badPayload));
          return { stdout: "", stderr: "" };
        }),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const reviewInput: RepairReviewInput = {
  repository: "acme/orders",
  prTitle: "Refactor shipping",
  intentQuotes: [
    {
      evidenceRef: "pr:body",
      quote: "Orders of exactly 500 qualify for free shipping.",
      relevance: "Explicit boundary intent",
    },
  ],
  rootCause: "Used > 500 instead of >= 500",
  failureSignature: "a".repeat(64),
  failureSummary: "ShippingRegressionTest.freeAt500 failed",
  allowedFiles: [allowedPath],
  touchedFiles: [allowedPath],
  patch: `diff --git a/${allowedPath} b/${allowedPath}\n--- a/${allowedPath}\n+++ b/${allowedPath}\n@@ -1 +1 @@\n-old\n+new\n`,
  frozenTestPath: frozenTest.path,
  frozenTestSha256: frozenTest.sha256,
  threeWayProof: {
    base: "passed",
    originalCandidate: "test_failure",
    repairedCandidate: "passed",
    signatureMatched: true,
  },
  existingSuite: {
    passed: true,
    reportCount: 1,
    testCount: 3,
    failureCount: 0,
    errorCount: 0,
    skippedCount: 0,
  },
  attempt: 1,
};

test("Omega reviewer returns validated advisory assessment, strips fences, redacts secrets, and logs usage", async () => {
  const usage: Array<{ status: string; estimatedCostUsd: null }> = [];
  const secretToken = "ghp_" + "Z".repeat(36);
  const provider = functionModel({
    id: "reviewer-test",
    respond: () =>
      "```json\n" +
      JSON.stringify({
        recommendation: "approve",
        rationale: `Patch matches intent; leaked=${secretToken}`,
        scopeConcerns: [],
        evidenceAssessment: "All three proof steps align.",
        confidence: 0.92,
      }) +
      "\n```",
  });

  const assessment = await reviewRepair(reviewInput, provider, (entry) => usage.push(entry));
  assert.equal(assessment.recommendation, "approve");
  assert.equal(assessment.confidence, 0.92);
  assert.ok(!assessment.rationale.includes(secretToken));
  assert.ok(assessment.rationale.includes("[REDACTED]"));
  assert.equal(usage.length, 1);
  assert.equal(usage[0]?.status, "completed");
  assert.equal(usage[0]?.estimatedCostUsd, null);
});

test("Omega reviewer rejects invalid JSON, bad recommendation, and empty reasoning output", async () => {
  await assert.rejects(
    reviewRepair(reviewInput, functionModel({ id: "bad", respond: () => "not json" })),
    /Invalid reviewer JSON/,
  );
  await assert.rejects(
    reviewRepair(
      reviewInput,
      functionModel({
        id: "bad-rec",
        respond: () =>
          JSON.stringify({
            recommendation: "maybe",
            rationale: "unsure",
            scopeConcerns: [],
            evidenceAssessment: "incomplete",
            confidence: 0.5,
          }),
      }),
    ),
    /Invalid reviewer assessment/,
  );
  await assert.rejects(
    reviewRepair(
      reviewInput,
      functionModel({
        id: "empty-reasoning",
        respond: () => ({
          content: "",
          usage: { inputTokens: 10, outputTokens: 0, totalTokens: 500, reasoningTokens: 490 },
        }),
      }),
    ),
    /no assessment text after reasoning/,
  );
});

test("buildRepairPrompt redacts env secrets in prose fields and fails safely on secrets in source", async () => {
  const envSecret = "tenet-env-secret-value-987654";
  const prev = process.env.TENET_REPAIR_API_KEY;
  process.env.TENET_REPAIR_API_KEY = envSecret;
  const { root, options } = setupWorker();
  try {
    const prompt = buildRepairPrompt({
      ...options.promptInput,
      repository: `acme/orders-${envSecret}`,
      prTitle: `Title ${envSecret}`,
      prBody: `Body ${envSecret}`,
      intentQuotes: [
        {
          evidenceRef: `ref:${envSecret}`,
          quote: `Quote ${envSecret}`,
          relevance: `Relevance ${envSecret}`,
        },
      ],
      rootCause: `Cause ${envSecret}`,
      failureSummary: `Summary ${envSecret}`,
      previousFeedback: `Feedback ${envSecret}`,
    });
    assert.ok(!prompt.includes(envSecret));
    assert.ok(prompt.includes("[REDACTED]"));

    assert.throws(
      () =>
        buildRepairPrompt({
          ...options.promptInput,
          allowedFiles: [
            { path: allowedPath, content: `class ShippingService { String k = "${envSecret}"; }\n` },
          ],
        }),
      /potential secret material/,
    );

    const secretFrozen = freezeTest(
      frozenTest.path,
      Buffer.from(`class ShippingRegressionTest { String k = "${envSecret}"; }\n`, "utf8"),
    );
    assert.throws(
      () => buildRepairPrompt({ ...options.promptInput, frozenTest: secretFrozen }),
      /potential secret material/,
    );

    const workerResult = await proposeRepairWithTirion(options, async (args) => {
      const work = args[args.indexOf("/work") - 1]!;
      writeFileSync(
        join(work, "result.json"),
        JSON.stringify({
          summary: `Fixed with ${envSecret}`,
          edits: [
            {
              path: allowedPath,
              content: "class ShippingService { boolean free(int t) { return t >= 500; } }\n",
            },
          ],
        }),
      );
      return { stdout: "", stderr: `log ${envSecret}` };
    });
    assert.ok(!workerResult.summary.includes(envSecret));
    assert.ok(!workerResult.stderr.includes(envSecret));
  } finally {
    if (prev === undefined) delete process.env.TENET_REPAIR_API_KEY;
    else process.env.TENET_REPAIR_API_KEY = prev;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Omega reviewer redacts env secrets in outgoing payload and returned assessment", async () => {
  const envSecret = "reviewer-env-secret-value-54321";
  const prev = process.env.TENET_REVIEWER_TOKEN;
  process.env.TENET_REVIEWER_TOKEN = envSecret;
  let seenPrompt = "";
  try {
    const provider = functionModel({
      id: "reviewer-env-secret",
      respond: (req) => {
        seenPrompt = JSON.stringify(req);
        return JSON.stringify({
          recommendation: "approve",
          rationale: `ok ${envSecret}`,
          scopeConcerns: [`concern ${envSecret}`],
          evidenceAssessment: `evidence ${envSecret}`,
          confidence: 0.9,
        });
      },
    });
    const assessment = await reviewRepair(
      {
        ...reviewInput,
        prTitle: `PR ${envSecret}`,
        rootCause: `Root ${envSecret}`,
        patch: `${reviewInput.patch}+// ${envSecret}\n`,
      },
      provider,
    );
    assert.ok(!seenPrompt.includes(envSecret));
    assert.ok(!assessment.rationale.includes(envSecret));
    assert.ok(!assessment.scopeConcerns[0]?.includes(envSecret));
    assert.ok(!assessment.evidenceAssessment.includes(envSecret));
  } finally {
    if (prev === undefined) delete process.env.TENET_REVIEWER_TOKEN;
    else process.env.TENET_REVIEWER_TOKEN = prev;
  }
});

test("readWorkerOutputFile rejects symlinks and hardlinks safely", () => {
  const root = mkdtempSync(join(tmpdir(), "tenet-worker-out-"));
  try {
    const target = join(root, "target.json");
    writeFileSync(target, JSON.stringify({ ok: true }));

    symlinkSync(target, join(root, "result.json"));
    assert.throws(() => readWorkerOutputFile(root));

    rmSync(join(root, "result.json"));
    linkSync(target, join(root, "result.json"));
    assert.throws(() => readWorkerOutputFile(root), /Invalid worker output file/);

    rmSync(join(root, "result.json"));
    writeFileSync(join(root, "result.json"), JSON.stringify({ ok: true }));
    assert.deepEqual(readWorkerOutputFile(root), { ok: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
