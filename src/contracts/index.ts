export interface FrozenTest {
  path: string;
  sha256: string;
  contentBase64: string;
}

/** A change reported by the workspace inspection, including untracked files. */
export interface WorkspaceChange {
  path: string;
  kind: "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked";
  fileType: "regular" | "symlink" | "other";
}

export interface MavenRun {
  image: string;
  workspace: string;
  cache: string;
  cacheType?: "bind" | "volume";
  timeoutMs: number;
  purpose?: "test" | "dependency-validation";
  identity?: ContainerIdentity;
}

export interface ContainerIdentity {
  investigationId: string;
  role: "base" | "candidate" | "single" | "repaired";
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CommandExecutor = (
  program: string,
  args: string[],
  timeoutMs: number,
) => Promise<ProcessResult>;

export type MavenOutcome =
  | "passed"
  | "test_failure"
  | "incompatible_test"
  | "build_failure"
  | "infrastructure_error"
  | "missing_report"
  | "invalid_report";

export interface PinnedRevisions {
  repository: string;
  baseSha: string;
  headSha: string;
  dataDirectory: string;
}

export interface PreparedRevisions {
  directory: string;
  base: string;
  candidate: string;
  baseSha: string;
  headSha: string;
}

export interface DifferentialOptions {
  base: string;
  candidate: string;
  image: string;
  cache: string;
  cacheType?: "bind" | "volume";
  timeoutMs: number;
  tests: readonly FrozenTest[];
  investigationId?: string;
}

export type MavenExecutor = (options: MavenRun) => Promise<ProcessResult>;

export interface PinnedDifferentialOptions extends PinnedRevisions {
  image: string;
  cache: string;
  cacheType?: "bind" | "volume";
  timeoutMs: number;
  tests: readonly FrozenTest[];
}
