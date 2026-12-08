import { Api, segment } from "./core.js";

// Fail closed if an issue's current project or a comment's ownership is unclear.
// An old issue key can keep working after a move into a protected project.
export class JiraCommentPolicy {
  private readonly projects: Set<string>;
  constructor(private readonly client: Api, private readonly prefix: string, setting = "") {
    const keys = setting.split(",").map(key => key.trim().toUpperCase()).filter(Boolean);
    if (keys.some(key => !/^[A-Z][A-Z0-9_]*$/.test(key))) throw new Error("Invalid project in JIRA_INTERNAL_ONLY_PROJECTS");
    this.projects = new Set(keys);
  }

  private async resolve(key: string): Promise<{ guarded: boolean; key: string; id?: string }> {
    if (!this.projects.size) return { guarded: false, key };
    if (!/^(?:[A-Z][A-Z0-9_]*-\d+|\d+)$/i.test(key)) throw new Error("Provide a Jira issue key or ID.");
    const data = await this.client.request(`${this.prefix}/issue/${segment(key)}`, { query: { fields: "project" } });
    const project: unknown = data?.fields?.project?.key;
    if (typeof project !== "string" || !/^[A-Z][A-Z0-9_]*$/i.test(project) ||
        typeof data.key !== "string" || !/^[A-Z][A-Z0-9_]*-\d+$/i.test(data.key) ||
        typeof data.id !== "string" || !/^\d+$/.test(data.id)) {
      throw new Error("Jira did not identify the issue's current project and key.");
    }
    return {
      guarded: this.projects.has(project.toUpperCase()) || this.projects.has(key.split("-")[0].toUpperCase()),
      key: data.key, id: data.id,
    };
  }

  async add(key: string, publicComment: boolean | undefined): Promise<string> {
    const issue = await this.resolve(key);
    if (issue.guarded && publicComment !== false) {
      throw new Error("JIRA_INTERNAL_ONLY_PROJECTS requires an explicit internal note with public=false.");
    }
    return issue.key;
  }

  rejectCommentFields(fields: Record<string, unknown>): void {
    if (this.projects.size && Object.keys(fields).some(key => /^comments?$/i.test(key))) {
      throw new Error("Use jira_add_comment to post a comment while JIRA_INTERNAL_ONLY_PROJECTS is configured.");
    }
  }

  async edit(key: string, commentId: string, cloud: boolean): Promise<{ path: string; currentBody?: unknown }> {
    const issue = await this.resolve(key);
    const path = `${this.prefix}/issue/${segment(issue.key)}/comment/${segment(commentId)}`;
    if (!cloud && !this.projects.size) return { path };
    const comment = await this.client.request(path);
    if (this.projects.size) {
      const owner = /\/issue\/([^/]+)\/comment\/(\d+)$/.exec(new URL(comment.self).pathname);
      if (!owner || ![issue.key, issue.id].includes(owner[1]) || owner[2] !== commentId) {
        throw new Error("Could not verify the owner of the Jira comment.");
      }
      if (issue.guarded) {
        const visibility = await this.client.request(`rest/servicedeskapi/request/${segment(issue.key)}/comment/${segment(commentId)}`, { experimentalApi: true });
        if (visibility.public !== false) throw new Error("Only verified internal JSM notes may be edited in this project.");
      }
    }
    return { path, currentBody: comment.body };
  }
}

// Retain each attachment once when replacing text in a Cloud issue or comment.
// Jira can delete the underlying file if the last ADF media reference disappears.
export function retainMedia(target: unknown, original: unknown): void {
  if (original == null) return;
  const media: unknown[] = [];
  function visit(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const node = value as { type?: string; content?: unknown[] };
    if (node.type === "mediaGroup" || node.type === "mediaSingle") media.push(value);
    else if (node.type === "media" || node.type === "mediaInline") {
      throw new Error("This Jira document contains inline media. Edit it in Jira to preserve the attachment.");
    } else if (Array.isArray(node.content)) node.content.forEach(visit);
  }
  visit(original);
  if (!media.length) return;
  // When the caller supplies an explicit ADF document it may already carry its
  // own references. Refuse an ambiguous merge to avoid duplicating attachments.
  if (!target || typeof target !== "object" || !("content" in target) || !Array.isArray(target.content)) {
    throw new Error("Cannot clear a Jira document containing attachments.");
  }
  if (target.content.some(item => !item || item.type !== "paragraph" ||
    !Array.isArray(item.content) || item.content.some((node: { type?: string }) => node?.type !== "text"))) {
    throw new Error("Use a plain-text replacement or edit this attachment-bearing document in Jira.");
  }
  target.content.push(...media);
}
