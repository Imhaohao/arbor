// The pool: every agent we know about, whether it answers today without a key,
// and the tools it really offers. A listing's own description is not trusted for
// routing; its live tool list is.

import { connectMcp, McpHttpError, type RemoteMcpTool } from "../mcp-outbound";

export type AgentStatus = "live" | "needs_key" | "paid" | "timeout" | "down";
export type AgentKind = "mcp" | "a2a";

export interface PoolListing {
  id: string;
  name: string;
  description: string;
  url: string;
  kind: AgentKind;
  cardUrl?: string;
}

export interface PoolTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  /** True when the tool only looks things up. */
  readOnly: boolean;
}

export interface PoolAgent extends PoolListing {
  status: AgentStatus;
  error?: string;
  latencyMs: number;
  tools: PoolTool[];
}

const PRIVATE_HOST =
  /^(localhost|.*\.(local|internal|localhost|home|lan)|\d{1,3}(\.\d{1,3}){3}|\[.*\])$/i;

/** Listings come from strangers, so never let one point us at a local address. */
export function isPublicHttps(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && hostname.includes(".") && !PRIVATE_HOST.test(hostname);
  } catch {
    return false;
  }
}

const CHANGES_SOMETHING =
  /(^|[_\-. ])(add|approve|archive|assign|book|buy|cancel|checkout|close|commit|confirm|create|deploy|delete|disable|drop|edit|enable|execute|fund|insert|invite|merge|mint|modify|move|order|pay|place|post|publish|purchase|push|put|register|remove|rename|report|request|reserve|revoke|save|schedule|send|set|sign|start|stop|store|submit|swap|transfer|trigger|update|upload|upsert|withdraw|write)([_\-. ]|$)/i;

const LOOKS_SOMETHING_UP =
  /^(ask|browse|calculate|check|compare|convert|count|describe|explain|fetch|find|get|inspect|list|lookup|query|read|resolve|search|show|validate|view)([_\-. ]|$)/i;

/** Takes the server's word when it gives one; otherwise goes by the verb in the name. */
export function isReadOnlyTool(tool: RemoteMcpTool): boolean {
  if (tool.annotations?.readOnlyHint !== undefined) return tool.annotations.readOnlyHint;
  if (tool.annotations?.destructiveHint === true) return false;
  const name = tool.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return LOOKS_SOMETHING_UP.test(name) || !CHANGES_SOMETHING.test(name);
}

function toPoolTool(tool: RemoteMcpTool): PoolTool {
  return {
    name: tool.name,
    description: (tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 900),
    inputSchema: tool.inputSchema,
    readOnly: isReadOnlyTool(tool),
  };
}

export function classifyFailure(error: unknown): AgentStatus {
  if (error instanceof McpHttpError) {
    if (error.status === 401 || error.status === 403) return "needs_key";
    if (error.status === 402) return "paid";
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const message = error instanceof Error ? error.message : String(error);
  return /unauthori[sz]ed|api[ _-]?key|access token|not authenticated/i.test(message) ? "needs_key" : "down";
}

const CHARGES_PER_CALL =
  /x402|\bMPP\b|pay[- ]per[- ](call|use|query|request)|payment required|paid (mcp )?tool|\d( USDC)?\s*(\/|per )\s*(successful )?(call|query|request)/i;

export function chargesPerCall(text: string): boolean {
  return CHARGES_PER_CALL.test(text);
}

/** We route only to tools that look something up for free. */
export function canBeUsed(tool: PoolTool): boolean {
  return tool.readOnly && !chargesPerCall(tool.description);
}

async function inspectMcp(listing: PoolListing): Promise<Pick<PoolAgent, "status" | "tools">> {
  const connection = await connectMcp(listing.url);
  const tools = (await connection.listTools()).map(toPoolTool);
  const charges = chargesPerCall(`${listing.name} ${listing.description}`);
  return { status: charges ? "paid" : "live", tools };
}

interface CardShape {
  description?: string;
  security?: unknown[];
  skills?: Array<{ id?: string; name?: string; description?: string; tags?: string[] }>;
}

async function inspectA2a(listing: PoolListing): Promise<Pick<PoolAgent, "status" | "tools">> {
  const cardUrl = listing.cardUrl ?? new URL("/.well-known/agent-card.json", listing.url).href;
  if (!isPublicHttps(cardUrl)) throw new Error("card address is not public https");
  const res = await fetch(cardUrl, { signal: AbortSignal.timeout(8_000), redirect: "error" });
  if (!res.ok) throw new McpHttpError(res.status, "");
  const card = (await res.json()) as CardShape;
  const charges = chargesPerCall(JSON.stringify(card));
  const needsKey = Array.isArray(card.security) && card.security.length > 0;
  return {
    status: needsKey ? "needs_key" : charges ? "paid" : "live",
    tools: (card.skills ?? []).map((skill) => ({
      name: skill.name ?? skill.id ?? "skill",
      description: [skill.description, (skill.tags ?? []).join(", ")].filter(Boolean).join(" ").slice(0, 900),
      readOnly: true,
    })),
  };
}

export async function inspectAgent(listing: PoolListing): Promise<PoolAgent> {
  const started = Date.now();
  try {
    if (!isPublicHttps(listing.url)) throw new Error("address is not public https");
    const found = await (listing.kind === "mcp" ? inspectMcp(listing) : inspectA2a(listing));
    return { ...listing, ...found, latencyMs: Date.now() - started };
  } catch (error) {
    return {
      ...listing,
      status: classifyFailure(error),
      error: (error instanceof Error ? error.message : String(error)).slice(0, 160),
      latencyMs: Date.now() - started,
      tools: [],
    };
  }
}

/** A timeout or dropped connection may be our own network under load, not the agent. */
function mayBeOurFault(agent: PoolAgent): boolean {
  return agent.status === "timeout" || agent.error === "fetch failed";
}

/** Checks everyone, then gives those that may have failed because of our own load a second, calmer try. */
export async function inspectAll(
  listings: PoolListing[],
  concurrency: number,
  onProgress?: (done: number) => void,
): Promise<PoolAgent[]> {
  const results = new Array<PoolAgent>(listings.length);
  const check = async (positions: number[], width: number, progress?: (done: number) => void) => {
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < positions.length) {
        const position = positions[next++];
        results[position] = await inspectAgent(listings[position]);
        progress?.(++done);
      }
    };
    await Promise.all(Array.from({ length: Math.min(width, positions.length) }, worker));
  };
  await check([...listings.keys()], concurrency, onProgress);
  await check([...listings.keys()].filter((position) => mayBeOurFault(results[position])), Math.ceil(concurrency / 4));
  return results;
}

/** The part of a host name its owner controls, so one owner's servers count as one. */
export function ownerOf(url: string): string {
  const { hostname } = new URL(url);
  const parts = hostname.split(".");
  const shared = /(workers\.dev|vercel\.app|run\.app|onrender\.com|fly\.dev|railway\.app|smithery\.ai|co\.uk|com\.au)$/;
  return parts.slice(shared.test(hostname) ? -3 : -2).join(".");
}
