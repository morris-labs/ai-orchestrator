// Repository and ref lookups for the run launcher, through the server's
// `projects.repos.list` and `projects.repos.refs` routes, which proxy the
// project's engine. When the engine can't answer (its container isn't
// running, or an older server lacks the routes), the launcher falls back to
// the project's primary repository with free-text refs.
import type { ProjectSummary, RepoInfoSchema, RepoRefsSchema } from "@aio/contracts";
import { ApiRequestError, type ApiClient } from "@aio/ui/core";
import type { z } from "zod";

export type RepoInfo = z.infer<typeof RepoInfoSchema>;
export type RepoRefs = z.infer<typeof RepoRefsSchema>;

export const EMPTY_REFS: RepoRefs = {
  localBranches: [],
  remoteBranches: [],
  tags: [],
  recentCommits: [],
  pullRequests: [],
};

function basename(p: string): string {
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || p;
}

/** The repositories the launcher offers when the server can't list them. */
export function fallbackRepos(summary: ProjectSummary): RepoInfo[] {
  const path = summary.project.primaryRepo ?? summary.project.root;
  return [{ path, name: basename(path), currentBranch: null, headSha: null, dirty: false }];
}

/** True for the failures the fallback covers: a missing route or an engine that isn't up. */
export function engineUnavailable(err: unknown): boolean {
  if (!(err instanceof ApiRequestError)) return false;
  return [404, 405, 502, 503].includes(err.status) || err.code === "unreachable";
}

export async function listRepos(
  api: ApiClient,
  summary: ProjectSummary,
): Promise<{ repos: RepoInfo[]; fromServer: boolean }> {
  try {
    const { repos } = await api.call("projects.repos.list", {
      params: { projectId: summary.project.id },
    });
    return { repos, fromServer: true };
  } catch (err) {
    if (engineUnavailable(err)) return { repos: fallbackRepos(summary), fromServer: false };
    throw err;
  }
}

/**
 * Lists the repositories in `folder`, as the project's container sees it or
 * relative to the project root, and every worktree of each. `folder` is the
 * resolved folder, which names the folder's own repository when it is one.
 * The fallback doesn't cover this listing: a refused folder is an error.
 */
export async function listFolderRepos(
  api: ApiClient,
  projectId: string,
  folder: string,
): Promise<{ repos: RepoInfo[]; folder: string | null }> {
  const listed = await api.call("projects.repos.list", {
    params: { projectId },
    query: { folder },
  });
  return { repos: listed.repos, folder: listed.folder ?? null };
}

/** A repository's option text: its name, branch, and uncommitted-changes marker. */
export function repoLabel(repo: RepoInfo): string {
  const notes = [
    ...(repo.currentBranch ? [repo.currentBranch] : repo.headSha ? ["detached"] : []),
    ...(repo.dirty ? ["uncommitted changes"] : []),
  ];
  return notes.length > 0 ? `${repo.name} (${notes.join(", ")})` : repo.name;
}

export async function listRefs(
  api: ApiClient,
  projectId: string,
  repo: string,
  fetch = false,
): Promise<{ refs: RepoRefs; fromServer: boolean }> {
  try {
    const refs = await api.call("projects.repos.refs", {
      params: { projectId },
      query: { repo, ...(fetch ? { fetch: "true" as const } : {}) },
    });
    return { refs, fromServer: true };
  } catch (err) {
    if (engineUnavailable(err)) return { refs: EMPTY_REFS, fromServer: false };
    throw err;
  }
}
