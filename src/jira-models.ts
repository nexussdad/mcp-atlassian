import { jiraMarkdown } from "./jira-documents.js";

export type Row = Record<string, any>;

function available(value: unknown) {
  return value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && !value.length);
}

export function timestamp(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? value.slice(0, 19).replace("T", " ") : value;
}

export function jiraUser(user: Row) {
  return {
    display_name: user.displayName || user.name || "Unknown",
    ...(user.name ? { name: user.name } : {}),
    ...(user.emailAddress ? { email: user.emailAddress } : {}),
    ...(user.avatarUrls?.["48x48"] ? { avatar_url: user.avatarUrls["48x48"] } : {}),
    ...(user.accountId ? { account_id: user.accountId } : {}),
    ...(user.active !== undefined ? { active: user.active } : {}),
  };
}

export function jiraComment(comment: Row) {
  return {
    id: String(comment.id ?? ""),
    body: jiraMarkdown(comment.body),
    created: timestamp(comment.created),
    updated: timestamp(comment.updated),
    ...(comment.author ? { author: jiraUser(comment.author) } : {}),
    ...(comment.visibility ? { visibility: comment.visibility } : {}),
  };
}

export function jiraProject(p: Row) {
  return Object.fromEntries(Object.entries({
    id: String(p.id ?? ""), key: p.key, name: p.name,
    description: p.description, url: p.url, lead: p.lead && jiraUser(p.lead),
    project_type: p.projectTypeKey, archived: p.archived,
  }).filter(([, value]) => available(value)));
}

export function jiraVersion(v: Row) {
  return {
    id: String(v.id ?? ""), name: v.name,
    ...(v.description ? { description: v.description } : {}),
    ...(v.startDate ? { startDate: v.startDate } : {}),
    ...(v.releaseDate ? { releaseDate: v.releaseDate } : {}),
    released: v.released ?? false, archived: v.archived ?? false,
  };
}

export function jiraIssue(issue: Row, url: string, requested: string = "*all", displayNames = false): Row {
  const f = issue.fields ?? {};
  const keys = new Set(requested.split(",").map(x => x.trim().toLowerCase()));
  const includes = (name: string) => keys.has("*all") || keys.has(name.toLowerCase());
  const result: Row = { id: String(issue.id ?? ""), key: issue.key };
  const assign = (name: string, value: unknown, key = name) => {
    if (includes(key) && available(value)) result[name] = value;
  };
  if (includes("summary")) result.summary = f.summary ?? "";
  if (includes("url") && issue.self) result.url = issue.self;
  if (issue.key) result.browse_url = url.replace(/\/$/, "") + "/browse/" + encodeURIComponent(issue.key);
  for (const name of ["description", "environment"]) assign(name, jiraMarkdown(f[name]));
  for (const [source, out] of [["status", "status"], ["issuetype", "issue_type"], ["priority", "priority"]]) {
    if (f[source]?.name) assign(out, { name: f[source].name, ...(source === "status" && f[source].statusCategory?.name
      ? { category: f[source].statusCategory.name } : {}) }, source);
  }
  if (f.project) assign("project", jiraProject(f.project));
  if (f.resolution) assign("resolution", { id: f.resolution.id, name: f.resolution.name });
  assign("assignee", f.assignee ? jiraUser(f.assignee) : { display_name: "Unassigned" });
  if (f.reporter) assign("reporter", jiraUser(f.reporter));
  for (const name of ["created", "updated"]) assign(name, timestamp(f[name]));
  for (const name of ["duedate", "resolutiondate", "labels", "parent", "subtasks", "security", "worklog", "timetracking", "issuelinks"]) assign(name, f[name]);
  assign("components", f.components?.map((x: Row) => x.name ?? x));
  assign("fix_versions", f.fixVersions?.map(jiraVersion), "fixVersions");
  assign("versions", f.versions?.map(jiraVersion));
  assign("comments", f.comment?.comments?.map(jiraComment), "comment");
  assign("attachments", f.attachment?.map((a: Row) => ({
    id: String(a.id), filename: a.filename, size: a.size, mime_type: a.mimeType, url: a.content,
    created: timestamp(a.created), ...(a.author ? { author: jiraUser(a.author) } : {}),
  })), "attachment");
  if (issue.changelog?.histories?.length) result.changelogs = issue.changelog.histories;
  if (issue.renderedFields) result.rendered_fields = issue.renderedFields;
  for (const [id, value] of Object.entries(f)) {
    if (!id.startsWith("customfield_")) continue;
    const name = issue.names?.[id];
    if (!includes(id) && !includes(id.replace("customfield_", "cf_")) && (!name || !includes(name))) continue;
    const label = displayNames && name && !Object.hasOwn(result, name) && !["__proto__","constructor","prototype"].includes(name) ? name : id;
    result[label] = { value, ...(name && label === id ? { name } : {}) };
  }
  return result;
}

export function jiraIssueType(r: Row) {
  return { id: String(r.id ?? ""), name: r.name ?? "", description: r.description ?? null, subtask: r.subtask ?? false };
}

export function jiraCreateField(field: Row) {
  return {
    field_id: field.fieldId ?? field.key ?? field.id, name: field.name, required: field.required ?? false,
    ...(field.schema ? { schema: field.schema } : {}),
    ...(field.allowedValues ? { allowed_values: field.allowedValues } : {}),
    ...(field.defaultValue !== undefined ? { default_value: field.defaultValue } : {}),
    ...(field.operations ? { operations: field.operations } : {}),
  };
}
