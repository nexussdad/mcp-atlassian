import { z } from "zod";
import type { Dispatcher } from "undici";
import { Api, segment, type Tool } from "./core.js";
import { register } from "./jira-tool.js";

const issueKey = z.string().min(1);
const form = { issue_key: issueKey, form_id: z.uuid() };
const answer = z.object({
  questionId: z.string().min(1),
  type: z.enum(["TEXT", "NUMBER", "DATE", "TIME", "SELECT", "MULTI_SELECT", "CHECKBOX", "USER", "MULTI_USER"]),
  value: z.unknown(),
}).strict();

function encodeAnswer({ type, value }: z.infer<typeof answer>): Record<string, unknown> {
  switch (type) {
    case "SELECT":
    case "MULTI_SELECT":
    case "CHECKBOX":
      return { choices: z.array(z.string()).parse(Array.isArray(value) ? value : [value]) };
    case "USER":
    case "MULTI_USER": {
      const users = z.array(z.object({ id: z.string().min(1), name: z.string() })).parse(Array.isArray(value) ? value : [value]);
      return { users };
    }
    case "DATE":
      return { date: z.iso.date().parse(typeof value === "number" ? new Date(value).toISOString().slice(0, 10) : value) };
    case "TIME":
      return { time: z.iso.time().parse(value) };
    case "NUMBER":
      return { text: String(z.number().parse(value)) };
    case "TEXT":
      return { text: z.string().parse(value) };
  }
}

export function jiraFormTools(cloudId: string | undefined, cloud: boolean,
  authorization: () => Promise<string>, jira: Api, dispatcher?: Dispatcher): Tool[] {
  const api = cloudId ? new Api("https://api.atlassian.com/jira/forms/cloud/" + segment(cloudId), authorization, { dispatcher }) : undefined;
  const path = (key: string, id?: string) => `issue/${segment(key)}/form` + (id ? "/" + segment(id) : "");
  const property = (key: string, id?: string) => "rest/api/2/issue/" + segment(key) + "/properties/proforma.forms" +
    (id ? "." + segment(id) : "");
  function formsApi(): Api {
    if (!api) throw new Error("Forms API requires ATLASSIAN_OAUTH_CLOUD_ID.");
    return api;
  }
  return [
    register("get_issue_proforma_forms", "List forms on a Jira Cloud issue.", { issue_key: issueKey }, async args => {
      const forms = cloud
        ? await formsApi().request(path(args.issue_key))
        : (await jira.request(property(args.issue_key))).value?.forms ?? [];
      return { success: true, forms, count: forms.length };
    }),
    register("get_proforma_form_details", "Get Jira Cloud form design, field IDs, and answers.", form,
      async args => cloud ? formsApi().request(path(args.issue_key, args.form_id))
        : (await jira.request(property(args.issue_key, args.form_id))).value),
    register("update_proforma_form_answers", "Save Jira Cloud form answers. Use choice IDs, YYYY-MM-DD dates, and {id,name} users. Update linked datetime fields via Jira.", {
      ...form, answers: z.array(answer).min(1),
    }, async args => {
      const answers = new Map<string, Record<string, unknown>>();
      for (const item of args.answers) {
        if (answers.has(item.questionId)) throw new Error("A form question appears more than once.");
        answers.set(item.questionId, encodeAnswer(item));
      }
      if (cloud) return formsApi().request(path(args.issue_key, args.form_id), { method: "PUT", body: { answers: Object.fromEntries(answers) } });
      const target = property(args.issue_key, args.form_id);
      const previous = (await jira.request(target)).value;
      if (!previous || typeof previous !== "object") throw new Error("Form not found.");
      return jira.request(target, { method: "PUT", body: { ...previous, answers: { ...previous.answers, ...Object.fromEntries(answers) } } });
    }, true),
  ];
}
