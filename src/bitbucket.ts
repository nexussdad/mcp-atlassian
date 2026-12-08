import { z } from "zod";
import { productService } from "./auth.js";
import { bitbucketIdentifierPattern, bitbucketScope } from "./bitbucket-scope.js";
import { segment, type Tool } from "./core.js";

type Args = Parameters<Tool["run"]>[0];
type Query = Record<string, string | number | boolean | undefined>;
type Group = "repositories" | "code" | "pull_requests";

const slug = z.string().max(255).regex(bitbucketIdentifierPattern);
const ref = z.string().min(1).max(512).describe("Git branch, tag, or commit hash.");
const commit = z.string().regex(/^[a-fA-F0-9]{7,64}$/).describe("Git commit hash.");
const path = z.string().min(1).max(4096).describe("Unescaped path relative to the repository root.");
const paging = {
  limit: z.number().int().min(1).max(100).default(25).describe("Maximum requested page size."),
  cursor: z.string().min(1).max(4096).optional().describe("Use next_cursor from the prior result with the same arguments."),
};
const cursorFields = ["page", "ctx", "after", "before", "cursor"];
const taskId = z.string().max(255).regex(/^[A-Za-z0-9_-]+$/);

function encodeFilePath(value: string) {
  if (/[\\\u0000-\u001f]|%(?:2e|2f|5c|25)/i.test(value)) throw new Error("Expected a repository-relative path.");
  return value.split("/").map(segment).join("/");
}

function branchName(ref: string) {
  const name = ref.replace(/^refs\/heads\//, "");
  if (!name || name === "@" || name.startsWith("-") || name.includes("..") || name.includes("@{") ||
      /[\s\x00-\x1f\x7f~^:?*\[\\]/.test(name) ||
      name.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")) || name.endsWith(".")) {
    throw new Error("Expected a valid Git branch name.");
  }
  return name;
}

export function bitbucketTools(env: NodeJS.ProcessEnv): Tool[] {
  const service = productService(env, "BITBUCKET");
  if (!service) return [];
  const { cloud, api, url } = service;
  const scope = bitbucketScope(env, cloud);
  const namespace: Tool["input"] = cloud ? { workspace: slug.describe("Bitbucket Cloud workspace slug.") } :
    { project_key: slug.describe("Bitbucket Data Center project key.") };
  const repo = { ...namespace, repo_slug: slug.describe("Repository slug.") };
  const pr = { ...repo, pull_request_id: z.number().int().positive() };
  const versioned = cloud ? pr : { ...pr,
    version: z.number().int().nonnegative().describe("Current version from bitbucket_get_pull_request."),
  };
  const cap = Number(env.ATLASSIAN_MAX_PAGINATION_LIMIT);
  const pageLimit = Number.isInteger(cap) && cap > 0 ? Math.min(cap, 100) : 100;
  const owner = (a: Args): string => cloud ? a.workspace : a.project_key;
  const outsideScope = () => new Error("Bitbucket project, workspace, or repository is outside the configured scope.");

  function repositories(a: Args) {
    const key = owner(a);
    if (!scope.namespaceAllowed(key)) throw outsideScope();
    return cloud ? `repositories/${segment(key)}` : `projects/${segment(key)}/repos`;
  }

  function repository(a: Args) {
    if (!scope.repositoryAllowed(owner(a), a.repo_slug)) throw outsideScope();
    return `${repositories(a)}/${segment(a.repo_slug)}`;
  }

  const pullRequests = (repo: string) => `${repo}/${cloud ? "pullrequests" : "pull-requests"}`;
  const pullRequest = (repo: string, id: number) => `${pullRequests(repo)}/${segment(id)}`;

  function get(route: string, within?: string) {
    return api.request(route, { redirectWithin: within });
  }

  async function currentPullRequest(route: string, within: string) {
    const result = await get(route, within);
    if (!scope.permitsPullRequest(result)) throw outsideScope();
    return result;
  }

  async function checkedPullRequest(a: Args, repo: string) {
    const route = pullRequest(repo, a.pull_request_id);
    if (scope.enabled) await currentPullRequest(route, repo + "/");
    return route;
  }

  async function page(route: string, a: Args, filters: Query = {}, within?: string) {
    const limit = Math.min(a.limit ?? 25, pageLimit);
    const query: Query = { ...filters, [cloud ? "pagelen" : "limit"]: limit };
    if (a.cursor) {
      if (cloud) {
        const cursor = new URLSearchParams(a.cursor);
        const keys = cursorFields.filter(key => cursor.has(key));
        if (!keys.length) throw new Error("Invalid Bitbucket Cloud cursor.");
        for (const key of keys) query[key] = cursor.get(key) ?? undefined;
      } else {
        if (!/^\d+$/.test(a.cursor) || !Number.isSafeInteger(Number(a.cursor))) {
          throw new Error("Invalid Bitbucket Data Center cursor.");
        }
        query.start = Number(a.cursor);
      }
    }
    const result = await api.request(route, { query, redirectWithin: within });
    if (!Array.isArray(result?.values)) throw new Error("Expected a paginated Bitbucket response.");
    let next: string | null = null;
    if (cloud && typeof result.next === "string") {
      const params = URL.parse(result.next, url)?.searchParams;
      const continuation = new URLSearchParams();
      for (const key of cursorFields) if (params?.has(key)) continuation.set(key, params.get(key)!);
      next = continuation.size ? continuation.toString() : null;
    } else if (!cloud && result.isLastPage === false && Number.isSafeInteger(result.nextPageStart) && result.nextPageStart >= 0) {
      next = String(result.nextPageStart);
    }
    return { values: result.values as any[], next_cursor: next };
  }

  async function cloudRevision(repo: string, revision: string) {
    if (!revision.includes("/")) return segment(revision);
    // The source endpoint treats an escaped slash in a ref as part of the file path.
    const data = await api.request(repo + "/commits", { query: { include: revision, pagelen: 1 }, redirectWithin: repo + "/" });
    const parsed = commit.safeParse(data?.values?.[0]?.hash);
    if (!parsed.success) throw new Error("Cannot resolve the Bitbucket Git ref.");
    return parsed.data;
  }

  const tools: Tool[] = [];
  function tool(group: Group, name: string, description: string, input: Tool["input"], run: Tool["run"], write = false) {
    tools.push({ name: `bitbucket_${name}`, toolset: `bitbucket_${group}`, description, input, run, write });
  }

  if (cloud) tool("repositories", "list_workspaces", "List Bitbucket workspaces accessible to the current Cloud user.", paging, async a => {
    const result = await page("user/workspaces", a);
    if (scope.enabled) result.values = result.values.filter(row => scope.namespaceAllowed(row.workspace?.slug ?? row.slug));
    return result;
  });

  tool("repositories", "list_projects", cloud ? "List projects in a Bitbucket Cloud workspace." : "List Bitbucket Data Center projects.",
    cloud ? { ...namespace, ...paging } : paging, async a => {
      if (cloud && !scope.namespaceAllowed(owner(a))) throw outsideScope();
      const result = await page(cloud ? `workspaces/${segment(owner(a))}/projects` : "projects", a);
      if (!cloud && scope.enabled) result.values = result.values.filter(row => scope.namespaceAllowed(row.key));
      return result;
    });

  tool("repositories", "list_repositories", "List repositories in a Bitbucket project or workspace and return a continuation cursor.",
    { ...namespace, ...paging }, async a => {
      const result = await page(repositories(a), a);
      if (scope.enabled) result.values = result.values.filter(row => scope.permitsRepository(row, owner(a)));
      return result;
    });

  tool("repositories", "get_repository", "Get Bitbucket repository details, including the default branch when available.", repo, a => {
    const route = repository(a);
    return get(route, route + "/");
  });

  for (const kind of ["branches", "tags"] as const) {
    tool("code", `list_${kind}`, `List ${kind} in a Bitbucket repository.`, { ...repo, ...paging }, a => {
      const route = repository(a);
      return page(`${route}/${cloud ? "refs/" : ""}${kind}`, a, {}, route + "/");
    });
  }

  tool("code", "list_commits", "List Bitbucket commits reachable from a Git ref or from the repository's branches.",
    { ...repo, ref: ref.optional(), ...paging }, a => {
      const route = repository(a);
      return page(route + "/commits", a, cloud ? { include: a.ref } : { until: a.ref }, route + "/");
    });

  tool("code", "get_commit", "Get a Bitbucket commit by hash.", { ...repo, commit }, a => {
    const route = repository(a);
    return get(`${route}/${cloud ? "commit" : "commits"}/${segment(a.commit)}`, route + "/");
  });

  tool("code", "list_files", cloud ? "List files and subdirectories directly beneath a directory at a Git ref." :
    "List file paths recursively under a directory at a Git ref.", { ...repo, ref, path: path.optional(), ...paging }, async a => {
    const repo = repository(a);
    const directory = a.path === undefined ? "" : encodeFilePath(a.path.replace(/\/$/, ""));
    const location = cloud ? `src/${await cloudRevision(repo, a.ref)}/${directory}` : directory ? `files/${directory}` : "files";
    return page(`${repo}/${location}`, a, cloud ? {} : { at: a.ref }, repo + "/");
  });

  tool("code", "get_file_content", "Read a UTF-8 file from a Bitbucket repository at a Git ref.", { ...repo, ref, path }, async a => {
    const repo = repository(a);
    const file = encodeFilePath(a.path);
    const location = cloud ? `src/${await cloudRevision(repo, a.ref)}/${file}` : `raw/${file}`;
    const bytes = await api.request(`${repo}/${location}`, { bytes: true, query: cloud ? {} : { at: a.ref }, redirectWithin: repo + "/" });
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (text.includes("\0")) throw new Error();
      return text;
    } catch { throw new Error("The Bitbucket file is not UTF-8 text."); }
  });

  tool("code", "get_diff", "Get a unified diff between Git revisions. Omit base_ref to compare a commit with its first parent.",
    { ...repo, ref, base_ref: ref.optional() }, async a => {
      const repo = repository(a);
      if (!cloud) return api.request(repo + "/diff", { text: true, query: { until: a.ref, since: a.base_ref }, redirectWithin: repo + "/" });
      const target = await cloudRevision(repo, a.ref);
      const source = a.base_ref ? await cloudRevision(repo, a.base_ref) : undefined;
      return api.request(`${repo}/diff/${target}${source ? `..${source}` : ""}`, { text: true, redirectWithin: repo + "/" });
    });

  tool("pull_requests", "list_pull_requests", "List incoming Bitbucket pull requests by state. Defaults to OPEN.",
    { ...repo, state: z.enum(["OPEN", "MERGED", "DECLINED"]).default("OPEN"), ...paging }, async a => {
      const repo = repository(a);
      const result = await page(pullRequests(repo), a, { state: a.state, direction: cloud ? undefined : "INCOMING" }, repo + "/");
      if (scope.enabled) result.values = result.values.filter(scope.permitsPullRequest);
      return result;
    });

  tool("pull_requests", "get_pull_request", "Get details for a Bitbucket pull request.", pr, a => {
    const repo = repository(a);
    return currentPullRequest(pullRequest(repo, a.pull_request_id), repo + "/");
  });

  tool("pull_requests", "get_pull_request_diff", "Read the unified diff of a Bitbucket pull request.", pr, async a => {
    const repo = repository(a);
    const route = await checkedPullRequest(a, repo);
    return api.request(route + (cloud ? "/diff" : ".diff"), { text: true, redirectWithin: repo + "/" });
  });

  for (const [name, description, cloudPath, dcPath] of [
    ["changes", "List the changed files in a Bitbucket pull request.", "diffstat", "changes"],
    ["commits", "List commits in a Bitbucket pull request.", "commits", "commits"],
    ["activity", "List review and comment activity on a Bitbucket pull request.", "activity", "activities"],
    ["comments", cloud ? "List comments on a Bitbucket pull request." :
      "List Bitbucket pull request comments for a file. Use activity for overall discussion.", "comments", "comments"],
  ]) {
    tool("pull_requests", `list_pull_request_${name}`, description,
      { ...pr, ...paging, ...(!cloud && name === "comments" ? { path } : {}) }, async a => {
        const repo = repository(a);
        const route = await checkedPullRequest(a, repo);
        if (a.path !== undefined) encodeFilePath(a.path);
        return page(`${route}/${cloud ? cloudPath : dcPath}`, a, { path: a.path }, repo + "/");
      });
  }

  tool("pull_requests", "create_pull_request", "Open a Bitbucket pull request between two branches in the same repository.", {
    ...repo, source_branch: ref, target_branch: ref, title: z.string().min(1), description: z.string().optional(),
  }, a => {
    const repo = repository(a);
    const source = branchName(a.source_branch);
    const target = branchName(a.target_branch);
    if (source === target) throw new Error("Choose distinct source and target branches.");
    const repositoryRef = { slug: a.repo_slug, project: { key: owner(a) } };
    const refs = cloud ? { source: { branch: { name: source } }, destination: { branch: { name: target } } } : {
      fromRef: { id: `refs/heads/${source}`, repository: repositoryRef }, toRef: { id: `refs/heads/${target}`, repository: repositoryRef },
    };
    return api.request(pullRequests(repo), { method: "POST", body: { title: a.title, description: a.description, ...refs } });
  }, true);

  tool("pull_requests", "add_pull_request_comment", "Post a general Bitbucket pull request comment or reply to an existing comment.", {
    ...pr, text: z.string().min(1), parent_id: z.number().int().positive().optional(),
  }, async a => {
    const route = await checkedPullRequest(a, repository(a));
    const parent = a.parent_id === undefined ? undefined : { id: a.parent_id };
    return api.request(route + "/comments", { method: "POST", body: cloud ? { content: { raw: a.text }, parent } : { text: a.text, parent } });
  }, true);

  tool("pull_requests", "approve_pull_request", "Approve a Bitbucket pull request as the authenticated user.", cloud ? pr : {
    ...pr, user_slug: slug.describe("Slug of the authenticated Bitbucket Data Center user."),
    last_reviewed_commit: commit.describe("Reviewed source commit from fromRef.latestCommit."),
  }, async a => {
    const route = await checkedPullRequest(a, repository(a));
    if (cloud) return api.request(route + "/approve", { method: "POST" });
    return api.request(`${route}/participants/${segment(a.user_slug)}`, {
      method: "PUT", body: { status: "APPROVED", lastReviewedCommit: a.last_reviewed_commit },
    });
  }, true);

  tool("pull_requests", "decline_pull_request", "Decline an open Bitbucket pull request.", versioned, async a => {
    const route = await checkedPullRequest(a, repository(a));
    return api.request(route + "/decline", { method: "POST", query: cloud ? {} : { version: a.version } });
  }, true);

  if (!cloud) tool("pull_requests", "check_pull_request_merge", "Check Data Center pull request mergeability and vetoes.", pr, async a => {
    const repo = repository(a);
    return get(`${await checkedPullRequest(a, repo)}/merge`, repo + "/");
  });

  tool("pull_requests", "merge_pull_request", "Merge an open Bitbucket pull request using repository settings. Cloud may queue the merge.",
    versioned, async a => {
      const route = `${await checkedPullRequest(a, repository(a))}/merge`;
      const result = await api.request(route, { method: "POST", query: cloud ? {} : { version: a.version }, acceptedLocation: cloud });
      if (!cloud || result?.status !== 202) return result;
      const prefix = `${route}/task-status/`;
      let id: string | null = null;
      if (result.location) {
        try {
          const target = api.relativeLink(result.location).split("?", 1)[0].replace(/\/$/, "");
          if (target.startsWith(prefix)) id = taskId.safeParse(decodeURIComponent(target.slice(prefix.length))).data ?? null;
        } catch { /* The merge was accepted even if the status link is unavailable. */ }
      }
      return { status: "accepted", task_id: id, ...(!id ? { message: "Use bitbucket_get_pull_request to check the merge." } : {}) };
    }, true);

  if (cloud) tool("pull_requests", "get_merge_status", "Check a queued Bitbucket Cloud merge using the returned task_id.",
    { ...pr, task_id: taskId }, async a => {
      const repo = repository(a);
      const route = await checkedPullRequest(a, repo);
      return get(`${route}/merge/task-status/${segment(a.task_id)}`, repo + "/");
    });

  return tools;
}
