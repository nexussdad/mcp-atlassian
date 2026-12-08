import { z } from "zod";
import { Api, ApiError, segment, type RequestDispatcher, type Tool } from "./core.js";
import type { Row } from "./jira-models.js";
import { register } from "./jira-tool.js";

const issueKey = z.string().min(1);
const form = { issue_key: issueKey, form_id: z.uuid() };
const answer = z.object({ questionId: z.string(), type: z.string().default("TEXT"), value: z.unknown() });
const fields: Record<string, string> = {
  TEXT: "text", NUMBER: "number", DATE: "date", DATETIME: "date", TIME: "time",
  SELECT: "choices", MULTI_SELECT: "choices", CHECKBOX: "choices", USER: "users", MULTI_USER: "users",
};
const cloudRequired = "Forms API requires a cloud_id. For OAuth, this is automatically retrieved. For other auth types, provide it via ATLASSIAN_OAUTH_CLOUD_ID environment variable or X-Atlassian-Cloud-Id header.";

function encodeAnswer(item: z.output<typeof answer>) {
  const field = Object.hasOwn(fields, item.type) ? fields[item.type] : "text";
  let value = item.value;
  if (field === "date" && typeof value === "string") {
    const hasZone = /(?:Z|[+-]\d\d:?\d\d)$/i.test(value);
    const date = Date.parse(!hasZone && value.includes("T") ? value + "Z" : value);
    if (!Number.isFinite(date)) throw new Error(`Invalid datetime format for ${item.type} field: '${value}'. Expected ISO 8601 or an epoch timestamp in milliseconds.`);
    value = date;
  } else if (field === "date" && typeof value === "number") value = Math.trunc(value);
  if (["choices", "users"].includes(field) && !Array.isArray(value)) value = value ? [value] : [];
  return { [field]: value };
}

function formModel(row: Row, issue_key: string) {
  const date = typeof row.updated === "string" ? new Date(row.updated) : undefined;
  return { id: row.id ?? "", form_id: row.id ?? "", name: row.name ?? undefined,
    state: { status: row.submitted ? "s" : "o" }, fields: [], issue_key,
    updated: date && Number.isFinite(date.valueOf()) ? date.toISOString().replace(/\.000Z$/, "Z") : undefined,
    internal: row.internal ?? undefined, submitted: row.submitted ?? undefined, lock: row.lock ?? undefined, design: row.design ?? undefined };
}

export function jiraFormTools(cloudId: string | undefined, authorization: () => Promise<string>, dispatcher?: RequestDispatcher): Tool[] {
  const api = cloudId ? new Api("https://api.atlassian.com/jira/forms/cloud/" + segment(cloudId), authorization, { dispatcher, timeout: 30_000 }) : undefined;
  const path = (key: string, id?: string) => `issue/${segment(key)}/form` + (id ? "/" + segment(z.uuid().parse(id.trim()).toLowerCase()) : "");
  function formsApi() {
    if (!api) throw new Error(cloudRequired);
    return api;
  }
  function failure(error: unknown, issue_key: string, form_id?: string) {
    return { success: false, error: error instanceof Error ? error.message : String(error), issue_key, ...(form_id ? { form_id } : {}) };
  }
  return [
    register("get_issue_proforma_forms", "List forms on a Jira issue.", { issue_key: issueKey }, async args => {
      try {
        const data = await formsApi().request(path(args.issue_key));
        const forms = (Array.isArray(data) ? data : data?.forms ?? []).filter((row: unknown) => row && typeof row === "object" && !Array.isArray(row))
          .map((row: Row) => formModel(row, args.issue_key));
        return { success: true, forms, count: forms.length };
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return { success: true, forms: [], count: 0 };
        return failure(error, args.issue_key);
      }
    }),
    register("get_proforma_form_details", "Get Jira form design, field IDs, and answers.", form, async args => {
      try {
        const row = await formsApi().request(path(args.issue_key, args.form_id));
        return { success: true, form: formModel(row ?? {}, args.issue_key) };
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) error = new Error(`Form ${args.form_id} not found for issue ${args.issue_key}`);
        return failure(error, args.issue_key, args.form_id);
      }
    }),
    register("update_proforma_form_answers", "Save Jira form answers.", { ...form, answers: z.array(answer) }, async args => {
      try {
        const target = path(args.issue_key, args.form_id);
        const answers = Object.fromEntries(args.answers.map(item => [item.questionId, encodeAnswer(item)]));
        const result = await formsApi().request(target, { method: "PUT", body: { answers } });
        return { success: true, message: `Successfully updated form ${args.form_id} for issue ${args.issue_key}`,
          issue_key: args.issue_key, form_id: args.form_id, updated_fields: args.answers.length, result };
      } catch (error) { return failure(error, args.issue_key, args.form_id); }
    }, true),
  ];
}
