/**
 * Outbound MCP client — calls *remote* MCP servers (Reacher's, Nia's, etc.).
 *
 * Mirror image of `app/api/mcp/route.ts` (which serves our own MCP). This one
 * speaks the streamable-HTTP transport as a client so registered specialists
 * with `mcp_endpoint` set can have bid/execute forwarded to them.
 *
 * Stateless usage (no session-id tracking) — sufficient for tools/list +
 * tools/call against any compliant server.
 */

import { readChunks, readJson, readText } from "./limited-body";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export interface RemoteMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface ToolsListResult {
  tools: RemoteMcpTool[];
}

export interface ToolCallResult {
  content: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
  /**
   * The `Mcp-Session-Id` the server issued or echoed for this call, when it
   * uses one. Streamable-HTTP servers may be stateless, so this is absent far
   * more often than not — it is provenance, never a success condition. Callers
   * that need proof a tool actually ran should use the audited tool-call
   * record instead (see convex/auctions.ts's receipt rule).
   */
  sessionId?: string;
}

export interface McpRequestOptions {
  headers?: Record<string, string>;
  /**
   * When true, the caller is responsible for the Streamable-HTTP session
   * handshake (see `mcp_requires_session` in SpecialistConfig). This flag is
   * read by `discoverTools` / `callRemoteTool` to decide whether to capture
   * and echo `Mcp-Session-Id`. The low-level `rpcSession` always captures the
   * header; this only changes the orchestration above it.
   */
  requiresSession?: boolean;
}

let nextId = 1;

function redactUrlForLog(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = parsed.search ? "?[redacted]" : "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return url.replace(/\?.*$/, "?[redacted]");
  }
}

function parseJsonEnvelope<T>(
  text: string,
  url: string,
  method: string,
  source: string,
): JsonRpcResponse<T> {
  try {
    return JSON.parse(text) as JsonRpcResponse<T>;
  } catch (err) {
    const safeUrl = redactUrlForLog(url);
    throw new Error(
      `MCP ${method} → ${safeUrl} returned invalid ${source} JSON: ${
        err instanceof Error ? err.message : String(err)
      }; body=${text.slice(0, 200)}`,
    );
  }
}

/**
 * Single JSON-RPC round-trip. Returns the result plus any `Mcp-Session-Id`
 * the server issued (or echoed back). Pass `sessionId` to thread an existing
 * session onto this request.
 */
async function rpcSession<T>(
  url: string,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
  apiKey: string | undefined,
  options: McpRequestOptions | undefined,
  sessionId: string | undefined,
): Promise<{ result: T; sessionId?: string }> {
  const body: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params,
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  for (const [key, value] of Object.entries(options?.headers ?? {})) {
    if (value.trim()) headers[key] = value;
  }
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    const returnedSession = res.headers.get("mcp-session-id") ?? sessionId;
    const safeUrl = redactUrlForLog(url);
    if (!res.ok) {
      throw new Error(`MCP ${method} → ${safeUrl} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    // Some MCP servers return text/event-stream even for single-shot responses.
    const ct = res.headers.get("content-type") ?? "";
    let envelope: JsonRpcResponse<T>;
    if (ct.includes("text/event-stream")) {
      const text = await res.text();
      // Take the first `data:` line.
      const line = text.split("\n").find((l) => l.startsWith("data:"));
      if (!line) throw new Error(`MCP ${method} → ${safeUrl} SSE response had no data line`);
      envelope = parseJsonEnvelope<T>(line.slice(5).trim(), url, method, "SSE data");
    } else {
      const text = await res.text();
      envelope = parseJsonEnvelope<T>(text, url, method, "HTTP");
    }
    if (envelope.error) {
      throw new Error(
        `MCP ${method} error ${envelope.error.code}: ${envelope.error.message}`,
      );
    }
    return { result: envelope.result as T, sessionId: returnedSession ?? undefined };
  } finally {
    clearTimeout(timer);
  }
}

async function rpc<T>(
  url: string,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 15_000,
  apiKey?: string,
  options?: McpRequestOptions,
): Promise<T> {
  const { result } = await rpcSession<T>(
    url,
    method,
    params,
    timeoutMs,
    apiKey,
    options,
    undefined,
  );
  return result;
}

const INIT_PARAMS = {
  protocolVersion: "2024-11-05",
  clientInfo: { name: "agent-auction", version: "0.1.0" },
  capabilities: {},
} as const;

export async function discoverTools(
  url: string,
  apiKey?: string,
  options?: McpRequestOptions,
): Promise<RemoteMcpTool[]> {
  let sessionId: string | undefined;
  if (options?.requiresSession) {
    // Session-enforcing server: initialize MUST succeed and yields the session
    // id we have to echo on tools/list. Let failures propagate so the probe
    // reports them honestly.
    const init = await rpcSession(
      url,
      "initialize",
      { ...INIT_PARAMS },
      8_000,
      apiKey,
      options,
      undefined,
    );
    sessionId = init.sessionId;
  } else {
    // Conventional handshake first; many servers tolerate skipping but a few require it.
    try {
      await rpc(url, "initialize", { ...INIT_PARAMS }, 8_000, apiKey, options);
    } catch {
      // Tolerate servers that don't require initialize.
    }
  }
  const { result } = await rpcSession<ToolsListResult>(
    url,
    "tools/list",
    {},
    12_000,
    apiKey,
    options,
    sessionId,
  );
  return result.tools ?? [];
}

export async function callRemoteTool(
  url: string,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = 30_000,
  apiKey?: string,
  options?: McpRequestOptions,
): Promise<ToolCallResult> {
  let sessionId: string | undefined;
  if (options?.requiresSession) {
    // Establish a fresh session for this call so the server accepts tools/call.
    const init = await rpcSession(
      url,
      "initialize",
      { ...INIT_PARAMS },
      8_000,
      apiKey,
      options,
      undefined,
    );
    sessionId = init.sessionId;
  }
  const { result, sessionId: callSession } = await rpcSession<ToolCallResult>(
    url,
    "tools/call",
    { name, arguments: args },
    timeoutMs,
    apiKey,
    options,
    sessionId,
  );
  // Surface the session id rather than dropping it. A stateless server returns
  // none, which is normal and not an error; see ToolCallResult.sessionId.
  const observedSession = callSession ?? sessionId;
  return observedSession ? { ...result, sessionId: observedSession } : result;
}

/** Compact tool-call result text from MCP `content` blocks. */
export function flattenToolResult(r: ToolCallResult): string {
  return r.content
    .map((b) => (typeof b.text === "string" ? b.text : JSON.stringify(b)))
    .join("\n");
}

export interface McpConnection {
  listTools(): Promise<RemoteMcpTool[]>;
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<ToolCallResult>;
}

const LATEST_PROTOCOL_VERSION = "2025-06-18";

export class McpHttpError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`HTTP ${status}${detail ? `: ${detail}` : ""}`);
  }
}

function dataOf(event: string): string {
  return event
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
}

const EVENT_END = /\r?\n\r?\n/;

/** Reads a streamed reply until our own response arrives; servers may keep the stream open. */
async function readStreamedReply<T>(res: Response, id: number): Promise<JsonRpcResponse<T>> {
  const ours = (event: string): JsonRpcResponse<T> | undefined => {
    const data = dataOf(event);
    if (!data.startsWith("{")) return undefined;
    const message = JSON.parse(data) as JsonRpcResponse<T>;
    return message.id === id ? message : undefined;
  };
  // Kept in pieces, because joining a long unfinished event again for every small piece is slow.
  let unfinished: string[] = [];
  let tail = "";
  for await (const piece of readChunks(res)) {
    unfinished.push(piece);
    // A blank line can be split over pieces, so the last few characters are looked at again.
    if (!EVENT_END.test(tail + piece)) {
      tail = (tail + piece).slice(-3);
      continue;
    }
    const events = unfinished.join("").split(EVENT_END);
    unfinished = [events.pop()!];
    tail = unfinished[0].slice(-3);
    for (const event of events) {
      const reply = ours(event);
      if (reply) return reply;
    }
  }
  const last = ours(unfinished.join(""));
  if (last) return last;
  throw new Error("the stream ended without a reply");
}

/**
 * Full handshake with a keyless server: initialize, then every later request
 * carries the session and protocol version it agreed to. Redirects are refused
 * so a public server cannot bounce us to an address on this network.
 */
export async function connectMcp(url: string, timeoutMs = 10_000): Promise<McpConnection> {
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;

  async function send(body: Record<string, unknown>, limitMs: number): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    const res = await fetch(url, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(limitMs),
    });
    if (!res.ok) throw new McpHttpError(res.status, (await readText(res)).slice(0, 200));
    sessionId = res.headers.get("mcp-session-id") ?? sessionId;
    return res;
  }

  async function request<T>(method: string, params: Record<string, unknown>, limitMs: number): Promise<T> {
    const id = nextId++;
    const res = await send({ jsonrpc: "2.0", id, method, params }, limitMs);
    const streamed = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    const reply = streamed
      ? await readStreamedReply<T>(res, id)
      : await readJson<JsonRpcResponse<T>>(res);
    if (reply.error) throw new Error(`${method}: ${String(reply.error.message).slice(0, 300)}`);
    if (reply.result === undefined) throw new Error(`${method} returned no result`);
    return reply.result;
  }

  const agreed = await request<{ protocolVersion?: string }>(
    "initialize",
    { ...INIT_PARAMS, protocolVersion: LATEST_PROTOCOL_VERSION },
    timeoutMs,
  );
  protocolVersion = agreed.protocolVersion;
  await send({ jsonrpc: "2.0", method: "notifications/initialized" }, timeoutMs)
    .then((res) => res.body?.cancel())
    .catch(() => undefined);

  return {
    listTools: async () => (await request<ToolsListResult>("tools/list", {}, timeoutMs)).tools ?? [],
    callTool: (name, args, limitMs = 30_000) =>
      request<ToolCallResult>("tools/call", { name, arguments: args }, limitMs),
  };
}
