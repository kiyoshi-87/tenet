import {
  closeSync,
  fstatSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { openReadNoFollow } from "../storage/fs.js";
import { SNAPSHOT_LIMITS } from "../config.js";
import { freezeTest } from "./frozen-test.js";
import { validateTestEdits } from "./test-edit-policy.js";
import { compareWorkspaceNames } from "./string-order.js";
import type { FrozenTest, WorkspaceChange } from "../contracts/index.js";

type Entry = {
  type: "file" | "directory" | "symlink";
  mode: number;
  digest: string;
  bytes?: Buffer;
};
export type WorkspaceSnapshot = Map<string, Entry>;

/** Capture all entries, including ignored files. The worker and its children must already be stopped. */
export function snapshotWorkspace(root: string): WorkspaceSnapshot {
  const snapshot: WorkspaceSnapshot = new Map();
  let totalBytes = 0;
  const visit = (relative: string): void => {
    const full = relative ? join(root, relative) : root;
    const info = lstatSync(full);
    if (relative && snapshot.size >= SNAPSHOT_LIMITS.entries)
      throw new Error("Workspace entry limit exceeded");
    if (info.isDirectory()) {
      snapshot.set(relative, {
        type: "directory",
        mode: info.mode,
        digest: "",
      });
      for (const child of readdirSync(full).sort(compareWorkspaceNames))
        visit(relative ? `${relative}/${child}` : child);
    } else if (info.isSymbolicLink()) {
      snapshot.set(relative, {
        type: "symlink",
        mode: info.mode,
        digest: readlinkSync(full),
      });
    } else if (info.isFile()) {
      if (
        info.nlink !== 1 ||
        info.size > SNAPSHOT_LIMITS.fileBytes ||
        (totalBytes += info.size) > SNAPSHOT_LIMITS.totalBytes
      ) {
        throw new Error(`Unsafe or oversized workspace file: ${relative}`);
      }
      const fd = openReadNoFollow(full);
      try {
        const opened = fstatSync(fd);
        if (
          !opened.isFile() ||
          opened.ino !== info.ino ||
          opened.dev !== info.dev ||
          opened.nlink !== 1
        )
          throw new Error(`Workspace changed while reading: ${relative}`);
        const bytes = readFileSync(fd);
        if (bytes.length !== info.size)
          throw new Error(`Workspace changed while reading: ${relative}`);
        snapshot.set(relative, {
          type: "file",
          mode: info.mode,
          digest: createHash("sha256").update(bytes).digest("hex"),
          bytes,
        });
      } finally {
        closeSync(fd);
      }
    } else {
      throw new Error(`Unsupported workspace entry: ${relative}`);
    }
  };
  visit("");
  return snapshot;
}

/** Reject any change except new Java tests, then freeze exactly the bytes that were inspected. */
export function captureGeneratedTests(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
): FrozenTest[] {
  const changes: WorkspaceChange[] = [];
  const newDirectories: string[] = [];
  for (const [path, old] of before) {
    const current = after.get(path);
    if (
      !current ||
      current.type !== old.type ||
      current.mode !== old.mode ||
      current.digest !== old.digest
    ) {
      throw new Error(`Existing workspace entry changed: ${path}`);
    }
  }
  for (const [path, entry] of after) {
    if (before.has(path)) continue;
    if (entry.type === "directory") newDirectories.push(path);
    else
      changes.push({
        path,
        kind: "added",
        fileType: entry.type === "file" ? "regular" : "symlink",
      });
  }
  const paths = validateTestEdits(changes, new Set(before.keys()));
  for (const directory of newDirectories) {
    if (!paths.some((path) => path.startsWith(`${directory}/`)))
      throw new Error(`Unexpected new directory: ${directory}`);
  }
  return paths.map((path) => {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (after.get(parts.slice(0, i).join("/"))?.type !== "directory")
        throw new Error(`Unsafe test directory: ${path}`);
    }
    const bytes = after.get(path)?.bytes;
    if (!bytes) throw new Error(`Missing test bytes: ${path}`);
    return freezeTest(path, bytes);
  });
}
