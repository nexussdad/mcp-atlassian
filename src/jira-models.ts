import { jiraMarkdown } from "./jira-documents.js";

export type Row = Record<string, any>;
const localTime = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23", timeZoneName: "short",
});

function available(value: unknown) {
  return value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && !value.length);
}

export function timestamp(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  try {
    const input = jiraDateTime(value);
    if (input === "None") return value;
    const date = new Date(input.replace(" ", "T"));
    const parts = Object.fromEntries(localTime.formatToParts(date).map(part => [part.type, part.value]));
    return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${parts.timeZoneName || "UTC"}`;
  } catch { return value; }
}

export function jiraDateTime(value: unknown): string {
  if (!value) return "None";
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) {
    const millis = Number(value);
    if (millis < -62135596800000 || millis > 253402300799999) return "None";
    value = new Date(millis).toISOString();
  }
  if (typeof value !== "string") throw new Error(`Invalid date format: ${value}`);
  const iso = value.match(/^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(?::(\d\d))?(?:[.,](\d+))?)?\s*(Z|[+-]\d\d(?::?\d\d)?)?$/i);
  if (!iso) {
    if (!Number.isFinite(Date.parse(value))) throw new Error(`Invalid date format: ${value}`);
    const utc = new Date(value).toISOString();
    return jiraDateTime(/(?:[+-]\d{4}|(?:GMT|UTC))\b/i.test(value) ? utc : utc.slice(0, -1));
  }
  const [, date, time = "00:00", seconds = "00", fraction, zone] = iso;
  const micros = fraction?.slice(0, 6).padEnd(6, "0");
  const offset = zone?.toUpperCase() === "Z" ? "+00:00" : zone?.replace(":", "").padEnd(5, "0");
  const suffix = offset?.includes(":") ? offset : offset ? offset.slice(0, 3) + ":" + offset.slice(3) : "";
  const result = `${date} ${time}:${seconds}${micros && Number(micros) ? `.${micros}` : ""}${suffix === "-00:00" ? "+00:00" : suffix}`;
  if (!Number.isFinite(Date.parse(result.replace(" ", "T")))) throw new Error(`Invalid date format: ${value}`);
  return result;
}

export function jiraWorklog(worklog: Row) {
  return {
    id: worklog.id ?? null,
    comment: jiraMarkdown(worklog.comment),
    created: jiraDateTime(worklog.created),
    updated: jiraDateTime(worklog.updated),
    started: jiraDateTime(worklog.started),
    time_spent: worklog.timeSpent ?? "",
    time_spent_seconds: worklog.timeSpentSeconds ?? 0,
    author: worklog.author?.displayName ?? "Unknown",
  };
}

export function jiraTransition(transition: Row, expandFields: boolean) {
  const rawStatus = transition.to;
  const category = rawStatus?.statusCategory;
  const to = rawStatus && typeof rawStatus === "object" && !Array.isArray(rawStatus) ? {
    id: String(rawStatus.id ?? ""), name: rawStatus.name ?? "",
    statusCategory: category && typeof category === "object" ? {
      id: String(category.id ?? ""), key: category.key ?? "", name: category.name ?? "",
    } : undefined,
  } : undefined;
  const fields = expandFields ? Object.entries(transition.fields ?? {}).filter(([, field]) => (field as Row)?.required) : [];
  const required = fields.map(([key, raw]) => {
    const field = raw as Row;
    return { key, name: field.name ?? key, schema: field.schema,
      allowed_values: Array.isArray(field.allowedValues) ? field.allowedValues.map(value =>
        value && typeof value === "object" && !Array.isArray(value) && !value.name && value.value != null
          ? { ...value, name: value.value } : value) : undefined };
  });
  return {
    id: transition.id ?? "", name: transition.name ?? "", to,
    to_status: (to ? rawStatus.name : transition.to_status ?? transition.status) || undefined,
    has_screen: Boolean(transition.hasScreen), is_conditional: Boolean(transition.isConditional),
    required_fields: required.length ? required : undefined,
  };
}

export function jiraUser(user: Row) {
  const display_name = user?.displayName ?? "Unassigned";
  return {
    account_id: user?.accountId ?? null, display_name,
    name: user?.name || display_name, email: user?.emailAddress ?? null, avatar_url: user?.avatarUrls?.["48x48"] ?? null,
    ...(user?.key ? { key: user.key } : {}),
  };
}

export function jiraComment(comment: Row) {
  return {
    id: String(comment.id ?? ""),
    body: jiraMarkdown(comment.body),
    created: comment.created || undefined,
    updated: comment.updated || undefined,
    ...(comment.author ? { author: jiraUser(comment.author) } : {}),
  };
}

export function jiraProject(p: Row) {
  return { key: p.key ?? "", name: p.name ?? "", description: p.description || undefined, category: p.projectCategory?.name || undefined,
    avatar_url: p.avatarUrls?.["48x48"] || undefined, lead: p.lead ? jiraUser(p.lead) : undefined };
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

function status(value: Row) {
  const category = value.statusCategory;
  return { name: value.name ?? "Unknown", ...(category ? { category: category.name ?? "Unknown", color: category.colorName ?? "" } : {}) };
}

export function jiraLinkType(type: Row) {
  return { id: String(type.id ?? "0"), name: type.name ?? "Unknown", inward: type.inward ?? "", outward: type.outward ?? "", self: type.self || undefined };
}

function relatedIssue(issue: Row) {
  const fields = issue.fields;
  return { id: String(issue.id ?? "0"), key: issue.key ?? "", self: issue.self || undefined, fields: fields ? {
    summary: fields.summary ?? "", status: fields.status ? status(fields.status) : undefined,
    priority: fields.priority ? { name: fields.priority.name ?? "None" } : undefined,
    issuetype: fields.issuetype ? { name: fields.issuetype.name ?? "Unknown" } : undefined,
  } : undefined };
}

function issueLink(link: Row) {
  return { id: String(link.id ?? "0"), type: link.type ? jiraLinkType(link.type) : undefined,
    inward_issue: link.inwardIssue ? relatedIssue(link.inwardIssue) : undefined,
    outward_issue: link.outwardIssue ? relatedIssue(link.outwardIssue) : undefined };
}

export function jiraChangelog(row: Row) {
  const created = jiraDateTime(row.created);
  const items = Array.isArray(row.items) ? row.items.filter(item => item && typeof item === "object").map(item => ({
    field: item.field ?? "", fieldtype: item.fieldtype ?? "", from_string: item.fromString ?? undefined, to_string: item.toString ?? undefined,
    from_id: item.from ?? undefined, to_id: item.to ?? undefined,
  })) : [];
  return { items: items.length ? items : undefined, author: row.author ? jiraUser(row.author) : undefined,
    created: created === "None" ? undefined : created.replace(" ", "T") };
}

function customValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(customValue);
  if (value && typeof value === "object") {
    if ("value" in value) return value.value;
    if ("name" in value && "self" in value) return value.name;
  }
  return value;
}

export function displayFieldNames(base: Row, reserved: Iterable<string> = []) {
  const used = new Set([...Object.keys(base), ...reserved, "__proto__", "constructor", "prototype"]);
  const result = { ...base };
  for (const [id, field] of Object.entries(base)) {
    if (!id.startsWith("customfield_")) continue;
    const { name, value } = field;
    const key = typeof name === "string" && name && !used.has(name) ? name : id;
    delete result[id];
    result[key] = { value, field_id: id };
    used.add(key);
  }
  return result;
}

export function jiraIssue(issue: Row, url: string, requested: string = "*all", displayNames = false, cleanText = true): Row {
  const f = issue.fields ?? {};
  const keys = new Set(requested.split(",").map(x => x.trim().toLowerCase()));
  const includes = (name: string) => keys.has("*all") || keys.has(name.toLowerCase());
  const result: Row = { id: String(issue.id ?? "0"), key: issue.key ?? "" };
  const assign = (name: string, value: unknown, key = name) => {
    if (includes(key) && available(value)) result[name] = value;
  };
  if (includes("summary")) result.summary = f.summary ?? "";
  if (includes("url") && issue.self) result.url = issue.self;
  if (issue.key) result.browse_url = url.replace(/\/$/, "") + "/browse/" + encodeURIComponent(issue.key);
  for (const name of ["description", "environment"]) assign(name, !cleanText && typeof f[name] === "string" ? f[name] : jiraMarkdown(f[name]));
  if (f.status) assign("status", status(f.status));
  if (f.issuetype) assign("issue_type", { name: f.issuetype.name ?? "Unknown" }, "issuetype");
  if (f.priority) assign("priority", { name: f.priority.name ?? "None" });
  if (f.project) assign("project", jiraProject(f.project));
  if (f.resolution) assign("resolution", { id: f.resolution.id == null ? undefined : String(f.resolution.id), name: f.resolution.name ?? "Unknown" });
  assign("assignee", f.assignee ? jiraUser(f.assignee) : { display_name: "Unassigned" });
  if (f.reporter) assign("reporter", jiraUser(f.reporter));
  for (const name of ["created", "updated"]) assign(name, timestamp(f[name]));
  for (const name of ["duedate", "resolutiondate", "labels", "parent", "subtasks", "security", "worklog"]) assign(name, f[name]);
  if (f.timetracking) assign("timetracking", { original_estimate: f.timetracking.originalEstimate || undefined,
    remaining_estimate: f.timetracking.remainingEstimate || undefined, time_spent: f.timetracking.timeSpent || undefined });
  if (Array.isArray(f.issuelinks)) assign("issuelinks", f.issuelinks.filter(Boolean).map(issueLink));
  assign("components", f.components?.map((x: Row) => x.name ?? x));
  assign("fix_versions", f.fixVersions?.map((v: Row) => v.name).filter(Boolean), "fixVersions");
  assign("versions", f.versions?.map((v: Row) => v.name).filter(Boolean));
  assign("comments", f.comment?.comments?.map(jiraComment), "comment");
  assign("attachments", f.attachment?.map((a: Row) => ({
    filename: a.filename ?? "", size: Number(a.size) || 0, content_type: a.mimeType || undefined, url: a.content ?? null,
    created: a.created || undefined, thumbnail_url: a.thumbnail || undefined, author: a.author ? jiraUser(a.author) : undefined,
  })), "attachment");
  if (issue.changelog?.histories?.length) result.changelogs = issue.changelog.histories.map(jiraChangelog);
  if (issue.renderedFields) {
    const ids = new Set(result.comments?.map((item: Row) => item.id) ?? []);
    const rendered = Object.fromEntries(Object.entries(issue.renderedFields as Row).filter(([key, value]) => includes(key) && value)
      .map(([key, value]) => [key, key === "comment" ? (value.comments ?? []).filter((c: Row) => c.body && ids.has(String(c.id)))
        .map((c: Row) => ({ id: String(c.id), body: c.body })) : value]).filter(([, value]) => available(value)));
    if (Object.keys(rendered).length) result.rendered_fields = rendered;
  }
  for (const [id, value] of Object.entries(f)) {
    if (!id.startsWith("customfield_")) continue;
    const name = issue.names?.[id];
    if (!includes(id) && !includes(id.replace("customfield_", "cf_")) && (!name || !includes(name))) continue;
    result[id] = { value: customValue(value), ...(name ? { name } : {}) };
  }
  return displayNames ? displayFieldNames(result) : result;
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
