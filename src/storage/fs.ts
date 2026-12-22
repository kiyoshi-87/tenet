import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export const SHA1_HEX_PATTERN = /^[a-f0-9]{40}$/;
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
export const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function isSameRegularFile(fd: number, path: string): boolean {
  const held = fstatSync(fd);
  const named = lstatSync(path);
  return named.isFile() && held.dev === named.dev && held.ino === named.ino && held.nlink === 1;
}

export function acquireFlock(fd: number, errorMessage: string): void {
  const acquired = spawnSync("/usr/bin/flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
  if (acquired.error || acquired.status !== 0) throw new Error(errorMessage);
}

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
  syncDirectory(join(path, ".."));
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
