import { REPO_PATTERN } from "../storage/fs.js";
import type { CommentApi } from "./report.js";

export interface ApiReply {
  status: number;
  body: string;
  link?: string;
}
export type ApiRequest = (
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: string,
) => Promise<ApiReply>;

function parse(reply: ApiReply, status: number): unknown {
  if (
    reply.status !== status ||
    Buffer.byteLength(reply.body) > 4 * 1024 * 1024
  )
    throw new Error(`GitHub API request failed (${reply.status})`);
  try {
    return JSON.parse(reply.body) as unknown;
  } catch {
    throw new Error("Invalid GitHub API response");
  }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid GitHub API response");
  return value as Record<string, unknown>;
}
function id(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new Error("Invalid GitHub identifier");
  return value as number;
}

/** Fixed GitHub paths only. Pagination must complete before publishing. */
export function githubCommentApi(
  repository: string,
  number: number,
  request: ApiRequest,
): CommentApi {
  if (
    !REPO_PATTERN.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    throw new Error("Invalid PR identity");
  const root = `/repos/${repository}`;
  return {
    async actor() {
      return id(object(parse(await request("GET", "/user"), 200)).id);
    },
    async current() {
      const data = object(
        parse(await request("GET", `${root}/pulls/${number}`), 200),
      );
      if (
        data.number !== number ||
        typeof data.state !== "string" ||
        typeof data.draft !== "boolean"
      )
        throw new Error("Invalid PR state");
      const baseSha = object(data.base).sha;
      const headSha = object(data.head).sha;
      if (typeof baseSha !== "string" || typeof headSha !== "string")
        throw new Error("Invalid PR revision");
      return { state: data.state, draft: data.draft, baseSha, headSha };
    },
    async comments() {
      const all: Array<{ id: number; authorId: number; body: string }> = [];
      for (let page = 1; page <= 10; page++) {
        const rows = parse(
          await request(
            "GET",
            `${root}/issues/${number}/comments?per_page=100&page=${page}`,
          ),
          200,
        );
        if (!Array.isArray(rows) || rows.length > 100)
          throw new Error("Invalid comment page");
        for (const item of rows) {
          const row = object(item);
          const user = object(row.user);
          if (typeof row.body !== "string")
            throw new Error("Invalid comment body");
          all.push({ id: id(row.id), authorId: id(user.id), body: row.body });
        }
        if (rows.length < 100) return all;
      }
      throw new Error("Comment list exceeds reconciliation limit");
    },
    async create(body) {
      return {
        id: id(
          object(
            parse(
              await request(
                "POST",
                `${root}/issues/${number}/comments`,
                JSON.stringify({ body }),
              ),
              201,
            ),
          ).id,
        ),
      };
    },
    async update(commentId, body) {
      return {
        id: id(
          object(
            parse(
              await request(
                "PATCH",
                `${root}/issues/comments/${id(commentId)}`,
                JSON.stringify({ body }),
              ),
              200,
            ),
          ).id,
        ),
      };
    },
  };
}

/** This transport never follows redirects and never includes response bodies in errors. */
export function githubApiRequest(token: string): ApiRequest {
  if (!token.trim() || /[\r\n]/.test(token))
    throw new Error("GitHub token required");
  return async (method, path, body) => {
    if (
      (path !== "/user" && !path.startsWith("/repos/")) ||
      path.includes("..") ||
      path.includes("#")
    )
      throw new Error("Invalid GitHub API path");
    const response = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "tenet-investigator",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (reader) {
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > 4 * 1024 * 1024) {
            await reader.cancel();
            throw new Error("GitHub API response exceeds limit");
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
