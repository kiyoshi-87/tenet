import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compareWorkspaceNames } from "../sandbox/string-order.js";
import type { WorkspaceSnapshot } from "../sandbox/workspace-snapshot.js";
import { validateRepairPath } from "./policy.js";

export interface DeterministicPatch {
  patch: string;
  sha256: string;
  touchedFiles: string[];
}

function validateHeaderPath(raw: string, prefix: "a/" | "b/", allowed: ReadonlySet<string>): string {
  if (raw.startsWith('"') || !raw.startsWith(prefix)) {
    throw new Error(`Invalid patch header path: ${raw}`);
  }
  const rel = validateRepairPath(raw.slice(prefix.length));
  if (!allowed.has(rel)) {
    throw new Error(`Patch touches file outside allowlist: ${rel}`);
  }
  return rel;
}

/**
 * Independently parse every section header in a unified diff and verify that
 * every touched file is canonical, regular, modified in-place, and allowlisted.
 */
export function validatePatchPaths(patch: string, allowedFiles: readonly string[]): string[] {
  if (!patch || !patch.trim()) throw new Error("Repair patch is empty");
  const allowed = new Set(allowedFiles.map(validateRepairPath));
  const lines = patch.split("\n");
  const touched = new Set<string>();
  let currentFile: string | undefined;
  let sawMinus = false;
  let sawPlus = false;
  let sawHunk = false;
  let inHunk = false;

  const finalizeCurrent = (): void => {
    if (currentFile === undefined) return;
    if (!sawMinus || !sawPlus || !sawHunk) {
      throw new Error(`Incomplete patch section for ${currentFile}`);
    }
    currentFile = undefined;
    sawMinus = false;
    sawPlus = false;
    sawHunk = false;
    inHunk = false;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      finalizeCurrent();
      const rest = line.slice("diff --git ".length);
      const match = /^(\S+) (\S+)$/.exec(rest);
      if (!match || !match[1] || !match[2]) {
        throw new Error(`Malformed diff header: ${line}`);
      }
      const left = validateHeaderPath(match[1], "a/", allowed);
      const right = validateHeaderPath(match[2], "b/", allowed);
      if (left !== right) {
        throw new Error(`Patch header path mismatch: ${left} vs ${right}`);
      }
      if (touched.has(left)) {
        throw new Error(`Duplicate patch section for ${left}`);
      }
      touched.add(left);
      currentFile = left;
      continue;
    }
    if (inHunk && (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line === "\\ No newline at end of file")) {
      continue;
    }
    if (currentFile === undefined) {
      if (line === "") continue;
      throw new Error(`Unexpected content outside patch section: ${line}`);
    }
    if (
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ") ||
      line.startsWith("GIT binary patch") ||
      line.startsWith("Binary files ")
    ) {
      throw new Error(`Disallowed patch operation: ${line}`);
    }
    if (line.startsWith("index ")) {
      const modeMatch = /\s([0-7]{6})$/.exec(line);
      if (!modeMatch || modeMatch[1] === "120000") {
        throw new Error(`Disallowed patch file mode: ${line}`);
      }
      continue;
    }
    if (line.startsWith("--- ")) {
      if (sawMinus) throw new Error(`Duplicate --- header for ${currentFile}`);
      const target = validateHeaderPath(line.slice(4), "a/", allowed);
      if (target !== currentFile) throw new Error(`Mismatched --- header for ${currentFile}`);
      sawMinus = true;
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (sawPlus) throw new Error(`Duplicate +++ header for ${currentFile}`);
      const target = validateHeaderPath(line.slice(4), "b/", allowed);
      if (target !== currentFile) throw new Error(`Mismatched +++ header for ${currentFile}`);
      sawPlus = true;
      continue;
    }
    if (line.startsWith("@@ ")) {
      sawHunk = true;
      inHunk = true;
      continue;
    }
    if (line === "" && sawHunk) {
      inHunk = false;
      continue;
    }
    throw new Error(`Unexpected patch line: ${line}`);
  }
  finalizeCurrent();
  if (touched.size === 0) throw new Error("Repair patch touched no files");
  return [...touched].sort(compareWorkspaceNames);
}

/**
 * Generate a deterministic unified patch strictly from verified in-memory
 * workspace snapshots using isolated `/usr/bin/git` (no host config/hooks/LFS/PATH).
 */
export function buildDeterministicPatch(options: {
  before: WorkspaceSnapshot;
  after: WorkspaceSnapshot;
  allowedFiles: readonly string[];
  changedFiles: readonly string[];
}): DeterministicPatch {
  const allowed = new Set(options.allowedFiles.map(validateRepairPath));
  const uniqueChanged = [...new Set(options.changedFiles.map(validateRepairPath))].sort(
    compareWorkspaceNames,
  );
  if (uniqueChanged.length === 0) {
    throw new Error("No changed files to build a repair patch");
  }
  const validatedPairs: Array<{ relPath: string; mode: number; before: Buffer; after: Buffer }> = [];
  for (const relPath of uniqueChanged) {
    if (!allowed.has(relPath)) {
      throw new Error(`Changed file is outside repair allowlist: ${relPath}`);
    }
    const oldEntry = options.before.get(relPath);
    const newEntry = options.after.get(relPath);
    if (!oldEntry || !newEntry || oldEntry.type !== "file" || newEntry.type !== "file") {
      throw new Error(`Repair patch requires regular existing file: ${relPath}`);
    }
    if (!oldEntry.bytes || !newEntry.bytes) {
      throw new Error(`Missing verified bytes for patch file: ${relPath}`);
    }
    if (oldEntry.bytes.equals(newEntry.bytes)) {
      throw new Error(`Repair patch file is unchanged: ${relPath}`);
    }
    validatedPairs.push({
      relPath,
      mode: oldEntry.mode & 0o777,
      before: oldEntry.bytes,
      after: newEntry.bytes,
    });
  }

  const staging = mkdtempSync(join(tmpdir(), "tenet-repair-patch-"));
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: staging,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  try {
    const sections: string[] = [];
    for (const pair of validatedPairs) {
      const { relPath } = pair;
      const leftFile = join(staging, "a", relPath);
      const rightFile = join(staging, "b", relPath);
      mkdirSync(dirname(leftFile), { recursive: true, mode: 0o700 });
      mkdirSync(dirname(rightFile), { recursive: true, mode: 0o700 });
      writeFileSync(leftFile, pair.before, { mode: pair.mode });
      writeFileSync(rightFile, pair.after, { mode: pair.mode });

      const result = spawnSync(
        "/usr/bin/git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.attributesFile=/dev/null",
          "-c",
          "core.quotepath=true",
          "diff",
          "--no-index",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-prefix",
          "--unified=3",
          "--",
          `a/${relPath}`,
          `b/${relPath}`,
        ],
        {
          cwd: staging,
          env,
          encoding: "utf8",
          timeout: 15_000,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      if (result.error) {
        throw new Error(`Isolated git diff failed: ${result.error.message}`);
      }
      if (result.status !== 1) {
        throw new Error(
          `Isolated git diff returned unexpected status ${result.status} for ${relPath}`,
        );
      }
      sections.push(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
    }
    const patch = sections.join("");
    const touchedFiles = validatePatchPaths(patch, options.allowedFiles);
    const sha256 = createHash("sha256").update(patch, "utf8").digest("hex");
    return { patch, sha256, touchedFiles };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
