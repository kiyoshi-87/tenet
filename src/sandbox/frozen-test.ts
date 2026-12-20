import { createHash } from "node:crypto";

import type { FrozenTest } from "../contracts/index.js";
export type { FrozenTest } from "../contracts/index.js";

/** Capture independent bytes for later execution on both revisions. */
export function freezeTest(path: string, bytes: Uint8Array): FrozenTest {
  const copy = Buffer.from(bytes);
  return {
    path,
    sha256: createHash("sha256").update(copy).digest("hex"),
    contentBase64: copy.toString("base64"),
  };
}

/** Reject corrupt or non-canonical artifacts instead of executing changed test bytes. */
export function restoreFrozenTest(test: FrozenTest): Buffer {
  const bytes = Buffer.from(test.contentBase64, "base64");
  if (
    bytes.toString("base64") !== test.contentBase64 ||
    createHash("sha256").update(bytes).digest("hex") !== test.sha256
  ) {
    throw new Error(`Frozen test integrity check failed: ${test.path}`);
  }
  return bytes;
}
