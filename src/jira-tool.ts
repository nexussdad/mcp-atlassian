import type { z } from "zod";
import type { Tool } from "./core.js";

export function register<S extends z.ZodRawShape>(
  name: string, description: string, input: S,
  run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>, write = false,
): Tool {
  return { name: `jira_${name}`, description, input, write, run };
}
