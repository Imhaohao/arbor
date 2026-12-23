/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const AGENT = "writer-agent";

type OpenedNote = {
  entries: Array<{ value: { text: string; next_offset?: number } }>;
};

async function seedDag(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const task = {
      posted_by: "tester",
      prompt: "Write the report",
      task_type: "general",
      max_budget: 5,
      bid_window_seconds: 60,
      bid_window_closes_at: 0,
      status: "executing" as const,
    };
    const rootId = await ctx.db.insert("tasks", task);
    const dagId = await ctx.db.insert("hive_dags", {
      root_task_id: rootId,
      goal: "Write the report",
      status: "running",
      planner_model: "test",
      max_budget: 5,
      created_at: 1,
      updated_at: 1,
    });
    const taskId = await ctx.db.insert("tasks", {
      ...task,
      hive_dag_id: dagId,
      hive_node_id: "write",
    });
    const bidId = await ctx.db.insert("bids", {
      task_id: taskId,
      agent_id: AGENT,
      bid_price: 1,
      capability_claim: "writes",
      estimated_seconds: 1,
      score: 1,
    });
    await ctx.db.patch(taskId, { winning_bid_id: bidId });
    return { dagId, taskId };
  });
}

async function writeNote(
  t: ReturnType<typeof convexTest>,
  dagId: Id<"hive_dags">,
  content: string,
  namespace = "artifacts",
) {
  return await t.mutation(internal.scratchpad._write, {
    dag_id: dagId,
    node_id: "research",
    agent_id: "research-agent",
    kind: "result",
    namespace,
    content,
    confidence: 0.9,
  });
}

describe("opening a blackboard note by link", () => {
  test("the next agent recovers the whole upstream result", async () => {
    const t = convexTest(schema, modules);
    const { dagId, taskId } = await seedDag(t);
    const content = Array.from({ length: 700 }, (_, n) => `finding ${n}`).join("\n");
    const entryId = await writeNote(t, dagId, content);

    let text = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: OpenedNote = await t.action(internal.agentBlackboard.invokeTrusted, {
        task_id: taskId,
        agent_id: AGENT,
        operation: "read",
        payload: { ref: `bb://${dagId}/artifacts/${entryId}`, offset },
      });
      text += page.entries[0].value.text;
      offset = page.entries[0].value.next_offset;
    }
    expect(text).toBe(content);
  });

  test("refuses notes from another DAG, system notes and unknown ids", async () => {
    const t = convexTest(schema, modules);
    const mine = await seedDag(t);
    const other = await seedDag(t);
    const foreignId = await writeNote(t, other.dagId, "private to the other team");
    const systemId = await writeNote(t, mine.dagId, "internal", "system");
    const open = (ref: string, agentId = AGENT) =>
      t.action(internal.agentBlackboard.invokeTrusted, {
        task_id: mine.taskId,
        agent_id: agentId,
        operation: "read",
        payload: { ref },
      });

    await expect(open(`bb://${other.dagId}/artifacts/${foreignId}`)).rejects.toThrow(
      "different DAG",
    );
    for (const id of [foreignId, systemId, "not-an-id"]) {
      await expect(open(`bb://${mine.dagId}/artifacts/${id}`)).rejects.toThrow(
        "unknown_entry",
      );
    }
    await expect(
      open(`bb://${mine.dagId}/artifacts/${systemId}`, "stranger"),
    ).rejects.toThrow("not the awarded");
  });

  test("listing many long notes stays under the 8,000-character tool cap", async () => {
    const t = convexTest(schema, modules);
    const { dagId, taskId } = await seedDag(t);
    for (let n = 0; n < 20; n += 1) await writeNote(t, dagId, '"q"\n'.repeat(3_000));
    const list = await t.action(internal.agentBlackboard.invokeTrusted, {
      task_id: taskId,
      agent_id: AGENT,
      operation: "read",
      payload: {},
    });
    expect(JSON.stringify(list).length).toBeLessThan(8_000);
    expect(list.entries.length).toBeGreaterThan(3);
    expect(list.entries.length + list.omitted_entries).toBe(20);
  });

  test("a note too long to store says that it was cut", async () => {
    const t = convexTest(schema, modules);
    const { dagId } = await seedDag(t);
    const entryId = await writeNote(t, dagId, "y".repeat(20_000));
    const stored = await t.query(internal.scratchpad._getEntry, { entry_id: entryId });
    expect(stored.content).toHaveLength(16_000);
    expect(stored.content).toContain("Arbor cut this note. The original had 20000");

    const jsonId = await t.mutation(internal.scratchpad._write, {
      dag_id: dagId,
      agent_id: "research-agent",
      kind: "result",
      content: JSON.stringify({ answer: "z".repeat(20_000) }),
      content_format: "json",
      content_type: "application/json",
      confidence: 1,
    });
    const cutJson = await t.query(internal.scratchpad._getEntry, { entry_id: jsonId });
    expect(cutJson).toMatchObject({ content_format: "text", content_type: "text/plain" });
    expect(cutJson.content).toContain("Arbor cut this note.");
  });
});
