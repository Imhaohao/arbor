// Runs whole teams against a pretend model and pretend agents, to check what
// happens when something goes wrong.

import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readText, ReplyTooLarge } from "../limited-body";
import { askA2aAgent } from "../specialists/a2a-forwarding";
import { askModel, ModelUnavailable } from "./ask-model";
import { Interrupted, Limits } from "./limits";
import { shortSchema } from "./mcp-server";
import type { PoolAgent } from "./pool";
import type { TeamRole } from "./plan";
import type { Router } from "./router";
import { runTeam } from "./run";
import type { PoolIndex } from "./search";
import { loadIndex, saveIndex } from "./store";
import { TrackRecord } from "./track-record";

process.env.ARBOR_MODEL_PROVIDER = "azure-openai";
process.env.AZURE_OPENAI_ENDPOINT = "https://model.test";
process.env.AZURE_OPENAI_API_KEY = "test";
process.env.AZURE_OPENAI_API_MODE = "chat";
process.env.AZURE_OPENAI_DEPLOYMENT = "gpt-5.4-mini";
delete process.env.ARBOR_OPENROUTER_ENABLED;
delete process.env.ARBOR_MODEL_SPEND_DISABLED;

type Message = { role: string; content: string };
type ModelReply = { text: string } | { call: Record<string, unknown> } | { status: number };

const isChecker = (system: string) => system.startsWith("You check one team member");
const isLead = (system: string) => system.startsWith("You lead a team");

interface World {
  /** Decides what our own model says. */
  model: (system: string, messages: Message[]) => ModelReply;
  toolText: string;
  tokensPerCall?: number;
}

const checkerSaw: string[] = [];

function modelResponse(reply: ModelReply, tokens: number): Response {
  if ("status" in reply) return new Response("busy", { status: reply.status });
  const message =
    "text" in reply
      ? { role: "assistant", content: reply.text }
      : {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "search", arguments: JSON.stringify(reply.call) } }],
        };
  return Response.json({ choices: [{ message }], usage: { prompt_tokens: tokens, completion_tokens: 0 } });
}

function agentResponse(body: { id?: number; method: string }, toolText: string): Response {
  if (body.id === undefined) return new Response(null, { status: 202 });
  const results: Record<string, unknown> = {
    initialize: { protocolVersion: "2025-03-26" },
    "tools/list": { tools: [{ name: "search", description: "Search", annotations: { readOnlyHint: true } }] },
    "tools/call": { content: [{ type: "text", text: toolText }] },
  };
  return Response.json({ jsonrpc: "2.0", id: body.id, result: results[body.method] });
}

async function inWorld<T>(world: World, work: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (!String(url).startsWith("https://model.test")) return agentResponse(body, world.toolText);
    const messages = body.messages as Message[];
    const system = messages[0].content;
    if (isChecker(system)) checkerSaw.push(messages[1].content);
    return modelResponse(world.model(system, messages), world.tokensPerCall ?? 10);
  }) as typeof fetch;
  try {
    return await work();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const poolAgent = (id: string): PoolAgent => ({
  id,
  name: id,
  description: "",
  url: `https://${id}.test/mcp`,
  kind: "mcp",
  status: "live",
  latencyMs: 1,
  tools: [{ name: "search", description: "Search", inputs: [], readOnly: true }],
});

function routerWith(ids: string[]): Router {
  const picks = ids.map((id) => ({ agent: poolAgent(id), tools: poolAgent(id).tools, score: 1, why: "fits" }));
  return {
    index: {} as PoolIndex,
    record: new TrackRecord(),
    route: async (job, skip) => {
      const left = picks.filter((pick) => !skip?.has(pick.agent.id));
      return { job, picks: left, shortlist: [], ...(left.length === 0 ? { gap: "nobody left" } : {}) };
    },
  };
}

const role = (id: string, dependsOn: string[] = []): TeamRole => ({ id, job: `job ${id}`, needsAgent: true, dependsOn });
const good = JSON.stringify({ verdict: "good", reason: "", trimmed_answer: "" });

/** A worker that makes one call and then answers. */
function worker(messages: Message[], answer: string): ModelReply {
  return messages.some((message) => message.role === "tool") ? { text: answer } : { call: { q: "x" } };
}

async function testGoodRun(): Promise<void> {
  const farIn = `${"x".repeat(9_000)} the price is 1200 JPY`;
  const run = await inWorld(
    {
      toolText: farIn,
      model: (system, messages) =>
        isChecker(system) ? { text: good } : isLead(system) ? { text: "final" } : worker(messages, "1200 JPY"),
    },
    () => runTeam("goal", routerWith(["a"]), { roles: [role("one"), role("two", ["one"])] }),
  );
  assert.deepEqual(run.members.map((m) => m.status), ["done", "done"], run.answer);
  assert.equal(run.answer, "final");
  assert.ok(checkerSaw.every((prompt) => prompt.includes("the price is 1200 JPY")), "the checker sees all the worker saw");
  assert.match(checkerSaw[1], /<given n="1">\s*1200 JPY/, "a teammate's result counts as evidence");
}

async function testOurModelFails(): Promise<void> {
  const router = routerWith(["a", "b"]);
  const run = await inWorld(
    { toolText: "found", model: (_system, messages) => (messages.some((m) => m.role === "tool") ? { status: 401 } : { call: {} }) },
    () => runTeam("goal", router, { roles: [role("one")] }),
  );
  assert.equal(run.members[0].status, "gap");
  assert.equal(router.record.describe("a") + router.record.describe("b"), "", "our own failure is not the agents' fault");
  assert.match(run.answer, /our own model did not answer/);
}

async function testOurModelSaysNothing(): Promise<void> {
  const router = routerWith(["a"]);
  await inWorld({ toolText: "found", model: (_system, messages) => worker(messages, "") }, () =>
    runTeam("goal", router, { roles: [role("one")] }),
  );
  assert.equal(router.record.describe("a"), "", "an empty reply of our own model is not the agent's fault");
}

async function testWriteUpFails(): Promise<void> {
  const run = await inWorld(
    {
      toolText: "found",
      model: (system, messages) =>
        isChecker(system) ? { text: good } : isLead(system) ? { status: 401 } : worker(messages, "the finding"),
    },
    () => runTeam("goal", routerWith(["a"]), { roles: [role("one")] }),
  );
  assert.match(run.answer, /write-up failed/);
  assert.match(run.answer, /the finding/, "paid work is not lost");
}

async function testSpendingLimit(): Promise<void> {
  // A million tokens cost $0.375, so the members' $0.90 is used up by the third call.
  const router = routerWith(["a"]);
  const run = await inWorld(
    {
      toolText: "found",
      tokensPerCall: 1_300_000,
      model: (system, messages) => (isLead(system) ? { text: "written up" } : worker(messages, "the finding")),
    },
    () => runTeam("goal", router, { roles: [role("one")] }),
  );
  assert.equal(run.members[0].status, "partial");
  assert.match(run.members[0].output, /^\(Not checked/, "finished work is kept, and marked as unchecked");
  assert.match(run.members[0].setbacks[0].reason, /spending limit/);
  assert.equal(run.answer, "written up", "the lead still gets to write");
  assert.equal(router.record.describe("a"), "");
  await assert.rejects(runTeam("goal", router, { roles: [role("one")], maxCostUsd: Number.NaN }), /above 0/);
}

async function testCancel(): Promise<void> {
  const stop = new AbortController();
  let calls = 0;
  const run = await inWorld(
    {
      toolText: "found",
      model: () => {
        calls++;
        stop.abort();
        return { call: {} };
      },
    },
    () => runTeam("goal", routerWith(["a", "b"]), { roles: [role("one")], signal: stop.signal }),
  );
  assert.equal(calls, 1, "nothing is bought after the user stops the run");
  assert.match(run.members[0].output, /cancelled/);
}

async function testModelRetries(): Promise<void> {
  let tries = 0;
  const flaky = async () => {
    if (++tries < 3) throw new Error("azure-openai 429: slow down");
    return "ok";
  };
  assert.equal(await askModel(flaky, 1), "ok");
  await assert.rejects(askModel(async () => Promise.reject(new Error("azure-openai 401: no")), 1), ModelUnavailable);
  let replies = 0;
  const garbled = async () => {
    if (++replies < 2) throw new Error('Could not parse JSON from OpenAI response: {"answer":"400 USD');
    return "ok";
  };
  assert.equal(await askModel(garbled, 1), "ok", "a number in the model's words is not a status");
  const limits = new Limits({ maxUsd: 1, maxMs: 20 });
  await assert.rejects(limits.around(() => askModel(() => new Promise(() => undefined), 1)), Interrupted);
}

async function testHostileServers(): Promise<void> {
  const realFetch = globalThis.fetch;
  try {
    const seen: Array<RequestInit> = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      seen.push(init);
      throw new TypeError("unexpected redirect");
    }) as typeof fetch;
    await assert.rejects(askA2aAgent("https://a2a.test/", "hello"));
    assert.ok(seen.length > 0 && seen.every((init) => init.redirect === "error"), "never led to another address");
  } finally {
    globalThis.fetch = realFetch;
  }
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1_000;
      controller.enqueue(new Uint8Array(1_000));
    },
  });
  await assert.rejects(readText(new Response(endless), 10_000), ReplyTooLarge);
  assert.ok(sent < 20_000, "hangs up instead of reading on");
  const huge = { type: "object", properties: { q: { type: "string", description: "x".repeat(50_000) } }, required: ["q"] };
  assert.ok(JSON.stringify(shortSchema(huge)).length < 500);
}

function testFiles(): void {
  const directory = mkdtempSync(join(tmpdir(), "team-"));
  const path = join(directory, "record.jsonl");
  const [first, second] = [new TrackRecord(path), new TrackRecord(path)];
  first.note("x", "locked");
  second.note("y", "done");
  appendFileSync(path, "{half a li\n");
  first.refresh();
  assert.equal(first.isLocked("x"), true, "another session's note does not erase this one");
  assert.match(first.describe("y"), /1 jobs done/);

  const index: PoolIndex = {
    builtAt: "now",
    embedder: "local-hash",
    dimensions: 2,
    agents: [poolAgent("a")],
    refs: [{ agent: 0, tool: 0 }],
    vectors: new Float32Array([1, 2]),
  };
  saveIndex(directory, index);
  saveIndex(directory, { ...index, vectors: new Float32Array([3, 4]) });
  assert.deepEqual([...loadIndex(directory).vectors], [3, 4]);
  assert.equal(readdirSync(directory).filter((file) => file.startsWith("vectors")).length, 1, "old vectors are cleared away");
  const saved = JSON.parse(readFileSync(join(directory, "pool.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(directory, "pool.json"), JSON.stringify({ ...saved, dimensions: 3 }));
  assert.throws(() => loadIndex(directory), /sync/);
}

async function main(): Promise<void> {
  testFiles();
  await testGoodRun();
  await testOurModelFails();
  await testOurModelSaysNothing();
  await testWriteUpFails();
  await testSpendingLimit();
  await testCancel();
  await testModelRetries();
  await testHostileServers();
  console.log("team run tests passed");
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
