import { Ajv, type ValidateFunction } from "ajv";
import type { Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import definitions from "./tool-contracts.json" with { type: "json" };
import type { Tool } from "./core.js";

export const contracts: Readonly<Record<string, {tool: McpTool; tags: string[]}>> =
  definitions as unknown as Record<string, {tool: McpTool; tags: string[]}>;
const validators = new Map<string, ValidateFunction>();
const ajv = new Ajv({ useDefaults: true, strict: false, ownProperties: true, validateFormats: false });

function inputSchema(definition: McpTool["inputSchema"], env: NodeJS.ProcessEnv) {
  if (!env.JIRA_PROJECT_KEY_PATTERN && !env.JIRA_ISSUE_KEY_PATTERN) return definition;
  const schema = structuredClone(definition);
  for (const [name, spec] of Object.entries(schema.properties ?? {})) {
    const pattern = (name === "project_key" || name === "target_project_key")
      ? env.JIRA_PROJECT_KEY_PATTERN
      : name.endsWith("issue_key") || name === "epic_key" ? env.JIRA_ISSUE_KEY_PATTERN : undefined;
    if (!pattern || typeof spec !== "object" || !spec) continue;
    const field = spec as {pattern?: string; anyOf?: {type: string; pattern?: string}[]};
    if (field.anyOf) {
      for (const item of field.anyOf) if (item.type === "string") item.pattern = pattern;
    } else {
      field.pattern = pattern;
    }
  }
  return schema;
}

export function wireTool(tool: Tool, env: NodeJS.ProcessEnv): McpTool {
  const contract = contracts[tool.name]?.tool;
  if (contract) return { ...contract, inputSchema: inputSchema(contract.inputSchema, env) };
  return {
    name: tool.name, description: tool.description,
    inputSchema: z.toJSONSchema(z.object(tool.input).strict(), { target: "draft-7", io: "input", unrepresentable: "any" }) as McpTool["inputSchema"],
    annotations: { readOnlyHint: !tool.write },
  };
}

export function toolArguments(tool: Tool, definition: McpTool, input: Record<string, unknown>) {
  const key = tool.name + JSON.stringify(definition.inputSchema);
  let validate = validators.get(key);
  if (!validate) {
    const schema = structuredClone(definition.inputSchema);
    for (const property of Object.values(schema.properties ?? {})) {
      if (property && typeof property === "object" && "default" in property && property.default === null && "type" in property) {
        Object.assign(property, { nullable: true });
      }
    }
    validate = ajv.compile(schema);
    validators.set(key, validate);
  }
  const data = structuredClone(input);
  if (!validate(data)) {
    throw new Error("Invalid arguments for " + tool.name + ": " +
      validate.errors?.map(e => [e.instancePath, e.message].filter(Boolean).join(" ")).join("; "));
  }
  // The published contract defines the caller's defaults. TypeScript-only
  // handler defaults cover internal pagination arguments.
  const normalized = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== null));
  for (const [name, parser] of Object.entries(tool.input)) {
    if (normalized[name] === undefined) {
      const defaultValue = z.core.safeParse(parser, undefined);
      if (defaultValue.success && defaultValue.data !== undefined) normalized[name] = defaultValue.data;
    }
  }
  return normalized;
}
