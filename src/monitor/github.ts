import type { GitHubRead } from "../github/pr-evidence.js";
import { hasTenetProvenance, isTenetProposalBranch } from "../github/proposal-api.js";
import { REPO_PATTERN } from "../storage/fs.js";
import type { Revision } from "./monitor.js";
import { stablePrKey } from "../workflow/investigation-record.js";

export interface PullRequestTriggerMetadata {
  headRef?: string;
  headCommitMessage?: string;
  body?: string;
}

/**
 * Determine whether a PR originated from Tenet itself (either via a dedicated
 * proposal branch name or Tenet provenance trailers on commit message / body).
 */
export function isSelfTriggeredPullRequest(pr: PullRequestTriggerMetadata): boolean {
  if (typeof pr.headRef === "string" && isTenetProposalBranch(pr.headRef)) return true;
  if (typeof pr.headCommitMessage === "string" && hasTenetProvenance(pr.headCommitMessage)) {
    return true;
  }
  if (typeof pr.body === "string" && hasTenetProvenance(pr.body)) return true;
  return false;
}

/** Fetch every page, failing closed on malformed or oversized snapshots. */
export async function listOpenPullRequests(repository: string, read: GitHubRead): Promise<Revision[]> {
  if (!REPO_PATTERN.test(repository) || repository.split("/").some(p => p === "." || p === "..")) throw new Error("Invalid repository");
  const all: Revision[] = [];
  const numbers = new Set<number>();
  for (let page = 1; page <= 100; page++) {
    const response = await read(`/repos/${repository}/pulls?state=open&per_page=100&page=${page}`, "application/vnd.github+json");
    if (response.status !== 200 || Buffer.byteLength(response.body) > 4 * 1024 * 1024) throw new Error("GitHub listing failed");
    let data: unknown;
    try { data = JSON.parse(response.body); } catch { throw new Error("Invalid GitHub listing"); }
    if (!Array.isArray(data) || data.length > 100) throw new Error("Invalid GitHub listing");
    for (const value of data) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid GitHub pull request");
      const row = value as Record<string, unknown>;
      const base = row.base as { sha?: unknown } | null;
      const head = row.head as { sha?: unknown; ref?: unknown; commit?: unknown } | null;
      if (row.state !== "open" || typeof row.draft !== "boolean" || typeof row.number !== "number" || typeof base?.sha !== "string" || typeof head?.sha !== "string") throw new Error("Invalid GitHub pull request");
      if (head.ref !== undefined && typeof head.ref !== "string") throw new Error("Invalid GitHub pull request");
      if (row.body !== undefined && row.body !== null && typeof row.body !== "string") throw new Error("Invalid GitHub pull request");
      let headCommitMessage: string | undefined;
      if (head.commit !== undefined && head.commit !== null) {
        if (typeof head.commit !== "object" || Array.isArray(head.commit)) throw new Error("Invalid GitHub pull request");
        const message = (head.commit as Record<string, unknown>).message;
        if (message !== undefined && typeof message !== "string") throw new Error("Invalid GitHub pull request");
        headCommitMessage = message;
      }
      const revision = { number: row.number, draft: row.draft, baseSha: base.sha, headSha: head.sha };
      stablePrKey({ repository, ...revision });
      if (numbers.has(revision.number)) throw new Error("GitHub listing changed during pagination");
      numbers.add(revision.number);
      if (
        isSelfTriggeredPullRequest({
          headRef: typeof head.ref === "string" ? head.ref : undefined,
          headCommitMessage,
          body: typeof row.body === "string" ? row.body : undefined,
        })
      ) continue;
      all.push(revision);
    }
    let hasNext = false;
    if (response.link) {
      for (const part of response.link.split(",")) {
        const match = /^\s*<([^>]+)>;\s*rel="([^"]+)"\s*$/.exec(part);
        if (!match) throw new Error("Invalid GitHub pagination link");
        if (match[2] !== "next") continue;
        if (hasNext) throw new Error("Ambiguous GitHub pagination link");
        const url = new URL(match[1]!);
        if (url.origin !== "https://api.github.com" || url.username !== "" || url.password !== "" || url.pathname !== `/repos/${repository}/pulls` || url.searchParams.get("page") !== String(page + 1)) throw new Error("Invalid GitHub pagination link");
        hasNext = true;
      }
    }
    if (!hasNext && data.length < 100) return all;
  }
  throw new Error("GitHub listing exceeds pagination limit");
}
