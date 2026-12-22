export interface GitHubResponse {
  status: number;
  body: string;
  link?: string;
}

/** The transport must not follow redirects to another host or expose credentials. */
export type GitHubRead = (
  path: string,
  accept: string,
) => Promise<GitHubResponse>;

export interface PrEvidence {
  repository: string;
  number: number;
  baseSha: string;
  headSha: string;
  title: string;
  body: string;
  diff: string;
  issues: Array<{ number: number; body: string; title: string }>;
  unavailableIssues: number[];
  issueReferencesTruncated: boolean;
  checks: unknown;
  commitStatus: unknown;
  fetchedAt: string;
}

const jsonAccept = "application/vnd.github+json";
const diffAccept = "application/vnd.github.v3.diff";
const maxBodyBytes = 4 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid GitHub response");
  return value as Record<string, unknown>;
}
function parse(response: GitHubResponse): unknown {
  if (response.status !== 200)
    throw new Error(`GitHub read failed (${response.status})`);
  if (Buffer.byteLength(response.body) > maxBodyBytes)
    throw new Error("GitHub response exceeds limit");
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    throw new Error("Invalid GitHub JSON");
  }
}
function revision(value: unknown): string {
  const sha = object(value).sha;
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha))
    throw new Error("Invalid PR revision");
  return sha;
}
function pull(value: unknown, number: number) {
  const data = object(value);
  if (data.number !== number || data.state !== "open" || data.draft !== false)
    throw new Error("PR must be open and not a draft");
  if (
    typeof data.title !== "string" ||
    !(typeof data.body === "string" || data.body === null)
  )
    throw new Error("Invalid PR metadata");
  return {
    baseSha: revision(data.base),
    headSha: revision(data.head),
    title: data.title,
    body: data.body ?? "",
  };
}

/** Fetch bounded, untrusted PR evidence and reject a revision that changes during collection. */
export async function fetchPrEvidence(
  repository: string,
  number: number,
  read: GitHubRead,
): Promise<PrEvidence> {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    throw new Error("Invalid GitHub repository or PR number");
  const root = `/repos/${repository}`;
  const prPath = `${root}/pulls/${number}`;
  const initial = pull(parse(await read(prPath, jsonAccept)), number);
  const diffResponse = await read(prPath, diffAccept);
  if (
    diffResponse.status !== 200 ||
    Buffer.byteLength(diffResponse.body) > maxBodyBytes
  )
    throw new Error("Cannot read bounded PR diff");
  const issueNumbers = [
    ...new Set(
      [
        ...initial.body.matchAll(
          /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi,
        ),
      ]
        .map((match) => Number(match[1]))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
  const issues: PrEvidence["issues"] = [];
  const unavailableIssues: number[] = [];
  for (const id of issueNumbers.slice(0, 10)) {
    const response = await read(`${root}/issues/${id}`, jsonAccept);
    if (response.status === 403 || response.status === 404) {
      unavailableIssues.push(id);
      continue;
    }
    const issue = object(parse(response));
    if (
      issue.number !== id ||
      typeof issue.title !== "string" ||
      !(typeof issue.body === "string" || issue.body === null) ||
      issue.pull_request !== undefined
    )
      throw new Error("Invalid linked issue");
    issues.push({ number: id, title: issue.title, body: issue.body ?? "" });
  }
  const checksResponse = await read(
    `${root}/commits/${initial.headSha}/check-runs?per_page=100`,
    jsonAccept,
  );
  if (checksResponse.link?.includes('rel="next"'))
    throw new Error("Check runs exceed collection limit");
  const checks = parse(checksResponse);
  const statusResponse = await read(
    `${root}/commits/${initial.headSha}/status?per_page=100`,
    jsonAccept,
  );
  if (statusResponse.link?.includes('rel="next"'))
    throw new Error("Commit statuses exceed collection limit");
  const commitStatus = parse(statusResponse);
  const final = pull(parse(await read(prPath, jsonAccept)), number);
  if (
    initial.baseSha !== final.baseSha ||
    initial.headSha !== final.headSha ||
    initial.title !== final.title ||
    initial.body !== final.body
  )
    throw new Error("PR changed during evidence collection");
  return {
    repository,
    number,
    ...initial,
    diff: diffResponse.body,
    issues,
    unavailableIssues,
    issueReferencesTruncated: issueNumbers.length > 10,
    checks,
    commitStatus,
    fetchedAt: new Date().toISOString(),
  };
}

/** Read only from GitHub's API; redirects and oversized responses fail closed. */
const RETRYABLE_NETWORK_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNRESET",
  "ETIMEDOUT",
]);

function isRetryableNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const cause = "cause" in error ? (error as { cause?: unknown }).cause : undefined;
  const code =
    cause && typeof cause === "object" && "code" in cause
      ? (cause as { code?: unknown }).code
      : "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
  return typeof code === "string" && RETRYABLE_NETWORK_CODES.has(code);
}

export function githubRead(token?: string): GitHubRead {
  return async (path, accept) => {
    if (
      !path.startsWith("/repos/") ||
      path.includes("..") ||
      path.includes("#")
    )
      throw new Error("Invalid GitHub API path");
    let response: Response | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        response = await fetch(`https://api.github.com${path}`, {
          headers: {
            Accept: accept,
            "User-Agent": "tenet-investigator",
            "X-GitHub-Api-Version": "2022-11-28",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        break;
      } catch (error) {
        if (attempt === 3 || !isRetryableNetworkError(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
    if (!response) throw new Error("GitHub read failed without response");
    const length = Number(response.headers.get("content-length"));
    if (length > maxBodyBytes) throw new Error("GitHub response exceeds limit");
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > maxBodyBytes) {
            await reader.cancel();
            throw new Error("GitHub response exceeds limit");
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    return {
      status: response.status,
      body: Buffer.concat(chunks).toString("utf8"),
      link: response.headers.get("link") ?? undefined,
    };
  };
}
