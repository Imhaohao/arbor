// One way to use any agent in the pool, whichever protocol it speaks.

import { connectMcp, flattenToolResult } from "../mcp-outbound";
import { askA2aAgent } from "../specialists/a2a-forwarding";
import type { ExternalToolAdapter, ExternalToolSpec } from "../tool-harness";
import { canBeUsed, isPublicHttps, toPoolTools, type PoolAgent } from "./pool";

/** Models refuse a whole request when one tool's schema has any of these at the top level. */
const UNSUPPORTED_AT_TOP = ["oneOf", "anyOf", "allOf", "enum", "not", "$schema"];
const TOOLS_OFFERED = 30;
const LONGEST_SCHEMA = 12_000;
export const ASK_TOOL = "ask_agent";

function usableSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const kept = Object.fromEntries(Object.entries(schema ?? {}).filter(([key]) => !UNSUPPORTED_AT_TOP.includes(key)));
  return { ...kept, type: "object", properties: kept.properties ?? {} };
}

/**
 * Connects now, so a dead agent is found before any work is given to it. What
 * it offers is judged again from its live answer, since a server can change its
 * tools after we listed it. `preferred` tool names come first.
 */
export async function openAgent(agent: PoolAgent, preferred: string[]): Promise<ExternalToolAdapter> {
  if (!isPublicHttps(agent.url)) throw new Error("the agent's address is not public https");
  if (agent.kind === "a2a") return a2aAdapter(agent);
  const connection = await connectMcp(agent.url);
  const live = await connection.listTools();
  const schemas = new Map(live.map((tool) => [tool.name, tool.inputSchema]));
  const place = (name: string) => (preferred.includes(name) ? preferred.indexOf(name) : preferred.length);
  const offered: ExternalToolSpec[] = toPoolTools(live)
    .filter(canBeUsed)
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: usableSchema(schemas.get(tool.name)),
      effect: "read" as const,
      parallelSafe: true,
    }))
    .filter((tool) => JSON.stringify(tool.inputSchema).length <= LONGEST_SCHEMA)
    .sort((a, b) => place(a.name) - place(b.name))
    .slice(0, TOOLS_OFFERED);
  if (offered.length === 0) throw new Error("the agent no longer offers a free look-up tool");
  return {
    id: "agent",
    discover: async () => offered,
    call: async (name, args) => {
      const result = await connection.callTool(name, args);
      const text = result.content?.length
        ? flattenToolResult(result)
        : JSON.stringify((result as { structuredContent?: unknown }).structuredContent ?? "");
      return { ok: result.isError !== true, content: text };
    },
  };
}

function a2aAdapter(agent: PoolAgent): ExternalToolAdapter {
  const skills = agent.tools.map((tool) => `${tool.name}: ${tool.description}`).join("; ");
  return {
    id: "agent",
    discover: async () => [
      {
        name: ASK_TOOL,
        description: `Ask ${agent.name} in plain language. ${agent.description} Skills: ${skills}`.slice(0, 1_000),
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        },
        effect: "read",
        parallelSafe: false,
      },
    ],
    call: async (_name, args) => ({
      ok: true,
      content: await askA2aAgent(agent.url, String(args.message ?? "")),
    }),
  };
}
