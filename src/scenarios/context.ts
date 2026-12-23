import { execFileSync } from "node:child_process";
import { posix } from "node:path";

const SHA1_PATTERN = /^[a-f0-9]{40}$/;
const MAX_SOURCE_FILES = 12;
const MAX_FILE_BYTES = 8 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024;
const MAX_CALLER_SCAN_FILES = 80;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_BIN = "/usr/bin/git";

export interface GenerationSourceFile {
  path: string;
  revision: "head" | "base";
  content: string;
}

export interface GenerationContext {
  existingTestPaths: string[];
  sourceFiles: GenerationSourceFile[];
}

interface TreeEntry {
  mode: string;
  type: string;
  path: string;
}

function listTree(repository: string, sha: string, prefix: string): TreeEntry[] {
  const output = execFileSync(
    GIT_BIN,
    ["-C", repository, "ls-tree", "-r", "-z", sha, "--", prefix],
    { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] },
  );
  const entries: TreeEntry[] = [];
  for (const raw of output.split("\0")) {
    if (!raw) continue;
    const tab = raw.indexOf("\t");
    if (tab < 0) continue;
    const header = raw.slice(0, tab).split(" ");
    const path = raw.slice(tab + 1);
    const mode = header[0] ?? "";
    const type = header[1] ?? "";
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    entries.push({ mode, type, path });
  }
  return entries;
}

function readBlob(repository: string, sha: string, path: string): string | undefined {
  try {
    const buffer = execFileSync(
      GIT_BIN,
      ["-C", repository, "show", `${sha}:${path}`],
      { maxBuffer: MAX_FILE_BYTES + 1, stdio: ["ignore", "pipe", "pipe"] },
    );
    if (buffer.byteLength > MAX_FILE_BYTES) return undefined;
    return buffer.toString("utf8");
  } catch {
    return undefined;
  }
}

function extractChangedJavaPaths(diff: string): string[] {
  const found = new Set<string>();
  for (const line of diff.split("\n")) {
    if (!line.startsWith("+++ b/") && !line.startsWith("--- a/")) continue;
    const path = line.slice(6).trim();
    if (
      !path ||
      path === "/dev/null" ||
      !path.endsWith(".java") ||
      path.includes("\\") ||
      path.includes("\0") ||
      posix.isAbsolute(path) ||
      posix.normalize(path) !== path
    ) {
      continue;
    }
    found.add(path);
  }
  return [...found];
}

function extractSimpleClassName(path: string): string | undefined {
  const base = posix.basename(path);
  if (!base.endsWith(".java")) return undefined;
  const name = base.slice(0, -".java".length);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : undefined;
}

function extractReferencedPaths(
  content: string,
  allMainPaths: ReadonlySet<string>,
  bySimpleName: ReadonlyMap<string, string[]>,
): string[] {
  const referenced = new Set<string>();
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("import ") || !line.endsWith(";")) continue;
    let target = line.slice("import ".length, -1).trim();
    if (target.startsWith("static ")) {
      target = target.slice("static ".length).trim();
      const lastDot = target.lastIndexOf(".");
      if (lastDot <= 0) continue;
      target = target.slice(0, lastDot);
    }
    if (target.endsWith(".*")) continue;
    const candidate = `src/main/java/${target.replaceAll(".", "/")}.java`;
    if (allMainPaths.has(candidate)) referenced.add(candidate);
  }
  for (const [name, paths] of bySimpleName) {
    if (paths.length !== 1 || name.length < 3) continue;
    if (new RegExp(`\\b${name}\\b`).test(content)) {
      const only = paths[0];
      if (only) referenced.add(only);
    }
  }
  return [...referenced];
}

/** Read bounded test paths and relevant Java source files from pinned commits without running repository code. */
export function readGenerationContext(
  repository: string,
  baseSha: string,
  headSha: string,
  diff: string,
): GenerationContext {
  if (!SHA1_PATTERN.test(baseSha) || !SHA1_PATTERN.test(headSha)) {
    throw new Error("Invalid commit SHA for generation context");
  }

  const existingTestSet = new Set<string>();
  for (const sha of [baseSha, headSha]) {
    for (const entry of listTree(repository, sha, "src/test/java")) {
      if (entry.path.endsWith(".java")) existingTestSet.add(entry.path);
    }
  }
  const existingTestPaths = [...existingTestSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const mainEntries = listTree(repository, headSha, "src/main/java").filter((entry) =>
    entry.path.endsWith(".java"),
  );
  const allMainPaths = new Set(mainEntries.map((entry) => entry.path));
  const bySimpleName = new Map<string, string[]>();
  for (const entry of mainEntries) {
    const simpleName = extractSimpleClassName(entry.path);
    if (!simpleName) continue;
    const list = bySimpleName.get(simpleName) ?? [];
    list.push(entry.path);
    bySimpleName.set(simpleName, list);
  }

  const sourceFiles: GenerationSourceFile[] = [];
  const addedPaths = new Set<string>();
  let totalBytes = 0;

  const tryAdd = (path: string, revision: "head" | "base", content: string | undefined): boolean => {
    if (!content || addedPaths.has(path) || sourceFiles.length >= MAX_SOURCE_FILES) return false;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_FILE_BYTES || totalBytes + bytes > MAX_TOTAL_BYTES) return false;
    addedPaths.add(path);
    totalBytes += bytes;
    sourceFiles.push({ path, revision, content });
    return true;
  };

  const changedMainPaths = extractChangedJavaPaths(diff).filter((path) => path.startsWith("src/main/java/"));
  const changedNames = new Set<string>();
  const seedContents: string[] = [];

  for (const path of changedMainPaths) {
    const simpleName = extractSimpleClassName(path);
    if (simpleName && simpleName.length >= 3) changedNames.add(simpleName);
    const headContent = allMainPaths.has(path) ? readBlob(repository, headSha, path) : undefined;
    if (tryAdd(path, "head", headContent)) {
      seedContents.push(headContent!);
    } else if (!headContent) {
      const baseContent = readBlob(repository, baseSha, path);
      if (tryAdd(path, "base", baseContent)) seedContents.push(baseContent!);
    }
  }

  const referenced = new Set<string>();
  for (const content of seedContents) {
    for (const refPath of extractReferencedPaths(content, allMainPaths, bySimpleName)) {
      if (!addedPaths.has(refPath)) referenced.add(refPath);
    }
  }

  // Find direct callers of changed classes so Tirion can test through public consumers.
  const callers: string[] = [];
  if (changedNames.size > 0 && mainEntries.length <= MAX_CALLER_SCAN_FILES) {
    const callerMatchers = [...changedNames].map((name) => new RegExp(`\\b${name}\\b`));
    for (const entry of mainEntries) {
      if (addedPaths.has(entry.path) || referenced.has(entry.path)) continue;
      const content = readBlob(repository, headSha, entry.path);
      if (!content) continue;
      if (callerMatchers.some((re) => re.test(content))) {
        callers.push(entry.path);
        for (const refPath of extractReferencedPaths(content, allMainPaths, bySimpleName)) {
          if (!addedPaths.has(refPath)) referenced.add(refPath);
        }
        tryAdd(entry.path, "head", content);
      }
      if (sourceFiles.length >= MAX_SOURCE_FILES) break;
    }
  }

  for (const refPath of [...referenced].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (sourceFiles.length >= MAX_SOURCE_FILES) break;
    if (addedPaths.has(refPath)) continue;
    tryAdd(refPath, "head", readBlob(repository, headSha, refPath));
  }

  return { existingTestPaths, sourceFiles };
}
