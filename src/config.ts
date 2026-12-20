export const FIXTURE_IMAGE = "maven@sha256:f58d59b6273e785ac0a4477f6e9b5ba1d7731c75b906c0f7b34076f1851318cc";

export const MAVEN_LIMITS = {
  pids: 128,
  cpus: 1,
  runnerMemory: "512m",
  runnerTmpfs: "128m",
  maxTimeoutMs: 3_600_000,
  dockerTimeoutMs: 10_000,
  fixtureMemory: "768m",
  fixtureTmpfs: "256m",
  fixtureInitTimeoutMs: 30_000,
  fixtureWarmTimeoutMs: 600_000,
  fixtureWarmDeadline: "590s",
  fixtureKillAfter: "5s",
} as const;

export const WORKER_LIMITS = {
  outputBufferBytes: 1024 * 1024,
  minTimeoutMs: 1000,
  maxTimeoutMs: 120_000,
  timeoutGraceMs: 5000,
  promptBytes: 65_536,
  outputFileBytes: 131_072,
  contentBytes: 65_536,
  maxModelRequests: 4,
} as const;

export const SNAPSHOT_LIMITS = {
  entries: 10_000,
  fileBytes: 8 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
} as const;
