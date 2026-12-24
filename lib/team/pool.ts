// The pool: every agent we know about, whether it answers today without a key,
// and the tools it really offers. A listing's own description is not trusted for
// routing; its live tool list is.

import { readJson } from "../limited-body";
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
  /** Names of its inputs. The full schema is read from the live server when the tool is used. */
  inputs: string[];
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

const LOOKS_UP =
  /^(analy[sz]e|ask|browse|calc|calculate|check|compare|compute|convert|count|define|describe|detect|diff|estimate|evaluate|explain|explore|extract|fetch|find|get|identify|inspect|list|look|lookup|match|parse|preview|query|rank|read|resolve|retrieve|score|search|show|summari[sz]e|translate|validate|verify|view)$/;
const SAYS_IT_LOOKS_UP =
  /^\W*(answers?|browse|calculates?|checks?|compares?|computes?|converts?|current|estimates?|fetch(es)?|finds?|gets?|gives?|latest|lists?|live|looks? up|lookup|quer(y|ies)|reads?|retrieves?|returns?|search(es)?|shows?)\b/i;
const CHANGES_SOMETHING =
  /^(add|apply|approve|archive|assign|burn|buy|cancel|checkout|claim|commit|create|deploy|delete|destroy|disable|drop|edit|enable|execute|fund|insert|install|invite|kill|merge|mint|modify|move|pay|publish|purchase|purge|push|put|reboot|register|remove|rename|replace|reply|reset|restart|revoke|run|save|send|shutdown|submit|swap|terminate|trigger|unsubscribe|update|upload|upsert|vote|wipe|withdraw|write)$/;
/** Things as often as acts: "get_post" reads one, "post_message" sends one. */
const ACTS_WHEN_FIRST =
  /^(book|clear|close|comment|confirm|follow|grant|launch|like|open|order|place|post|record|release|report|request|reserve|schedule|set|share|sign|start|stop|store|transfer)$/;
/** "Post a public answer", but not "Run a search". */
const SAYS_IT_CHANGES =
  /^\W*(adds?|approves?|archives?|buys?|cancels?|creates?|deletes?|deploys?|edits?|inserts?|installs?|modif(y|ies)|pays?|posts?|publish(es)?|purchases?|registers?|removes?|renames?|replaces?|sends?|updates?|uploads?|writes?)\s+(an?|the|your|new|one|or|and|to|data|files?|messages?)\b/i;

function wordsIn(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * A tool that admits to changing things is out, and one that states it only
 * reads is in. Without a statement, it needs clear signs of looking something
 * up and none of changing anything.
 */
export function isReadOnlyTool(tool: RemoteMcpTool): boolean {
  const { readOnlyHint, destructiveHint } = tool.annotations ?? {};
  if (readOnlyHint === false || destructiveHint === true) return false;
  if (readOnlyHint === true) return true;
  const words = wordsIn(tool.name);
  if (words.some((word) => CHANGES_SOMETHING.test(word)) || ACTS_WHEN_FIRST.test(words[0] ?? "")) return false;
  if (SAYS_IT_CHANGES.test(tool.description ?? "")) return false;
  return words.some((word) => LOOKS_UP.test(word)) || SAYS_IT_LOOKS_UP.test(tool.description ?? "");
}

const LONGEST_TOOL_NAME = 128;
const MOST_TOOLS = 500;

export function toPoolTools(tools: RemoteMcpTool[]): PoolTool[] {
  return tools
    .filter((tool) => typeof tool.name === "string" && tool.name.length <= LONGEST_TOOL_NAME)
    .slice(0, MOST_TOOLS)
    .map((tool) => ({
      name: tool.name,
      description: String(tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 900),
      inputs: Object.keys((tool.inputSchema?.properties as Record<string, unknown>) ?? {})
        .slice(0, 20)
        .map((input) => input.slice(0, 40)),
      readOnly: isReadOnlyTool(tool),
    }));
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
  const tools = toPoolTools(await connection.listTools());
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
  const card = await readJson<CardShape>(res);
  const charges = chargesPerCall(JSON.stringify(card));
  const needsKey = Array.isArray(card.security) && card.security.length > 0;
  return {
    status: needsKey ? "needs_key" : charges ? "paid" : "live",
    tools: (card.skills ?? []).map((skill) => ({
      name: String(skill.name ?? skill.id ?? "skill").slice(0, LONGEST_TOOL_NAME),
      description: [skill.description, (skill.tags ?? []).join(", ")].filter(Boolean).join(" ").slice(0, 900),
      inputs: [],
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
