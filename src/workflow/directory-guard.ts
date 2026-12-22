import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireFlock, isSameRegularFile, syncDirectory } from "../storage/fs.js";

const tag = "tenet-investigation-guarded-lock-v1\n";

/** Linux single-host guard; retain the legacy directory to exclude older workers. */
export function acquireDirectoryGuard(directory: string): { assertOwned(): void; release(): void } {
  const lock = `${directory}.tenet-lock`;
  const guardPath = `${directory}.tenet-guard`;
  const parent = dirname(lock);
  const guard = openSync(guardPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  let ownedLock = false;
  let lockDevice = 0, lockInode = 0;
  const assertGuard = () => {
    if (!isSameRegularFile(guard, guardPath)) throw new Error("Investigation guard ownership uncertain");
  };
  const assertLock = () => {
    assertGuard();
    const current = lstatSync(lock);
    if (!current.isDirectory() || current.dev !== lockDevice || current.ino !== lockInode) throw new Error("Investigation lock ownership uncertain");
  };
  // A tag proves this directory was created by a guard-aware worker. An empty
  // legacy lock could still belong to an old live process and is never removed.
  const discardTaggedLock = () => {
    const stat = lstatSync(lock);
    if (!stat.isDirectory() || readdirSync(lock).length !== 1) throw new Error("Investigation directory is locked; legacy or uncertain lock requires reconciliation");
    const marker = join(lock, "guarded");
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!isSameRegularFile(fd, marker) || fstatSync(fd).size !== Buffer.byteLength(tag) || readFileSync(fd, "utf8") !== tag) throw new Error("Investigation directory is locked; uncertain lock requires reconciliation");
      const current = lstatSync(lock);
      if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("Investigation lock ownership uncertain");
      assertGuard();
      // Rename before removing the marker, so a crash never leaves an untagged
      // stale lock at the well-known legacy path.
      const retired = `${lock}.retired-${randomUUID()}`;
      renameSync(lock, retired);
      syncDirectory(parent);
      unlinkSync(join(retired, "guarded"));
      rmdirSync(retired);
    } finally { closeSync(fd); }
  };
  try {
    assertGuard();
    acquireFlock(guard, "Investigation directory is locked or guard unavailable");
    assertGuard();
    fsyncSync(guard);
    syncDirectory(parent);
    if (existsSync(lock)) discardTaggedLock();
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Investigation directory is locked"); throw error; }
    const stat = lstatSync(lock);
    lockDevice = stat.dev; lockInode = stat.ino;
    const fd = openSync(join(lock, "guarded"), "wx", 0o600);
    try { writeFileSync(fd, tag); fsyncSync(fd); } finally { closeSync(fd); }
    syncDirectory(lock);
    syncDirectory(parent);
    ownedLock = true;
    assertLock();
  } catch (error) {
    // An incomplete tag is intentionally left for manual reconciliation.
    closeSync(guard);
    throw error;
  }
  return {
    assertOwned: assertLock,
    release() {
      try { if (ownedLock) { assertLock(); discardTaggedLock(); ownedLock = false; } }
      finally { closeSync(guard); }
    },
  };
}
