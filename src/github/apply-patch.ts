import { validatePatchPaths } from "../repair/patch.js";
import { validateRepairPath } from "../repair/policy.js";

export interface DiffHunkLine {
  kind: " " | "-" | "+";
  text: string;
  noNewline: boolean;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffHunkLine[];
}

export interface FilePatchSection {
  path: string;
  hunks: DiffHunk[];
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const INDEX_MODE_PATTERN = /\s([0-7]{6})$/;
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

function parseHeaderCount(raw: string | undefined, label: string): number {
  if (raw === undefined) return 1;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid hunk ${label}`);
  }
  return value;
}

function finalizeHunk(path: string, hunk: DiffHunk): void {
  let oldSeen = 0;
  let newSeen = 0;
  for (const line of hunk.lines) {
    if (line.kind === " " || line.kind === "-") oldSeen++;
    if (line.kind === " " || line.kind === "+") newSeen++;
  }
  if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) {
    throw new Error(`Hunk line count mismatch for ${path}`);
  }
}

/**
 * Strictly parse a validated multi-file unified diff into per-file hunk sections.
 * Rejects any non-100644 file mode, malformed hunk header, count mismatch, or
 * unexpected trailing content. Pure TypeScript (no shell or git subprocess).
 */
export function parseUnifiedDiffSections(
  patchText: string,
  allowedFiles: readonly string[],
): Map<string, FilePatchSection> {
  const touchedFiles = validatePatchPaths(patchText, allowedFiles);
  const lines = patchText.split("\n");
  const sections = new Map<string, FilePatchSection>();
  let current: FilePatchSection | undefined;
  let currentHunk: DiffHunk | undefined;
  let oldRemaining = 0;
  let newRemaining = 0;
  let lastHunkLine: DiffHunkLine | undefined;

  const closeHunk = (): void => {
    if (!current || !currentHunk) return;
    finalizeHunk(current.path, currentHunk);
    current.hunks.push(currentHunk);
    currentHunk = undefined;
    oldRemaining = 0;
    newRemaining = 0;
    lastHunkLine = undefined;
  };

  const closeSection = (): void => {
    closeHunk();
    if (!current) return;
    if (current.hunks.length === 0) {
      throw new Error(`Patch section has no hunks for ${current.path}`);
    }
    sections.set(current.path, current);
    current = undefined;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      closeSection();
      const match = /^(\S+) (\S+)$/.exec(line.slice("diff --git ".length));
      if (!match || !match[1] || !match[2]) {
        throw new Error(`Malformed diff header: ${line}`);
      }
      const path = validateRepairPath(match[1].slice(2));
      if (sections.has(path)) {
        throw new Error(`Duplicate patch section for ${path}`);
      }
      current = { path, hunks: [] };
      continue;
    }

    if (currentHunk !== undefined) {
      if (line === NO_NEWLINE_MARKER) {
        if (!lastHunkLine || lastHunkLine.noNewline) {
          throw new Error(`Unexpected no-newline marker for ${current!.path}`);
        }
        lastHunkLine.noNewline = true;
        continue;
      }
      if (oldRemaining > 0 || newRemaining > 0) {
        const prefix = line[0];
        if (prefix === " ") {
          if (oldRemaining === 0 || newRemaining === 0) {
            throw new Error(`Unexpected context line in hunk for ${current!.path}`);
          }
          oldRemaining--;
          newRemaining--;
          lastHunkLine = { kind: " ", text: line.slice(1), noNewline: false };
          currentHunk.lines.push(lastHunkLine);
          continue;
        }
        if (prefix === "-") {
          if (oldRemaining === 0) {
            throw new Error(`Unexpected removed line in hunk for ${current!.path}`);
          }
          oldRemaining--;
          lastHunkLine = { kind: "-", text: line.slice(1), noNewline: false };
          currentHunk.lines.push(lastHunkLine);
          continue;
        }
        if (prefix === "+") {
          if (newRemaining === 0) {
            throw new Error(`Unexpected added line in hunk for ${current!.path}`);
          }
          newRemaining--;
          lastHunkLine = { kind: "+", text: line.slice(1), noNewline: false };
          currentHunk.lines.push(lastHunkLine);
          continue;
        }
        throw new Error(`Unexpected line inside hunk for ${current!.path}`);
      }
      closeHunk();
    }

    if (current === undefined) {
      if (line === "") continue;
      throw new Error(`Unexpected content outside patch section: ${line}`);
    }
    if (line.startsWith("index ")) {
      const modeMatch = INDEX_MODE_PATTERN.exec(line);
      if (!modeMatch || modeMatch[1] !== "100644") {
        throw new Error(`Disallowed patch file mode for ${current.path}: ${modeMatch?.[1] ?? "missing"}`);
      }
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      continue;
    }
    if (line.startsWith("@@ ")) {
      const match = HUNK_HEADER_PATTERN.exec(line);
      if (!match) {
        throw new Error(`Malformed hunk header for ${current.path}: ${line}`);
      }
      const oldStart = parseHeaderCount(match[1], "oldStart");
      const oldCount = parseHeaderCount(match[2], "oldCount");
      const newStart = parseHeaderCount(match[3], "newStart");
      const newCount = parseHeaderCount(match[4], "newCount");
      if (oldCount === 0 && newCount === 0) {
        throw new Error(`Empty hunk for ${current.path}`);
      }
      if (oldCount > 0 && oldStart < 1) {
        throw new Error(`Invalid hunk oldStart for ${current.path}`);
      }
      if (newCount > 0 && newStart < 1) {
        throw new Error(`Invalid hunk newStart for ${current.path}`);
      }
      currentHunk = { oldStart, oldCount, newStart, newCount, lines: [] };
      oldRemaining = oldCount;
      newRemaining = newCount;
      lastHunkLine = undefined;
      continue;
    }
    if (line === "") {
      continue;
    }
    throw new Error(`Unexpected patch line for ${current.path}: ${line}`);
  }
  closeSection();

  if (
    sections.size !== touchedFiles.length ||
    touchedFiles.some((file) => !sections.has(file))
  ) {
    throw new Error("Parsed patch sections do not match validated patch paths");
  }
  return sections;
}

function splitContentLines(content: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (content.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  if (content.endsWith("\n")) {
    return { lines: content.slice(0, -1).split("\n"), hasTrailingNewline: true };
  }
  return { lines: content.split("\n"), hasTrailingNewline: false };
}

/**
 * Deterministically apply a single file's parsed unified diff section to its exact
 * base file bytes, failing closed on any context mismatch, missing line, hunk
 * overlap, out-of-bounds offset, or trailing-newline mismatch.
 */
export function applyUnifiedDiff(baseBytes: Buffer, section: FilePatchSection): Buffer {
  if (!Buffer.isBuffer(baseBytes)) {
    throw new Error(`Invalid base file bytes for ${section.path}`);
  }
  if (section.hunks.length === 0) {
    throw new Error(`No hunks to apply for ${section.path}`);
  }
  const orig = splitContentLines(baseBytes.toString("utf8"));
  const output: string[] = [];
  let cursor = 0;
  let lastLineHadNewline = true;

  for (const hunk of section.hunks) {
    const oldIndex = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const expectedNewIndex = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    if (oldIndex < cursor) {
      throw new Error(`Overlapping or out-of-order hunk for ${section.path}`);
    }
    if (oldIndex + hunk.oldCount > orig.lines.length) {
      throw new Error(`Hunk exceeds base file length for ${section.path}`);
    }
    while (cursor < oldIndex) {
      output.push(orig.lines[cursor]!);
      lastLineHadNewline = cursor < orig.lines.length - 1 || orig.hasTrailingNewline;
      cursor++;
    }
    if (output.length !== expectedNewIndex) {
      throw new Error(`Hunk new-file offset mismatch for ${section.path}`);
    }
    for (const line of hunk.lines) {
      if (line.kind === " " || line.kind === "-") {
        if (cursor >= orig.lines.length || orig.lines[cursor] !== line.text) {
          throw new Error(`Hunk context/removal mismatch for ${section.path} at line ${cursor + 1}`);
        }
        const isLastOrigLine = cursor === orig.lines.length - 1;
        const origHasNewline = !isLastOrigLine || orig.hasTrailingNewline;
        if (line.noNewline) {
          if (!isLastOrigLine || origHasNewline) {
            throw new Error(`Unexpected no-newline marker on base line for ${section.path}`);
          }
        } else if (isLastOrigLine && !origHasNewline) {
          throw new Error(`Missing no-newline marker on base line for ${section.path}`);
        }
        cursor++;
      }
      if (line.kind === " " || line.kind === "+") {
        output.push(line.text);
        lastLineHadNewline = !line.noNewline;
      }
    }
  }

  while (cursor < orig.lines.length) {
    output.push(orig.lines[cursor]!);
    lastLineHadNewline = cursor < orig.lines.length - 1 || orig.hasTrailingNewline;
    cursor++;
  }

  if (output.length === 0) {
    return Buffer.alloc(0);
  }
  const result = lastLineHadNewline ? `${output.join("\n")}\n` : output.join("\n");
  return Buffer.from(result, "utf8");
}
