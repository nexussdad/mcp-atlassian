import { z } from "zod";
import { Api, ApiError, segment, type Tool } from "./core.js";
import { register } from "./jira-tool.js";
import { attachmentForm, decodeFile } from "./media.js";

const id = z.string().regex(/^\d+$/);
const desk = "rest/servicedeskapi/servicedesk";
const paging = { start_at: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(50).default(50) };
const requestFields = z.record(z.string(), z.unknown());

export function serviceDeskTools(client: Api, cloud: boolean): Tool[] {
  const tools = [
    register("get_request_types", "List a page of JSM request types.", {
      service_desk_id: id, ...paging,
    }, args => client.request(`${desk}/${segment(args.service_desk_id)}/requesttype`, {
      experimentalApi: true, query: { start: args.start_at, limit: args.limit },
    })),
    register("get_request_type_fields", "Get the required and optional fields for a JSM request type.", {
      service_desk_id: id, request_type_id: id,
    }, args => client.request(`${desk}/${segment(args.service_desk_id)}/requesttype/${segment(args.request_type_id)}/field`, {
      experimentalApi: true,
    })),
    register("create_customer_request", "Create a JSM request with field IDs from jira_get_request_type_fields.", {
      service_desk_id: id, request_type_id: id, request_field_values: z.union([requestFields, z.string()]),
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
        filename: z.string().min(1), mime_type: z.string().min(1), base64: z.string(),
      })).max(20).parse(JSON.parse(args.attachments)).map(file => ({
        name: file.filename, mime: file.mime_type, content: decodeFile(file.base64),
      })) : [];
      const body = {
        serviceDeskId: args.service_desk_id, requestTypeId: args.request_type_id, requestFieldValues: fields,
        raiseOnBehalfOf: args.raise_on_behalf_of, requestParticipants: participants,
      };
      const post = (path: string, body: unknown) =>
        client.request(path, { method: "POST", experimentalApi: true, captureError: true, body });
      const requestPath = "rest/servicedeskapi/request";
      const warnings: string[] = [];
      let mode = args.raise_on_behalf_of ? "created_on_behalf_of" : "created_direct";
      const created = await post(requestPath, body).catch(async (error: unknown) => {
        if (!args.raise_on_behalf_of || args.strict_on_behalf || !(error instanceof ApiError) ||
            ![400, 403].includes(error.status) || !/raise\s+.*on behalf|raiseOnBehalfOf|on behalf of/i.test(error.detail ?? "")) throw error;
        warnings.push("Jira refused to raise the request on behalf of the requested user. Created as the authenticated account.");
        mode = "created_fallback";
        return post(requestPath, { ...body, raiseOnBehalfOf: undefined });
      });
      const requestKey = created.issueKey ?? created.key;
      try {
        if (files.length && requestKey) {
          const ids: string[] = [];
          for (const file of files) {
            const form = attachmentForm(file.name, file.content, undefined, undefined, file.mime);
            const data = await client.request(desk + "/" + segment(args.service_desk_id) + "/attachTemporaryFile", {
              method: "POST", experimentalApi: true, form,
            });
            const temporary = data.temporaryAttachments?.[0]?.temporaryAttachmentId;
            if (!temporary) throw new Error("Expected a Jira temporary attachment ID.");
            ids.push(temporary);
          }
          await post(requestPath + "/" + segment(requestKey) + "/attachment", { temporaryAttachmentIds: ids, public: true });
        }
      } catch {
        warnings.push("The request was created. Jira did not attach every file.");
      }
      return { ...created, issue_key: requestKey, created_mode: mode, ...(warnings.length ? { warnings } : {}) };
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
        const page = await client.request(desk, { experimentalApi: true, query: { start, limit: 50 } });
        const found = page.values.find((item: { projectKey: string }) => item.projectKey?.toUpperCase() === key);
        if (found || page.isLastPage || !page.values.length) return { project_key: key, service_desk: found ?? null };
        start += page.values.length;
      }
    }),
    register("get_service_desk_queues", "List JSM queues and issue counts on Data Center.", {
      service_desk_id: id, ...paging,
    }, args => {
      requireDataCenter();
      return client.request(`${desk}/${segment(args.service_desk_id)}/queue`, {
      experimentalApi: true, query: { start: args.start_at, limit: args.limit, includeCount: true },
      });
    }),
    register("get_queue_issues", "List a page of issues in a Data Center JSM queue.", {
      service_desk_id: id, queue_id: id, ...paging,
    }, args => {
      requireDataCenter();
      return client.request(`${desk}/${segment(args.service_desk_id)}/queue/${segment(args.queue_id)}/issue`, {
      experimentalApi: true, query: { start: args.start_at, limit: args.limit },
      });
    }),
  ];
}
