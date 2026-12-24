import assert from "node:assert/strict";
import { connectMcp, McpHttpError } from "../mcp-outbound";
import { chargesPerCall, classifyFailure, isPublicHttps, isReadOnlyTool, ownerOf, type PoolAgent } from "./pool";
import { parsePlan } from "./plan";
import { failureOf } from "./run";
import { outcomeOf, TrackRecord } from "./track-record";
import { buildWordIndex, searchPool, toolText, type PoolIndex } from "./search";

for (const url of ["http://a.com/mcp", "https://localhost/mcp", "https://10.0.0.8/mcp", "https://[::1]/mcp", "https://db.internal/mcp", "nonsense"]) {
  assert.equal(isPublicHttps(url), false, url);
}
assert.equal(isPublicHttps("https://mcp.deepwiki.com/mcp"), true);

const readOnly = (name: string, annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }, description?: string) =>
  isReadOnlyTool({ name, annotations, description });
for (const name of ["search_web", "getPrice", "get_post", "list_orders", "web_search_exa"]) assert.equal(readOnly(name), true, name);
assert.equal(readOnly("weather", undefined, "Returns the forecast for a city"), true);
assert.equal(readOnly("weather"), false, "nothing says what it does");
for (const name of [
  "create_issue", "sendEmail", "github.delete_repo", "pay_invoice", "run_transaction", "destroy_database",
  "reply_to_thread", "burn_tokens", "apply_to_job", "find_and_delete", "get_or_create_user", "post_message", "terminate_compute_instance", "database_search_replace",
  "grant_preview_ownership", "launch_compute_instance",
]) {
  assert.equal(readOnly(name, undefined, "Returns the result"), false, name);
}
assert.equal(readOnly("answer_ask", undefined, "Post a public answer to a question"), false, "it says it posts");
assert.equal(readOnly("web_search", undefined, "Run a search and return the results"), true);
assert.equal(readOnly("get_release_dates"), true);
assert.equal(readOnly("get_post", { readOnlyHint: false }), false, "the server says it changes things");
assert.equal(readOnly("create_chart", { readOnlyHint: true }), true, "the server says it changes nothing");
assert.equal(readOnly("get_all", { readOnlyHint: true, destructiveHint: true }), false, "a tool that contradicts itself is not trusted");

for (const text of ["PAID MCP TOOL — $0.034 USDC per successful call", "Fixed $0.008/call.", "Price: 0.1 USDC per call via x402"]) {
  assert.equal(chargesPerCall(text), true, text);
}
assert.equal(chargesPerCall("Price of BTC in USDC on major exchanges"), false);

assert.equal(classifyFailure(new McpHttpError(401, "")), "needs_key");
assert.equal(classifyFailure(new McpHttpError(402, "")), "paid");
assert.equal(classifyFailure(new McpHttpError(404, "")), "down");
assert.equal(classifyFailure(new DOMException("late", "TimeoutError")), "timeout");

assert.equal(ownerOf("https://a.b.example.com/mcp"), "example.com");
assert.notEqual(ownerOf("https://one.workers.dev/mcp"), ownerOf("https://two.workers.dev/mcp"));

const receipt = (ok: boolean) => ({ tool: "t", ok, ms: 1, preview: "x" });
assert.match(failureOf("Paris is the capital.", []) ?? "", /never used/, "an answer from memory does not count");
assert.match(failureOf("I tried.", [receipt(false)]) ?? "", /every tool call failed/);
assert.equal(failureOf("CANNOT: no such data", [receipt(true)]), "no such data");
assert.equal(failureOf("42 km", [receipt(false), receipt(true)]), undefined);

const paywall = { ok: false, preview: "HTTP 402: Payment required" };
assert.equal(outcomeOf(undefined, []), "done");
assert.equal(outcomeOf("no", [paywall, paywall]), "locked");
assert.equal(outcomeOf("no", [paywall, receipt(true)]), "failed", "one paid tool does not lock an agent that has free ones");
assert.equal(outcomeOf("no such data", []), "failed");
const aboutKeys = { ok: true, preview: "How to create an API key" };
assert.equal(outcomeOf("part is missing", [aboutKeys]), "failed", "a page about keys is not a request for one");
const record = new TrackRecord();
record.note("x", "locked");
assert.equal(record.isLocked("x"), true);
assert.equal(record.isLocked("x", Date.now() + 15 * 86_400_000), false, "locked agents get another chance");
record.note("x", "done");
assert.equal(record.isLocked("x"), false);
assert.match(record.describe("x"), /1 jobs done, 0 not done/);

const member = (id: string, depends_on: string[] = []) => ({ id, job: `job ${id}`, needs_agent: true, depends_on });
assert.equal(parsePlan({ members: [member("a"), member("b", ["a"])] }).length, 2);
assert.throws(() => parsePlan({ members: [member("a", ["b"]), member("b", ["a"])] }), "a loop never finishes");
assert.throws(() => parsePlan({ members: [member("a", ["ghost"])] }));
assert.throws(() => parsePlan({ members: [] }));

const agent = (id: string, url: string, tool: string, description: string): PoolAgent => ({
  id,
  name: id,
  description: "",
  url,
  kind: "mcp",
  status: "live",
  latencyMs: 1,
  tools: [{ name: tool, description, inputs: [], readOnly: true }],
});
const agents = [
  agent("one", "https://a.shop.com/mcp", "tide_times", "Tide times for any harbour"),
  agent("two", "https://b.shop.com/mcp", "tide_heights", "Tide heights for any harbour"),
  agent("three", "https://c.shop.com/mcp", "tide_chart", "Tide chart for any harbour"),
  agent("copy", "https://other.com/mcp", "tide_times", "Tide times for any harbour"),
  agent("chess", "https://chess.com/mcp", "best_move", "Best chess move"),
];
const index: PoolIndex = {
  builtAt: "",
  embedder: "local-hash",
  dimensions: 2,
  agents,
  refs: agents.map((_, i) => ({ agent: i, tool: 0 })),
  vectors: new Float32Array([1, 0, 1, 0, 1, 0, 1, 0, 0, 1]),
};
const wordIndex = buildWordIndex(index.refs.map((ref) => toolText(agents[ref.agent], agents[ref.agent].tools[0])));
const found = searchPool(index, wordIndex, { text: "harbour tide times", vector: [1, 0] }, 10).map((c) => c.agent.id);
assert.equal(found[0], "one");
assert.equal(found.includes("chess"), false);
assert.equal(found.includes("copy"), false, "a copy of the same server is dropped");
assert.equal(found.length, 2, "one owner cannot fill the shortlist");
const withoutOne = searchPool(index, wordIndex, { text: "harbour tide times", vector: [1, 0] }, 10, (a) => a.id !== "one");
assert.equal(withoutOne.some((c) => c.agent.id === "copy"), true, "a skipped agent does not hide its copy");

async function testMcpClient(lineEnd: string): Promise<void> {
  const realFetch = globalThis.fetch;
  const sent: Array<{ method: string; headers: Record<string, string>; redirect?: string }> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id?: number; method: string };
    sent.push({ method: body.method, headers: init.headers as Record<string, string>, redirect: init.redirect });
    if (body.id === undefined) return new Response(null, { status: 202 });
    if (body.method === "initialize") {
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } },
        { headers: { "mcp-session-id": "s1" } },
      );
    }
    const notice = `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n`;
    const reply = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "é" }] } })}\n\n`;
    const bytes = new TextEncoder().encode((notice + reply).replace(/\n/g, lineEnd));
    const neverEnds = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.slice(i, i + 1));
      },
    });
    return new Response(neverEnds, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    const tools = await (await connectMcp("https://x.test/mcp")).listTools();
    assert.deepEqual(tools, [{ name: "é" }], "skips notices and does not wait for the stream to close");
    assert.deepEqual(sent.map((s) => s.method), ["initialize", "notifications/initialized", "tools/list"]);
    assert.equal(sent[2].headers["mcp-session-id"], "s1");
    assert.equal(sent[2].headers["mcp-protocol-version"], "2025-03-26");
    assert.ok(sent.every((s) => s.redirect === "error"));
  } finally {
    globalThis.fetch = realFetch;
  }
}

testMcpClient("\n").then(() => testMcpClient("\r\n")).then(() => console.log("team tests passed"));
