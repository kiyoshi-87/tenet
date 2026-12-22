import { validateRepairPath } from "../repair/policy.js";
import { SHA1_HEX_PATTERN } from "../storage/fs.js";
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
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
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

/**
 * Restricted GitHub REST client for proposal branches.
 * Uses Git Data / Refs API (create-only non-force POST /git/refs).
 * Never exposes merge, ref deletion, or force-update operations.
 */
export interface ProposalApi {
  currentPr(): Promise<ProposalPrState>;
  getRef(branch: string): Promise<{ sha: string } | null>;
  getCommit(sha: string): Promise<ProposalCommit>;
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

function assertProposalBranch(branch: string): string {
  if (!branch.startsWith(PROPOSAL_BRANCH_PREFIX) || !isTenetProposalBranch(branch)) {
    throw new Error(`Invalid proposal branch: ${JSON.stringify(branch)}`);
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
      url.pathname !== expectedPathname ||
      url.searchParams.get("page") !== String(expectedPage)
    ) {
      throw new Error("Invalid GitHub pagination link");
    }
    hasNext = true;
  }
  return hasNext;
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
      const pathname = `${root}/commits/${sha}/check-runs`;
      const items: CheckRunSummary[] = [];
      try {
        for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
          const reply = await scopedRequest("GET", `${pathname}?per_page=100&page=${page}`);
          const data = asObject(parseJson(reply, 200));
          const totalCount = data.total_count;
          const runs = data.check_runs;
          if (
            !Number.isSafeInteger(totalCount) ||
            (totalCount as number) < 0 ||
            !Array.isArray(runs) ||
            runs.length > 100
          ) {
            return {
              available: false,
              truncated: true,
              reason: "Malformed check-runs response",
              items: [],
            };
          }
          for (const rawRun of runs) {
            const run = asObject(rawRun);
            if (
              typeof run.name !== "string" ||
              !run.name ||
              typeof run.status !== "string" ||
              !(run.conclusion === null || typeof run.conclusion === "string")
            ) {
              return {
                available: false,
                reason: "Malformed check-run entry",
                items: [],
              };
            }
            let appSlug: string | undefined;
            if (run.app && typeof run.app === "object" && !Array.isArray(run.app)) {
              const slug = (run.app as Record<string, unknown>).slug;
              if (typeof slug === "string" && slug.length > 0) appSlug = slug;
            }
            items.push({
              name: run.name,
              status: run.status,
              conclusion: run.conclusion,
              ...(appSlug ? { appSlug } : {}),
            });
          }
          const hasNext = parseNextLink(reply.link, pathname, page + 1);
          if (!hasNext) {
            if ((totalCount as number) > items.length) {
              return {
                available: false,
                truncated: true,
                reason: "Check-runs response is incomplete",
                items: [],
              };
            }
            return { available: true, items };
          }
        }
        return {
          available: false,
          truncated: true,
          reason: "Check-runs exceed pagination limit",
          items: [],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to read check-runs";
        const isLinkError = message.includes("pagination link");
        return {
          available: false,
          ...(isLinkError ? { truncated: true } : {}),
          reason: message,
          items: [],
        };
      }
    },

    async readCommitStatus(commitSha: string): Promise<CommitStatusResult> {
      const sha = assertCommitSha(commitSha);
      const pathname = `${root}/commits/${sha}/status`;
      const items: CommitStatusEntry[] = [];
      let overallState: string | undefined;
      try {
        for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
          const reply = await scopedRequest("GET", `${pathname}?per_page=100&page=${page}`);
          const data = asObject(parseJson(reply, 200));
          const totalCount = data.total_count;
          const statuses = data.statuses;
          if (
            typeof data.state !== "string" ||
            !Number.isSafeInteger(totalCount) ||
            (totalCount as number) < 0 ||
            !Array.isArray(statuses) ||
            statuses.length > 100
          ) {
            return {
              available: false,
              truncated: true,
              reason: "Malformed commit status response",
              items: [],
            };
          }
          if (page === 1) overallState = data.state;
          for (const rawEntry of statuses) {
            const entry = asObject(rawEntry);
            if (
              typeof entry.context !== "string" ||
              !entry.context ||
              typeof entry.state !== "string"
            ) {
              return {
                available: false,
                reason: "Malformed commit status entry",
                items: [],
              };
            }
            items.push({
              context: entry.context,
              state: entry.state,
              ...(typeof entry.description === "string"
                ? { description: entry.description }
                : {}),
            });
          }
          const hasNext = parseNextLink(reply.link, pathname, page + 1);
          if (!hasNext) {
            if ((totalCount as number) > items.length) {
              return {
                available: false,
                truncated: true,
                reason: "Commit status response is incomplete",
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
          reason: "Commit statuses exceed pagination limit",
          items: [],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to read commit status";
        const isLinkError = message.includes("pagination link");
        return {
          available: false,
          ...(isLinkError ? { truncated: true } : {}),
          reason: message,
          items: [],
        };
      }
    },
  };
}
