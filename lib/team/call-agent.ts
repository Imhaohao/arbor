// One way to use any agent in the pool, whichever protocol it speaks.

import { connectMcp, flattenToolResult } from "../mcp-outbound";
import { askA2aAgent } from "../specialists/a2a-forwarding";
import type { ExternalToolAdapter } from "../tool-harness";
import { canBeUsed, type PoolAgent, type PoolTool } from "./pool";

/** Models refuse a whole request when one tool's schema has any of these at the top level. */
const UNSUPPORTED_AT_TOP = ["oneOf", "anyOf", "allOf", "enum", "not", "$schema"];

function usableSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const kept = Object.fromEntries(Object.entries(schema ?? {}).filter(([key]) => !UNSUPPORTED_AT_TOP.includes(key)));
  return { ...kept, type: "object", properties: kept.properties ?? {} };
}

const TOOLS_OFFERED = 30;
export const ASK_TOOL = "ask_agent";

/**
 * Connects now, so a dead agent is found before any work is given to it, and
 * offers only look-up tools that the live server still has.
 */
export async function openAgent(agent: PoolAgent, preferred: PoolTool[]): Promise<ExternalToolAdapter> {
  if (agent.kind === "a2a") return a2aAdapter(agent);
  const connection = await connectMcp(agent.url);
  const liveNames = new Set((await connection.listTools()).map((tool) => tool.name));
  const rest = agent.tools.filter((tool) => canBeUsed(tool) && !preferred.includes(tool));
  const offered = [...preferred, ...rest].filter((tool) => liveNames.has(tool.name)).slice(0, TOOLS_OFFERED);
  if (offered.length === 0) throw new Error("the agent no longer offers the tools it was picked for");
  return {
    id: "agent",
    discover: async () =>
      offered.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: usableSchema(tool.inputSchema),
        effect: "read" as const,
        parallelSafe: true,
      })),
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
