import { posix } from "node:path";

import type { WorkspaceChange } from "../contracts/index.js";
import { compareWorkspaceNames } from "./string-order.js";
export type { WorkspaceChange } from "../contracts/index.js";

/**
 * Check a complete workspace change inventory before accepting generated tests.
 * This is a policy check, not a filesystem sandbox or a complete Git scanner.
 */
export function validateTestEdits(
  changes: readonly WorkspaceChange[],
  existingPaths: ReadonlySet<string>,
): string[] {
  if (changes.length === 0) throw new Error("No generated test files");
  const paths = new Set<string>();
  for (const change of changes) {
    const path = change.path;
    if (
      !path ||
      path.includes("\\") ||
      path.includes("\0") ||
      posix.isAbsolute(path) ||
      posix.normalize(path) !== path ||
      path
        .split("/")
        .some((part) => part === "." || part === ".." || part === "")
    ) {
      throw new Error(`Invalid workspace path: ${JSON.stringify(path)}`);
    }
    if (
      (change.kind !== "added" && change.kind !== "untracked") ||
      change.fileType !== "regular" ||
      !path.startsWith("src/test/java/") ||
      !path.endsWith(".java") ||
      existingPaths.has(path) ||
      paths.has(path)
    ) {
      throw new Error(`Disallowed test edit: ${path}`);
    }
    paths.add(path);
  }
  return [...paths].sort(compareWorkspaceNames);
}
