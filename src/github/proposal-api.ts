import { createHash } from "node:crypto";
import { collectEnvSecrets, redactSecrets } from "../diagnostics/failure.js";
import { validateRepairPath } from "../repair/policy.js";
import { REPO_PATTERN, SHA1_HEX_PATTERN, SHA256_HEX_PATTERN } from "../storage/fs.js";
import type { ApiReply, ApiRequest } from "./comment-api.js";
import type {
  CheckRunResult,
  CheckRunSummary,
  CommitStatusEntry,
  CommitStatusResult,
} from "./remote-checks.js";

export const PROPOSAL_BRANCH_PREFIX = "tenet/repair/";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CHECK_PAGES = 10;
const MAX_BRANCH_LENGTH = 200;
const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface ProposalPrState {
  state: string;
  draft: boolean;
  baseSha: string;
  baseRef: string;
  headSha: string;
  headRef: string;
  headRepoFullName: string | null;
  isFork: boolean;
}

export interface ProposalCommit {
  sha: string;
  treeSha: string;
  parents: string[];
  message: string;
}

export interface ProposalTreeEntry {
  path: string;
  mode: "100644" | "100755";
  type: "blob";
  sha: string;
}

export interface ProposalTreeNode {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

export interface ProposalTreeSnapshot {
  sha: string;
  truncated: boolean;
  entries: ProposalTreeNode[];
}

export interface ProposalFileContent {
  bytes: Buffer;
  sha: string;
}

/**
 * Restricted GitHub REST client for proposal branches.
 * Uses Git Data / Refs API (create-only non-force POST /git/refs).
 * Never exposes merge, ref deletion, or force-update operations.
 */
export interface ProposalApi {
  currentPr(): Promise<ProposalPrState>;
  getRef(branch: string): Promise<{ sha: string } | null>;
  getCommit(sha: string): Promise<ProposalCommit>;
  getFileContent(commitSha: string, path: string): Promise<ProposalFileContent | null>;
  getTree(treeSha: string): Promise<ProposalTreeSnapshot>;
  createBlob(contentBase64: string): Promise<{ sha: string }>;
  createTree(
    baseTreeSha: string,
    entries: readonly ProposalTreeEntry[],
  ): Promise<{ sha: string }>;
  createCommit(input: {
    message: string;
    treeSha: string;
    parents: readonly string[];
  }): Promise<ProposalCommit>;
  createRef(branch: string, sha: string): Promise<{ sha: string }>;
  readCheckRuns(commitSha: string): Promise<CheckRunResult>;
  readCommitStatus(commitSha: string): Promise<CommitStatusResult>;
}

/** Compute Git's SHA-1 object ID for a blob containing the given raw bytes. */
export function gitBlobSha1(bytes: Buffer): string {
  return createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}

/** Validate a bare git branch name against strict URL-safe ref rules. */
export function isValidGitBranchName(branch: string): boolean {
  if (
    !branch ||
    branch.length > MAX_BRANCH_LENGTH ||
    !SAFE_BRANCH_PATTERN.test(branch) ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{")
  ) {
    return false;
  }
  const segments = branch.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      !segment.startsWith(".") &&
      !segment.endsWith(".") &&
      !segment.endsWith(".lock"),
  );
}

/** Match dedicated Tenet proposal branch names (with or without refs/heads/). */
export function isTenetProposalBranch(ref: string): boolean {
  if (typeof ref !== "string") return false;
  const bare = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  if (!bare.startsWith(PROPOSAL_BRANCH_PREFIX)) return false;
  if (bare.length <= PROPOSAL_BRANCH_PREFIX.length) return false;
  return isValidGitBranchName(bare);
}

const TRAILER_KEY_PATTERN = /^Tenet-[A-Za-z0-9-]+$/;

function parseTrailers(message: string): Map<string, string> {
  const trailers = new Map<string, string>();
  for (const line of message.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon);
    if (!TRAILER_KEY_PATTERN.test(key)) continue;
    const value = line.slice(colon + 1).trim();
    if (value.length > 0) {
      trailers.set(key, value);
    }
  }
  return trailers;
}

/** Check whether a commit message carries all required Tenet provenance trailers (and optional exact values). */
export function hasTenetProvenance(
  message: string,
  expected?: {
    investigationId?: string;
    baseSha?: string;
    headSha?: string;
    patchSha256?: string;
    proposalBranch?: string;
  },
): boolean {
  if (typeof message !== "string" || !message.trim()) return false;
  const trailers = parseTrailers(message);
  const investigationId = trailers.get("Tenet-Investigation-Id");
  const baseSha = trailers.get("Tenet-Base-Sha");
  const headSha = trailers.get("Tenet-Head-Sha");
  const patchSha256 = trailers.get("Tenet-Patch-Sha256");
  const proposalBranch = trailers.get("Tenet-Proposal-Branch");
  const autoMerge = trailers.get("Tenet-Auto-Merge");
  if (
    !investigationId ||
    !baseSha ||
    !headSha ||
    !patchSha256 ||
    !proposalBranch ||
    autoMerge !== "false"
  ) {
    return false;
  }
  if (!SHA1_HEX_PATTERN.test(baseSha) || !SHA1_HEX_PATTERN.test(headSha)) return false;
  if (!SHA256_HEX_PATTERN.test(patchSha256)) return false;
  if (!isTenetProposalBranch(proposalBranch)) return false;
  if (expected?.investigationId !== undefined && investigationId !== expected.investigationId) {
    return false;
  }
  if (expected?.baseSha !== undefined && baseSha !== expected.baseSha) return false;
  if (expected?.headSha !== undefined && headSha !== expected.headSha) return false;
  if (expected?.patchSha256 !== undefined && patchSha256 !== expected.patchSha256) return false;
  if (expected?.proposalBranch !== undefined && proposalBranch !== expected.proposalBranch) {
    return false;
  }
  return true;
}

function assertProposalBranch(branch: string): string {
  if (!branch.startsWith(PROPOSAL_BRANCH_PREFIX) || !isTenetProposalBranch(branch)) {
    const safeBranch = redactSecrets(JSON.stringify(branch), {
      extraSecrets: collectEnvSecrets(),
      maxBytes: 256,
    });
    throw new Error(`Invalid proposal branch: ${safeBranch}`);
  }
  return branch;
}

function assertCommitSha(sha: string): string {
  if (typeof sha !== "string" || !SHA1_HEX_PATTERN.test(sha)) {
    throw new Error("Invalid commit SHA");
  }
  return sha;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid GitHub API response");
  }
  return value as Record<string, unknown>;
}

function parseJson(reply: ApiReply, expectedStatus: number): unknown {
  if (reply.status !== expectedStatus || Buffer.byteLength(reply.body) > MAX_BODY_BYTES) {
    throw new Error(`GitHub API request failed (${reply.status})`);
  }
  try {
    return JSON.parse(reply.body) as unknown;
  } catch {
    throw new Error("Invalid GitHub API response");
  }
}

function parseNextLink(
  link: string | undefined,
  expectedPathname: string,
  expectedPage: number,
): boolean {
  if (!link) return false;
  let hasNext = false;
  for (const part of link.split(",")) {
    const match = /^\s*<([^>]+)>;\s*rel="([^"]+)"\s*$/.exec(part);
    if (!match || !match[1] || !match[2]) {
      throw new Error("Invalid GitHub pagination link");
    }
    if (match[2] !== "next") continue;
    if (hasNext) throw new Error("Ambiguous GitHub pagination link");
    const url = new URL(match[1]);
    if (
      url.origin !== "https://api.github.com" ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== expectedPathname ||
      url.searchParams.get("page") !== String(expectedPage)
    ) {
      throw new Error("Invalid GitHub pagination link");
    }
    hasNext = true;
  }
  return hasNext;
}

function readOptionalPositiveId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function readOptionalTimestamp(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function fetchPaginatedCheckItems<T>(options: {
  scopedRequest: (method: "GET", path: string) => Promise<ApiReply>;
  pathname: string;
  label: string;
  parsePage: (
    data: Record<string, unknown>,
    page: number,
  ) =>
    | { ok: true; totalCount: number; items: T[]; overallState?: string }
    | { ok: false; truncated?: boolean; reason: string };
}): Promise<{
  available: boolean;
  truncated?: boolean;
  reason?: string;
  overallState?: string;
  items: T[];
}> {
  const { scopedRequest, pathname, label, parsePage } = options;
  const items: T[] = [];
  let overallState: string | undefined;
  try {
    for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
      const reply = await scopedRequest("GET", `${pathname}?per_page=100&page=${page}`);
      const data = asObject(parseJson(reply, 200));
      const parsed = parsePage(data, page);
      if (!parsed.ok) {
        return {
          available: false,
          ...(parsed.truncated ? { truncated: true } : {}),
          reason: parsed.reason,
          items: [],
        };
      }
      if (page === 1 && parsed.overallState !== undefined) {
        overallState = parsed.overallState;
      }
      items.push(...parsed.items);
      const hasNext = parseNextLink(reply.link, pathname, page + 1);
      if (!hasNext) {
        if (parsed.totalCount > items.length) {
          return {
            available: false,
            truncated: true,
            reason: `${label} response is incomplete`,
            items: [],
          };
        }
        return {
          available: true,
          ...(overallState !== undefined ? { overallState } : {}),
          items,
        };
      }
    }
    return {
      available: false,
      truncated: true,
      reason: `${label} exceed pagination limit`,
      items: [],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : `Failed to read ${label}`;
    const isLinkError = message.includes("pagination link");
    return {
      available: false,
      ...(isLinkError ? { truncated: true } : {}),
      reason: message,
      items: [],
    };
  }
}

/** Create a strictly validated GitHub REST API client for a single repository PR. */
export function githubProposalApi(
  repository: string,
  number: number,
  request: ApiRequest,
): ProposalApi {
  if (
    !REPO_PATTERN.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    throw new Error("Invalid PR identity");
  }
  const root = `/repos/${repository}`;
  const scopedRequest = (
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: string,
  ): Promise<ApiReply> => {
    if (!path.startsWith(`${root}/`) || path.includes("..") || path.includes("#")) {
      throw new Error("Invalid GitHub API path");
    }
    return request(method, path, body);
  };

  return {
    async currentPr(): Promise<ProposalPrState> {
      const data = asObject(parseJson(await scopedRequest("GET", `${root}/pulls/${number}`), 200));
      if (
        data.number !== number ||
        typeof data.state !== "string" ||
        typeof data.draft !== "boolean"
      ) {
        throw new Error("Invalid PR state");
      }
      const base = asObject(data.base);
      const head = asObject(data.head);
      if (
        typeof base.sha !== "string" ||
        !SHA1_HEX_PATTERN.test(base.sha) ||
        typeof base.ref !== "string" ||
        !base.ref ||
        typeof head.sha !== "string" ||
        !SHA1_HEX_PATTERN.test(head.sha) ||
        typeof head.ref !== "string" ||
        !head.ref
      ) {
        throw new Error("Invalid PR revision metadata");
      }
      let headRepoFullName: string | null = null;
      let isFork = true;
      if (head.repo && typeof head.repo === "object" && !Array.isArray(head.repo)) {
        const repo = head.repo as Record<string, unknown>;
        if (typeof repo.full_name === "string" && repo.full_name.length > 0) {
          headRepoFullName = repo.full_name;
        }
        isFork =
          repo.fork !== false ||
          headRepoFullName === null ||
          headRepoFullName.toLowerCase() !== repository.toLowerCase();
      }
      return {
        state: data.state,
        draft: data.draft,
        baseSha: base.sha,
        baseRef: base.ref,
        headSha: head.sha,
        headRef: head.ref,
        headRepoFullName,
        isFork,
      };
    },

    async getRef(branch: string): Promise<{ sha: string } | null> {
      const validated = assertProposalBranch(branch);
      const reply = await scopedRequest("GET", `${root}/git/ref/heads/${validated}`);
      if (reply.status === 404) return null;
      const data = asObject(parseJson(reply, 200));
      const object = asObject(data.object);
      if (
        data.ref !== `refs/heads/${validated}` ||
        object.type !== "commit" ||
        typeof object.sha !== "string" ||
        !SHA1_HEX_PATTERN.test(object.sha)
      ) {
        throw new Error("Invalid GitHub ref response");
      }
      return { sha: object.sha };
    },

    async getCommit(sha: string): Promise<ProposalCommit> {
      const validatedSha = assertCommitSha(sha);
      const data = asObject(
        parseJson(await scopedRequest("GET", `${root}/git/commits/${validatedSha}`), 200),
      );
      const tree = asObject(data.tree);
      if (
        data.sha !== validatedSha ||
        typeof tree.sha !== "string" ||
        !SHA1_HEX_PATTERN.test(tree.sha) ||
        !Array.isArray(data.parents) ||
        typeof data.message !== "string"
      ) {
        throw new Error("Invalid GitHub commit response");
      }
      const parents: string[] = [];
      for (const parent of data.parents) {
        const parentSha = asObject(parent).sha;
        if (typeof parentSha !== "string" || !SHA1_HEX_PATTERN.test(parentSha)) {
          throw new Error("Invalid GitHub commit parent");
        }
        parents.push(parentSha);
      }
      return { sha: validatedSha, treeSha: tree.sha, parents, message: data.message };
    },

    async getFileContent(commitSha: string, path: string): Promise<ProposalFileContent | null> {
      const validatedSha = assertCommitSha(commitSha);
      const validatedPath = validateRepairPath(path);
      const encodedPath = validatedPath.split("/").map(encodeURIComponent).join("/");
      const reply = await scopedRequest(
        "GET",
        `${root}/contents/${encodedPath}?ref=${validatedSha}`,
      );
      if (reply.status === 404) return null;
      const data = asObject(parseJson(reply, 200));
      if (
        data.type !== "file" ||
        data.encoding !== "base64" ||
        data.path !== validatedPath ||
        typeof data.sha !== "string" ||
        !SHA1_HEX_PATTERN.test(data.sha) ||
        typeof data.size !== "number" ||
        !Number.isSafeInteger(data.size) ||
        data.size < 0 ||
        data.size > MAX_BODY_BYTES ||
        typeof data.content !== "string"
      ) {
        throw new Error(`Invalid GitHub file content response for ${validatedPath}`);
      }
      const stripped = data.content.replace(/[\r\n]/g, "");
      if (!BASE64_PATTERN.test(stripped)) {
        throw new Error(`Invalid base64 content for ${validatedPath}`);
      }
      const bytes = Buffer.from(stripped, "base64");
      if (bytes.byteLength !== data.size) {
        throw new Error(`File size mismatch for ${validatedPath}`);
      }
      if (gitBlobSha1(bytes) !== data.sha) {
        throw new Error(`File blob SHA mismatch for ${validatedPath}`);
      }
      return { bytes, sha: data.sha };
    },

    async getTree(treeSha: string): Promise<ProposalTreeSnapshot> {
      const validatedSha = assertCommitSha(treeSha);
      const data = asObject(
        parseJson(
          await scopedRequest("GET", `${root}/git/trees/${validatedSha}?recursive=1`),
          200,
        ),
      );
      if (
        data.sha !== validatedSha ||
        typeof data.truncated !== "boolean" ||
        !Array.isArray(data.tree)
      ) {
        throw new Error("Invalid GitHub tree response");
      }
      const entries: ProposalTreeNode[] = [];
      for (const rawNode of data.tree) {
        const node = asObject(rawNode);
        if (
          typeof node.path !== "string" ||
          !node.path ||
          typeof node.mode !== "string" ||
          !node.mode ||
          (node.type !== "blob" && node.type !== "tree" && node.type !== "commit") ||
          typeof node.sha !== "string" ||
          !SHA1_HEX_PATTERN.test(node.sha)
        ) {
          throw new Error("Invalid GitHub tree entry");
        }
        entries.push({
          path: node.path,
          mode: node.mode,
          type: node.type,
          sha: node.sha,
        });
      }
      return {
        sha: validatedSha,
        truncated: data.truncated,
        entries,
      };
    },

    async createBlob(contentBase64: string): Promise<{ sha: string }> {
      if (
        typeof contentBase64 !== "string" ||
        contentBase64.length === 0 ||
        Buffer.byteLength(contentBase64, "utf8") > MAX_BODY_BYTES ||
        !BASE64_PATTERN.test(contentBase64)
      ) {
        throw new Error("Invalid blob content");
      }
      const data = asObject(
        parseJson(
          await scopedRequest(
            "POST",
            `${root}/git/blobs`,
            JSON.stringify({ content: contentBase64, encoding: "base64" }),
          ),
          201,
        ),
      );
      if (typeof data.sha !== "string" || !SHA1_HEX_PATTERN.test(data.sha)) {
        throw new Error("Invalid GitHub blob response");
      }
      return { sha: data.sha };
    },

    async createTree(
      baseTreeSha: string,
      entries: readonly ProposalTreeEntry[],
    ): Promise<{ sha: string }> {
      const validatedBase = assertCommitSha(baseTreeSha);
      if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error("Proposal tree entries must be non-empty");
      }
      const validatedEntries = entries.map((entry) => {
        const path = validateRepairPath(entry.path);
        if (
          (entry.mode !== "100644" && entry.mode !== "100755") ||
          entry.type !== "blob" ||
          typeof entry.sha !== "string" ||
          !SHA1_HEX_PATTERN.test(entry.sha)
        ) {
          throw new Error(`Invalid proposal tree entry: ${path}`);
        }
        return { path, mode: entry.mode, type: entry.type, sha: entry.sha };
      });
      const data = asObject(
        parseJson(
          await scopedRequest(
            "POST",
            `${root}/git/trees`,
            JSON.stringify({ base_tree: validatedBase, tree: validatedEntries }),
          ),
          201,
        ),
      );
      if (typeof data.sha !== "string" || !SHA1_HEX_PATTERN.test(data.sha)) {
        throw new Error("Invalid GitHub tree response");
      }
      return { sha: data.sha };
    },

    async createCommit(input: {
      message: string;
      treeSha: string;
      parents: readonly string[];
    }): Promise<ProposalCommit> {
      if (
        typeof input.message !== "string" ||
        !input.message.trim() ||
        !Array.isArray(input.parents) ||
        input.parents.length === 0
      ) {
        throw new Error("Invalid proposal commit input");
      }
      const treeSha = assertCommitSha(input.treeSha);
      const parents = input.parents.map(assertCommitSha);
      const data = asObject(
        parseJson(
          await scopedRequest(
            "POST",
            `${root}/git/commits`,
            JSON.stringify({ message: input.message, tree: treeSha, parents }),
          ),
          201,
        ),
      );
      if (typeof data.sha !== "string" || !SHA1_HEX_PATTERN.test(data.sha)) {
        throw new Error("Invalid GitHub commit response");
      }
      if (data.tree !== undefined) {
        const returnedTree = asObject(data.tree);
        if (returnedTree.sha !== treeSha) {
          throw new Error("GitHub commit tree mismatch");
        }
      }
      return { sha: data.sha, treeSha, parents, message: input.message };
    },

    async createRef(branch: string, sha: string): Promise<{ sha: string }> {
      const validatedBranch = assertProposalBranch(branch);
      const validatedSha = assertCommitSha(sha);
      const data = asObject(
        parseJson(
          await scopedRequest(
            "POST",
            `${root}/git/refs`,
            JSON.stringify({ ref: `refs/heads/${validatedBranch}`, sha: validatedSha }),
          ),
          201,
        ),
      );
      const object = asObject(data.object);
      if (
        data.ref !== `refs/heads/${validatedBranch}` ||
        object.type !== "commit" ||
        object.sha !== validatedSha
      ) {
        throw new Error("Invalid GitHub create-ref response");
      }
      return { sha: validatedSha };
    },

    async readCheckRuns(commitSha: string): Promise<CheckRunResult> {
      const sha = assertCommitSha(commitSha);
      return fetchPaginatedCheckItems<CheckRunSummary>({
        scopedRequest,
        pathname: `${root}/commits/${sha}/check-runs`,
        label: "Check-runs",
        parsePage(data) {
          const totalCount = data.total_count;
          const runs = data.check_runs;
          if (
            typeof totalCount !== "number" ||
            !Number.isSafeInteger(totalCount) ||
            totalCount < 0 ||
            !Array.isArray(runs) ||
            runs.length > 100
          ) {
            return { ok: false, truncated: true, reason: "Malformed check-runs response" };
          }
          const pageItems: CheckRunSummary[] = [];
          for (const rawRun of runs) {
            const run = asObject(rawRun);
            if (
              typeof run.name !== "string" ||
              !run.name ||
              typeof run.status !== "string" ||
              !(run.conclusion === null || typeof run.conclusion === "string")
            ) {
              return { ok: false, reason: "Malformed check-run entry" };
            }
            if (run.head_sha !== sha) {
              return { ok: false, reason: "Check-run head_sha mismatch" };
            }
            const id = readOptionalPositiveId(run.id);
            const startedAt = readOptionalTimestamp(run.started_at);
            const completedAt = readOptionalTimestamp(run.completed_at);
            pageItems.push({
              name: run.name,
              status: run.status,
              conclusion: run.conclusion,
              ...(id !== undefined ? { id } : {}),
              ...(startedAt !== undefined ? { startedAt } : {}),
              ...(completedAt !== undefined ? { completedAt } : {}),
            });
          }
          return { ok: true, totalCount, items: pageItems };
        },
      });
    },

    async readCommitStatus(commitSha: string): Promise<CommitStatusResult> {
      const sha = assertCommitSha(commitSha);
      return fetchPaginatedCheckItems<CommitStatusEntry>({
        scopedRequest,
        pathname: `${root}/commits/${sha}/status`,
        label: "Commit statuses",
        parsePage(data, page) {
          const totalCount = data.total_count;
          const statuses = data.statuses;
          if (
            typeof data.state !== "string" ||
            typeof totalCount !== "number" ||
            !Number.isSafeInteger(totalCount) ||
            totalCount < 0 ||
            !Array.isArray(statuses) ||
            statuses.length > 100
          ) {
            return { ok: false, truncated: true, reason: "Malformed commit status response" };
          }
          if (data.sha !== sha) {
            return { ok: false, reason: "Commit status sha mismatch" };
          }
          const pageItems: CommitStatusEntry[] = [];
          for (const rawEntry of statuses) {
            const entry = asObject(rawEntry);
            if (
              typeof entry.context !== "string" ||
              !entry.context ||
              typeof entry.state !== "string"
            ) {
              return { ok: false, reason: "Malformed commit status entry" };
            }
            const id = readOptionalPositiveId(entry.id);
            const createdAt = readOptionalTimestamp(entry.created_at);
            const updatedAt = readOptionalTimestamp(entry.updated_at);
            pageItems.push({
              context: entry.context,
              state: entry.state,
              ...(typeof entry.description === "string"
                ? { description: entry.description }
                : {}),
              ...(id !== undefined ? { id } : {}),
              ...(createdAt !== undefined ? { createdAt } : {}),
              ...(updatedAt !== undefined ? { updatedAt } : {}),
            });
          }
          return {
            ok: true,
            totalCount,
            items: pageItems,
            ...(page === 1 ? { overallState: data.state } : {}),
          };
        },
      });
    },
  };
}
