import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";

import type { PinnedRevisions, PreparedRevisions } from "../contracts/index.js";
export type { PinnedRevisions, PreparedRevisions } from "../contracts/index.js";

export class RevisionPreparationError extends Error {
  constructor(
    readonly kind: "merge_conflict" | "git_failure",
    readonly directory: string,
    detail: string,
  ) {
    super(
      `Revision preparation ${kind}; retained workspaces at ${directory}: ${detail}`,
    );
    this.name = "RevisionPreparationError";
  }
}

// The private parent created by mkdtemp remains mode 0700. The container runs
// as an unprivileged UID and needs write access only inside these disposable copies.
function makeContainerWritable(path: string): void {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink()) return;
  if (entry.isDirectory()) {
    chmodSync(path, (entry.mode & 0o777) | 0o007);
    for (const child of readdirSync(path))
      makeContainerWritable(join(path, child));
  } else if (entry.isFile()) {
    if (entry.nlink !== 1)
      throw new Error(`Hard-linked workspace file: ${path}`);
    chmodSync(path, (entry.mode & 0o777) | 0o006);
  } else {
    throw new Error(`Unsupported workspace entry: ${path}`);
  }
}

/** Prepare only local, trusted repositories; never fetch or run repository build code here. */
export function prepareRevisions(input: PinnedRevisions): PreparedRevisions {
  for (const sha of [input.baseSha, input.headSha]) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))
      throw new Error("Revisions must be full lowercase commit IDs");
  }
  const repository = realpathSync(input.repository);
  const directory = mkdtempSync(
    join(realpathSync(input.dataDirectory), "tenet-revisions-"),
  );
  const base = join(directory, "base");
  const candidate = join(directory, "candidate");
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: directory,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  const git = (args: string[], cwd = directory): string =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.attributesFile=/dev/null",
        "-c",
        "user.name=Tenet",
        "-c",
        "user.email=tenet@invalid",
        ...args,
      ],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  try {
    for (const target of [base, candidate]) {
      git(["clone", "--no-local", "--no-checkout", "--", repository, target]);
      if (
        git(["cat-file", "-t", input.baseSha], target) !== "commit" ||
        git(["cat-file", "-t", input.headSha], target) !== "commit"
      ) {
        throw new Error("Pinned revisions must identify commit objects");
      }
      git(["checkout", "--detach", input.baseSha], target);
      if (git(["rev-parse", "HEAD"], target) !== input.baseSha)
        throw new Error("Base commit did not match");
    }
    // No commit is made: this workspace holds the result of integrating the pinned head.
    try {
      git(
        ["merge", "--no-commit", "--no-ff", "--no-edit", input.headSha],
        candidate,
      );
    } catch (error) {
      let conflicts = "";
      try {
        conflicts = git(["diff", "--name-only", "--diff-filter=U"], candidate);
      } catch {
        /* Preserve the original Git failure. */
      }
      if (conflicts)
        throw new RevisionPreparationError(
          "merge_conflict",
          directory,
          "Pinned revisions have unresolved conflicts",
        );
      throw error;
    }
    makeContainerWritable(base);
    makeContainerWritable(candidate);
    return {
      directory,
      base,
      candidate,
      baseSha: input.baseSha,
      headSha: input.headSha,
    };
  } catch (error) {
    if (error instanceof RevisionPreparationError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new RevisionPreparationError("git_failure", directory, detail);
  }
}
