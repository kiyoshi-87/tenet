import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const SHA1_HEX_PATTERN = /^[a-f0-9]{40}$/;
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
export const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface GuardedFileLock {
  ownsLock(): boolean;
  requireLock(): void;
  release(): void;
}

/**
 * Acquire a non-reclaiming directory lock backed by an unlinked-never guard inode
 * with flock plus a tagged legacy lock file.
 */
export function acquireGuardedFileLock(options: {
  directory: string;
  lockName: string;
  guardName: string;
  tag: string;
  label: string;
}): GuardedFileLock {
  const { directory, tag, label } = options;
  const lockPath = join(directory, options.lockName);
  const guardPath = join(directory, options.guardName);
  let guard: number | undefined;
  let fd: number | undefined;
  try {
    guard = openSync(guardPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    if (!isSameRegularFile(guard, guardPath)) {
      throw new Error(`${label} guard ownership uncertain`);
    }
    acquireFlock(guard, `${label} locked or guard unavailable; manual reconciliation required`);
    if (!isSameRegularFile(guard, guardPath)) {
      throw new Error(`${label} guard ownership uncertain`);
    }
    fsyncSync(guard);
    syncDirectory(directory);
    if (existsSync(lockPath)) {
      const old = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (
          !isSameRegularFile(old, lockPath) ||
          fstatSync(old).size !== Buffer.byteLength(tag) ||
          readFileSync(old, "utf8") !== tag
        ) {
          throw new Error(`${label} locked; manual reconciliation required`);
        }
        unlinkSync(lockPath);
      } finally {
        closeSync(old);
      }
    }
    fd = openSync(lockPath, "wx", 0o600);
    writeFileSync(fd, tag);
    fsyncSync(fd);
    syncDirectory(directory);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (guard !== undefined) closeSync(guard);
    throw error;
  }
  const lockFd = fd;
  const guardFd = guard;
  const ownsLock = () => {
    try {
      return isSameRegularFile(lockFd, lockPath) && isSameRegularFile(guardFd, guardPath);
    } catch {
      return false;
    }
  };
  return {
    ownsLock,
    requireLock() {
      if (!ownsLock()) {
        throw new Error(`${label} lock ownership lost; manual reconciliation required`);
      }
    },
    release() {
      try {
        if (ownsLock()) unlinkSync(lockPath);
      } finally {
        closeSync(lockFd);
        closeSync(guardFd);
      }
    },
  };
}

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
