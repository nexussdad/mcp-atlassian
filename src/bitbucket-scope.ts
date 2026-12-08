export const bitbucketIdentifierPattern = /^[A-Za-z0-9_~.-]+$/;

export function bitbucketIdentifier(value: unknown): value is string {
  return typeof value === "string" && bitbucketIdentifierPattern.test(value) && value !== "." && value !== "..";
}

function selection(env: NodeJS.ProcessEnv, key: string, parts: number) {
  const values = (env[key] ?? "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  if (values.some(value => value.split("/").length !== parts || !value.split("/").every(bitbucketIdentifier))) {
    throw new Error(`Invalid ${key}.`);
  }
  return new Set(values);
}

export function bitbucketScope(env: NodeJS.ProcessEnv, cloud: boolean) {
  const namespaces = selection(env, cloud ? "BITBUCKET_WORKSPACES_FILTER" : "BITBUCKET_PROJECTS_FILTER", 1);
  const repositories = selection(env, "BITBUCKET_REPOSITORIES_FILTER", 2);
  const owners = new Set([...repositories].map(value => value.split("/")[0]));
  const enabled = namespaces.size > 0 || repositories.size > 0;

  function namespaceAllowed(value: unknown) {
    return bitbucketIdentifier(value) && (!namespaces.size || namespaces.has(value.toLowerCase())) &&
      (!owners.size || owners.has(value.toLowerCase()));
  }

  function repositoryAllowed(owner: unknown, slug: unknown) {
    return bitbucketIdentifier(slug) && namespaceAllowed(owner) &&
      (!repositories.size || repositories.has(`${owner}/${slug}`.toLowerCase()));
  }

  function permitsRepository(value: any, fallbackOwner?: string) {
    if (cloud && typeof value?.full_name === "string") {
      const parts = value.full_name.split("/");
      return parts.length === 2 && repositoryAllowed(parts[0], parts[1]);
    }
    return repositoryAllowed(cloud ? value?.workspace?.slug ?? fallbackOwner : value?.project?.key ?? fallbackOwner, value?.slug);
  }

  function permitsPullRequest(value: any) {
    if (!enabled) return true;
    const source = cloud ? value?.source : value?.fromRef;
    const destination = cloud ? value?.destination : value?.toRef;
    return permitsRepository(source?.repository) && permitsRepository(destination?.repository);
  }

  return { enabled, namespaceAllowed, repositoryAllowed, permitsRepository, permitsPullRequest };
}
