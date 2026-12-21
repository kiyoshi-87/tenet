import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { executeCommand } from "./maven-runner.js";
import type { CommandExecutor } from "../contracts/index.js";
import { snapshotWorkspace } from "../sandbox/workspace-snapshot.js";
import { FIXTURE_IMAGE, MAVEN_LIMITS } from "../config.js";
export { FIXTURE_IMAGE } from "../config.js";
const files: Record<string, string> = {
  "pom.xml": "69addfa9bb85bd2cd2574d69b92279ef81bd48ba10ca5918d25f9dc58fc562bf",
  "src/main/java/example/Shipping.java":
    "20486446cec71deb9db99acb68ebe3ac3ba1af01242fea99b9117b618c152b2d",
  "src/test/java/example/ShippingTest.java":
    "5fa7b3b9e7be047dd7433aef98021a668add9573b3f3dd207f26ce722c10d875",
};
const directories = [
  "",
  "src",
  "src/main",
  "src/main/java",
  "src/main/java/example",
  "src/test",
  "src/test/java",
  "src/test/java/example",
];

/**
 * Prewarm a dedicated cache using only a verified copy of the checked-in fixture.
 * This requires network access and does not enforce registry-only egress.
 */
export async function prepareFixtureCache(
  fixture: string,
  dataDirectory: string,
  execute: CommandExecutor = executeCommand,
): Promise<{ volume: string; snapshotDirectory: string }> {
  const snapshot = snapshotWorkspace(realpathSync(fixture));
  const allowed = new Set([...directories, ...Object.keys(files)]);
  if (
    snapshot.size !== allowed.size ||
    [...snapshot.keys()].some((path) => !allowed.has(path))
  )
    throw new Error("Unexpected fixture entries");
  for (const directory of directories)
    if (snapshot.get(directory)?.type !== "directory")
      throw new Error("Invalid fixture directory");
  for (const [path, digest] of Object.entries(files)) {
    const entry = snapshot.get(path);
    if (entry?.type !== "file" || entry.digest !== digest || !entry.bytes)
      throw new Error(`Untrusted fixture file: ${path}`);
  }
  const snapshotDirectory = mkdtempSync(
    join(realpathSync(dataDirectory), "tenet-cache-fixture-"),
  );
  const workspace = join(snapshotDirectory, "workspace");
  mkdirSync(workspace, { mode: 0o755 });
  for (const path of Object.keys(files)) {
    const destination = join(workspace, path);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
    writeFileSync(destination, snapshot.get(path)!.bytes!, {
      mode: 0o644,
      flag: "wx",
    });
  }
  const volume = `tenet-fixture-${randomUUID()}`;
  // Record the intended volume before the first Docker side effect for manual recovery.
  writeFileSync(
    join(snapshotDirectory, "cache-intent.json"),
    JSON.stringify({ volume, image: FIXTURE_IMAGE }),
    { mode: 0o600, flag: "wx" },
  );
  const created = await execute("docker", ["volume", "create", volume], MAVEN_LIMITS.dockerTimeoutMs);
  if (
    created.code !== 0 ||
    created.timedOut ||
    created.stdout.trim() !== volume
  )
    throw new Error("Cache volume creation could not be verified");
  try {
    const common = [
      "run",
      "--rm",
      "--pull=never",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      `--pids-limit=${MAVEN_LIMITS.pids}`,
      `--memory=${MAVEN_LIMITS.fixtureMemory}`,
      `--cpus=${MAVEN_LIMITS.cpus}`,
    ];
    const init = await execute(
      "docker",
      [
        ...common,
        "--network=none",
        "--user=0:0",
        "--mount",
        `type=volume,source=${volume},target=/cache`,
        "--entrypoint",
        "chmod",
        FIXTURE_IMAGE,
        "0777",
        "/cache",
      ],
      MAVEN_LIMITS.fixtureInitTimeoutMs,
    );
    if (init.code !== 0 || init.timedOut)
      throw new Error("Cache initialization failed");
    const warm = await execute(
      "docker",
      [
        ...common,
        "--user=65534:65534",
        "--tmpfs",
        `/tmp:rw,nosuid,nodev,noexec,size=${MAVEN_LIMITS.fixtureTmpfs}`,
        "--mount",
        `type=bind,source=${workspace},target=/workspace,readonly`,
        "--mount",
        `type=volume,source=${volume},target=/cache`,
        "--workdir",
        "/workspace",
        "--entrypoint",
        "/usr/bin/timeout",
        FIXTURE_IMAGE,
        "--signal=TERM",
        `--kill-after=${MAVEN_LIMITS.fixtureKillAfter}`,
        MAVEN_LIMITS.fixtureWarmDeadline,
        "mvn",
        "--batch-mode",
        "-Dmaven.repo.local=/cache",
        "-Dtenet.output.directory=/tmp/tenet-fixture-build",
        "test",
      ],
      MAVEN_LIMITS.fixtureWarmTimeoutMs,
    );
    if (warm.code !== 0 || warm.timedOut)
      throw new Error("Fixture cache preparation failed");
    return { volume, snapshotDirectory };
  } catch (error) {
    const removed = await execute("docker", ["volume", "rm", volume], MAVEN_LIMITS.dockerTimeoutMs);
    if (removed.code !== 0 || removed.timedOut)
      throw new Error(
        `Cache preparation failed and volume cleanup could not be verified: ${volume}`,
      );
    throw error;
  }
}
