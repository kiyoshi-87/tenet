import { closeSync, constants, fsyncSync, lstatSync, openSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export function durableWrite(path: string, content: string): void {
  const temp = `${path}.tmp-${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const directory = openSync(join(path, ".."), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

/** Preserve the smoke workflow's existing temporary-file replacement semantics. */
export function replaceFile(path: string, content: string): void {
  writeFileSync(path + ".tmp", content);
  renameSync(path + ".tmp", path);
}

export function openReadNoFollow(path: string): number {
  return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
}

export function isDirectoryNoFollow(path: string): boolean {
  return lstatSync(path).isDirectory();
}
