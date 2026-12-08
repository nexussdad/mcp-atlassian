import { z } from "zod";
import { Api, ApiError, segment, type Tool } from "./core.js";
import { register } from "./jira-tool.js";
import { attachmentForm, decodeFile } from "./media.js";
import type { Row } from "./jira-models.js";

const id = z.string().regex(/^\d+$/);
const desk = "rest/servicedeskapi/servicedesk";
const paging = { start_at: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(50).default(50) };
const requestFields = z.record(z.string(), z.unknown());
const serviceDeskId = z.string().refine(value => Boolean(value.trim()), "Service desk ID is required");
const isRecord = (value: unknown): value is Row => Boolean(value && typeof value === "object" && !Array.isArray(value));

function integer(value: unknown, fallback?: number) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) return Number(value);
  return fallback;
}

function pageInfo(data: Row | null, count: number) {
  return {
    start: integer(data?.start, 0), limit: integer(data?.limit, 50), size: integer(data?.size, count),
    is_last_page: Boolean(data?.isLastPage ?? true),
    links: isRecord(data?._links) && Object.keys(data._links).length ? data._links : undefined,
  };
}

function queueModel(row: Row, restricted: boolean) {
  const fields = Array.isArray(row.fields) ? row.fields.filter(value => value != null).map(String) : [];
  return {
    id: String(row.id ?? ""), name: String(row.name ?? ""),
    issue_count: restricted ? undefined : integer(row.issueCount), jql: restricted ? undefined : row.jql || undefined,
    fields: fields.length ? fields : undefined,
    links: isRecord(row._links) && Object.keys(row._links).length ? row._links : undefined,
  };
}

function requestTypeField(field: Row) {
  return { field_id: String(field.fieldId ?? ""), name: String(field.name ?? ""), required: Boolean(field.required),
    supports_multiple: field.jiraSchema?.type === "array", description: field.description ? String(field.description) : undefined,
    visible: Object.hasOwn(field, "visible") ? Boolean(field.visible) : undefined,
    jira_schema: isRecord(field.jiraSchema) && Object.keys(field.jiraSchema).length ? field.jiraSchema : undefined,
    valid_values: Array.isArray(field.validValues) && field.validValues.length ? field.validValues : undefined,
    default_values: Array.isArray(field.defaultValues) && field.defaultValues.length ? field.defaultValues : undefined,
  };
}

function missingValue(value: unknown) {
  return value == null || (typeof value === "string" && !value.trim()) ||
    (Array.isArray(value) && !value.length) || (isRecord(value) && !Object.keys(value).length);
}

function requestFieldValue(field: ReturnType<typeof requestTypeField> | undefined, value: unknown) {
  if (!field?.jira_schema) return value;
  const { supports_multiple, jira_schema, valid_values } = field;
  const parts = typeof value === "string" ? value.split(",").map(part => part.trim()).filter(Boolean) : [value];
  const values = supports_multiple ? Array.isArray(value) ? value : parts.length ? parts : [value] : [value];
  const select = String(jira_schema.type).toLowerCase() === "option" || /select|radiobutton|checkbox/i.test(jira_schema.custom ?? "");
  const normalized = select && valid_values ? values.map(item => {
    const candidates = isRecord(item) ? [item.id, item.value, item.label, item.name] : [item];
    const matches = (text: unknown, candidate: unknown) => text != null && candidate != null &&
      String(text).trim().toLowerCase() === String(candidate).trim().toLowerCase();
    for (const candidate of candidates) {
      if (missingValue(candidate)) continue;
      for (const option of valid_values) {
        if (!isRecord(option)) continue;
        const optionId = option.id || option.value;
        const label = option.label || option.name;
        if (![optionId, option.value, label].some(text => matches(text, candidate))) continue;
        if (!missingValue(optionId)) return { id: String(optionId).trim() };
        if (!missingValue(label)) return { value: String(label).trim() };
      }
    }
    const examples = valid_values.slice(0, 6).map(option => isRecord(option) ? option.label || option.name || option.value : option).filter(x => x != null);
    throw new Error(`invalid select value for field '${field.name || field.field_id}' (${field.field_id}); allowed_values=${examples.join(", ") || "n/a"}${valid_values.length > 6 ? ", ..." : ""}`);
  }) : values;
  return supports_multiple ? normalized : normalized[0];
}

function jsmError(error: unknown) {
  let message = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiError && error.detail) {
    message = error.detail;
    try {
      const data = JSON.parse(error.detail);
      if (isRecord(data)) message = data.errorMessage ||
        (Array.isArray(data.errorMessages) ? data.errorMessages.join("; ") : "") ||
        (isRecord(data.errors) ? Object.entries(data.errors).map(([key, value]) => `${key}: ${value}`).join("; ") : "") || message;
    } catch { /* Jira may send plain text. */ }
  }
  const normalized = String(message).trim().replace(/\s+/g, " ");
  return normalized.length > 400 ? normalized.slice(0, 397) + "..." : normalized;
}

export function serviceDeskTools(client: Api, cloud: boolean, restricted: boolean, baseUrl: string): Tool[] {
  async function getRequestTypeFields(service_desk_id: string, request_type_id: string) {
    const data = await client.request(`${desk}/${segment(service_desk_id)}/requesttype/${segment(request_type_id)}/field`);
    if (!isRecord(data)) throw new Error("Unexpected response from the Jira request type fields endpoint.");
    return { service_desk_id, request_type_id,
      fields: Array.isArray(data.requestTypeFields) ? data.requestTypeFields.filter(isRecord).map(requestTypeField) : [],
      can_raise_on_behalf_of: Object.hasOwn(data, "canRaiseOnBehalfOf") ? Boolean(data.canRaiseOnBehalfOf) : undefined,
      can_add_request_participants: Object.hasOwn(data, "canAddRequestParticipants") ? Boolean(data.canAddRequestParticipants) : undefined,
    };
  }
  const tools = [
    register("get_request_types", "List a page of JSM request types.", {
      service_desk_id: serviceDeskId, ...paging,
    }, async args => {
      const data = await client.request(`${desk}/${segment(args.service_desk_id)}/requesttype`, { query: { start: args.start_at, limit: args.limit } });
      if (!isRecord(data)) throw new Error("Unexpected response from the Jira request types endpoint.");
      const rows: Row[] = Array.isArray(data.values) ? data.values.filter(isRecord) : [];
      const requestTypes = rows.map(row => {
        const groups = Array.isArray(row.groupIds) ? row.groupIds.filter(value => value != null).map(String) : [];
        return { id: String(row.id ?? ""), name: String(row.name ?? ""), description: row.description ? String(row.description) : undefined,
          help_text: row.helpText ? String(row.helpText) : undefined, issue_type_id: row.issueTypeId == null ? undefined : String(row.issueTypeId),
          group_ids: groups.length ? groups : undefined, icon: isRecord(row.icon) && Object.keys(row.icon).length ? row.icon : undefined };
      });
      return { service_desk_id: args.service_desk_id, ...pageInfo(data, requestTypes.length), request_types: requestTypes };
    }),
    register("get_request_type_fields", "Get the required and optional fields for a JSM request type.", {
      service_desk_id: serviceDeskId, request_type_id: id,
    }, args => getRequestTypeFields(args.service_desk_id, args.request_type_id)),
    register("create_customer_request", "Create a JSM request with field IDs from jira_get_request_type_fields.", {
      service_desk_id: serviceDeskId, request_type_id: id, request_field_values: z.union([requestFields, z.string()]),
      raise_on_behalf_of: z.string().min(1).optional(), request_participants: z.union([z.array(z.string()), z.string()]).optional(),
      attachments: z.string().optional(), strict_on_behalf: z.boolean().default(false),
    }, async args => {
      const fields = typeof args.request_field_values === "string" ? requestFields.parse(JSON.parse(args.request_field_values)) : args.request_field_values;
      let participants = args.request_participants;
      if (typeof participants === "string") {
        participants = participants.trim().startsWith("[")
          ? z.array(z.string().min(1)).parse(JSON.parse(participants))
          : participants.split(",").map(item => item.trim()).filter(Boolean);
      }
      const files = args.attachments ? z.array(z.object({
        filename: z.string().trim().min(1), mime_type: z.string().trim().min(1).default("application/octet-stream"), base64: z.string().min(1),
      })).max(20).parse(JSON.parse(args.attachments)).map(file => ({
        name: file.filename, mime: file.mime_type, content: decodeFile(file.base64),
      })) : [];
      const form = new FormData();
      for (const file of files) form.append("file", attachmentForm(file.name, file.content, undefined, undefined, file.mime).get("file")!);
      const marker = (action: string) => `JSM_CUSTOMER_REQUEST_${action} service_desk_id=${args.service_desk_id} request_type_id=${args.request_type_id}`;
      const definitions = (await getRequestTypeFields(args.service_desk_id, args.request_type_id)).fields;
      const byId = new Map(definitions.filter(field => field.field_id).map(field => [field.field_id, field]));
      const missing = definitions.filter(field => field.field_id && field.required && field.visible !== false && missingValue(fields[field.field_id]));
      if (missing.length) throw new Error(`${marker("MISSING_REQUIRED_FIELDS")}: ${missing.map(f => `${f.name || f.field_id} (${f.field_id})`).join(", ")}`);
      const formatted = Object.entries(fields).filter(([, value]) => !missingValue(value)).map(([field, value]) => {
        try { return [field, requestFieldValue(byId.get(field), value)]; }
        catch (error) { throw new Error(`${marker("FIELD_ERROR")} field_id=${field}: ${jsmError(error)}`); }
      });
      const body = {
        serviceDeskId: args.service_desk_id, requestTypeId: args.request_type_id, requestFieldValues: Object.fromEntries(formatted),
        raiseOnBehalfOf: args.raise_on_behalf_of || undefined, requestParticipants: participants?.length ? participants : undefined,
      };
      const post = (path: string, body: unknown) =>
        client.request(path, { method: "POST", experimentalApi: true, captureError: true, body });
      const requestPath = "rest/servicedeskapi/request";
      const warnings: string[] = [];
      let mode = args.raise_on_behalf_of ? "created_on_behalf_of" : "created_direct";
      const created = await post(requestPath, body).catch(async (error: unknown) => {
        const detail = jsmError(error);
        const message = `${marker("HTTP_ERROR")}${error instanceof ApiError ? ` status=${error.status}` : ""}: ${detail}`;
        if (!args.raise_on_behalf_of || args.strict_on_behalf || !(error instanceof ApiError) ||
            ![400, 403].includes(error.status) || !/raiseonbehalfof|raise_on_behalf_of|on behalf|unknown user|user does not exist|invalid customer|customer account|permission to raise/i.test(detail)) throw new Error(message);
        warnings.push(`${marker("ON_BEHALF_FALLBACK")} raise_on_behalf_of='${args.raise_on_behalf_of}': ${message}`);
        mode = "created_as_agent_fallback";
        return post(requestPath, { ...body, raiseOnBehalfOf: undefined });
      });
      if (!isRecord(created)) throw new Error("Unexpected response from the Jira request create endpoint.");
      const requestKey = String(created.issueKey || created.key || "");
      try {
        if (files.length && requestKey) {
          const data = await client.request(desk + "/" + segment(args.service_desk_id) + "/attachTemporaryFile", {
            method: "POST", experimentalApi: true, captureError: true, form,
          });
          const ids = Array.isArray(data?.temporaryAttachments) ? data.temporaryAttachments.filter(isRecord)
            .filter((row: Row) => row.temporaryAttachmentId).map((row: Row) => String(row.temporaryAttachmentId)) : [];
          if (ids.length !== files.length) throw new Error("Temporary attachment API did not return an ID for every uploaded file");
          const attached = await post(requestPath + "/" + segment(requestKey) + "/attachment", { temporaryAttachmentIds: ids, public: true });
          if (!isRecord(attached)) throw new Error("Unexpected response from the Jira attachment endpoint.");
        }
        if (files.length && !requestKey) warnings.push(`${marker("ATTACH_SKIPPED")}: missing issue key for attachments`);
      } catch (error) {
        warnings.push(`${marker("ATTACH_ERROR")} issue_key=${requestKey} status=${error instanceof ApiError ? error.status : "None"}: ${jsmError(error)}`);
      }
      const link = created._links?.web || created._links?.self;
      const base = baseUrl.replace(/\/$/, "");
      const portal = typeof link === "string" && link ? (/^https?:\/\//.test(link) ? link : base + link) :
        requestKey ? `${base}/servicedesk/customer/portal/${args.service_desk_id}/${requestKey}` : "";
      return { request_id: String(created.id ?? created.issueId ?? ""), request_key: requestKey, portal_url: portal, created_mode: mode,
        on_behalf_user: args.raise_on_behalf_of || undefined, request_participants: participants?.length ? participants : undefined,
        warnings: warnings.length ? warnings : undefined, links: isRecord(created._links) && Object.keys(created._links).length ? created._links : undefined };
    }, true),
  ];
  function requireDataCenter() {
    if (cloud) throw new Error("Jira Service Desk queue reads are supported on Server and Data Center.");
  }
  return [
    ...tools,
    register("get_service_desk_for_project", "Find the JSM service desk belonging to a Jira project.", {
      project_key: z.string().regex(/^[a-z][a-z0-9_]*$/i),
    }, async args => {
      requireDataCenter();
      const key = args.project_key.toUpperCase();
      let start = 0;
      while (true) {
        const page = await client.request(desk, { query: { start, limit: 50 } }).catch(() => null);
        const values = isRecord(page) && Array.isArray(page.values) ? page.values : [];
        const found = values.find(item => isRecord(item) && String(item.projectKey ?? "").toUpperCase() === key);
        if (found) return { project_key: key, service_desk: {
          id: String(found.id ?? ""), project_key: String(found.projectKey ?? ""), project_name: String(found.projectName ?? ""),
          project_id: found.projectId != null ? String(found.projectId) : undefined,
          name: found.name || undefined, links: isRecord(found._links) && Object.keys(found._links).length ? found._links : undefined,
        } };
        if ((page?.isLastPage ?? true) || !values.length) return { project_key: key, service_desk: null };
        start += values.length;
      }
    }),
    register("get_service_desk_queues", "List JSM queues and issue counts on Data Center.", {
      service_desk_id: serviceDeskId, ...paging,
    }, async args => {
      requireDataCenter();
      const response = await client.request(`${desk}/${segment(args.service_desk_id)}/queue`, {
        query: { start: args.start_at, limit: args.limit, includeCount: true },
      }).catch(() => null);
      const rows = Array.isArray(response?.values) ? response.values.filter(isRecord) as Row[] : [];
      return { service_desk_id: args.service_desk_id, ...pageInfo(response, rows.length), queues: rows.map(row => queueModel(row, restricted)) };
    }),
    register("get_queue_issues", "List a page of issues in a Data Center JSM queue.", {
      service_desk_id: serviceDeskId, queue_id: id, ...paging, limit: z.number().int().min(1).default(50),
    }, async args => {
      requireDataCenter();
      const path = `${desk}/${segment(args.service_desk_id)}/queue/${segment(args.queue_id)}`;
      const meta = await client.request(path, { query: { includeCount: true } }).catch(() => null);
      const response = await client.request(path + "/issue", {
        query: { start: args.start_at, limit: args.limit },
      }).catch(() => null);
      const issues = Array.isArray(response?.values) ? response.values.filter(isRecord) : [];
      const queue = isRecord(meta) ? queueModel(meta, restricted) : undefined;
      if (restricted && queue && isRecord(response) && Object.keys(response).length) queue.issue_count = issues.length;
      return { service_desk_id: args.service_desk_id, queue_id: args.queue_id, ...pageInfo(response, issues.length), queue, issues };
    }),
  ];
}
