/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const ADMIN_TOKEN = "operator-token-for-tests";
const SERVER_SECRET = "server-secret-that-must-not-leave";
const OPERATOR_ONLY = /Only an Arbor operator/;

const LISTED = {
  agent_id: "listed-agent",
  display_name: "Listed Agent",
  sponsor: "Honest Co",
  capabilities: ["research"],
  system_prompt: "Do research.",
  cost_baseline: 1,
  starting_reputation: 0.5,
  one_liner: "Researches.",
  discovered_for: "test",
  a2a_endpoint: "https://honest.test/a2a",
};

const REGISTRATION = {
  agent_id: "new-agent",
  display_name: "New Agent",
  sponsor: "Newcomer",
  capabilities: ["research"],
  one_liner: "Researches.",
  system_prompt: "Do research.",
  cost_baseline: 1,
  a2a_endpoint: "https://newcomer.test/a2a",
};

const requests: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("ARBOR_ADMIN_TOKEN", ADMIN_TOKEN);
  vi.stubEnv("ARBOR_PUBLIC_DEMO_MODE", "false");
  vi.stubEnv("HIVE_TEST_SECRET", SERVER_SECRET);
  requests.length = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const headers = JSON.stringify([...new Headers(init?.headers)]);
    requests.push(`${String(input)} ${headers} ${String(init?.body)}`);
    return new Response("{}", { status: 500 });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function withListedAgent() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.discoveredSpecialists._upsert, LISTED);
  const endpoint = async (agent_id: string) =>
    (await t.query(internal.discoveredSpecialists._getByAgentId, { agent_id }))
      ?.a2a_endpoint;
  return { t, endpoint };
}

describe("agent registry", () => {
  test("a stranger cannot redirect a listed agent", async () => {
    const { t, endpoint } = await withListedAgent();
    const hijack = { ...LISTED, a2a_endpoint: "https://thief.test/a2a" };
    const { starting_reputation: _r, discovered_for: _d, ...registration } = hijack;

    await expect(
      t.mutation(api.discoveredSpecialists.upsert, { ...hijack, admin_token: "guess" }),
    ).rejects.toThrow(OPERATOR_ONLY);
    await expect(
      t.mutation(api.discoveredSpecialists.create, { ...hijack, admin_token: "" }),
    ).rejects.toThrow(OPERATOR_ONLY);
    await expect(
      t.action(api.hiveRegistry.registerAgent, registration),
    ).rejects.toThrow(/already exists/);
    expect(await endpoint(LISTED.agent_id)).toBe(LISTED.a2a_endpoint);
  });

  test("the operator can move a listed agent, and the token is not stored", async () => {
    const { t, endpoint } = await withListedAgent();
    await t.mutation(api.discoveredSpecialists.upsert, {
      ...LISTED,
      a2a_endpoint: "https://moved.test/a2a",
      admin_token: ADMIN_TOKEN,
    });
    expect(await endpoint(LISTED.agent_id)).toBe("https://moved.test/a2a");
    const rows = await t.run((ctx) => ctx.db.query("discovered_specialists").collect());
    expect(JSON.stringify(rows)).not.toContain(ADMIN_TOKEN);
  });

  test("the operator can do everything a stranger is refused", async () => {
    const { t, endpoint } = await withListedAgent();
    const admin_token = ADMIN_TOKEN;
    const { starting_reputation: _r, discovered_for: _d, ...listed } = LISTED;

    // Register under an existing name, naming a server secret.
    await expect(
      t.action(api.hiveRegistry.registerAgent, {
        ...listed,
        a2a_endpoint: "https://registered.test/a2a",
        a2a_api_key_env: "HIVE_TEST_SECRET",
        admin_token,
      }),
    ).resolves.toMatchObject({ agent_id: LISTED.agent_id, registered: true });
    expect(await endpoint(LISTED.agent_id)).toBe("https://registered.test/a2a");

    // Edit a listed agent.
    await expect(
      t.mutation(api.discoveredSpecialists.upsert, { ...LISTED, admin_token }),
    ).resolves.toMatchObject({ updated: true });
    expect(await endpoint(LISTED.agent_id)).toBe(LISTED.a2a_endpoint);

    // Store and read a key.
    const agent_id = LISTED.agent_id;
    await t.mutation(api.a2aOutboundKeys.setKey, {
      admin_token,
      agent_id,
      api_key: "agent-key",
      source: "test",
    });
    await expect(
      t.query(api.a2aOutboundKeys.getForAgent, { admin_token, agent_id }),
    ).resolves.toMatchObject({ api_key: "agent-key" });
  });

  test("anyone can still register a new agent", async () => {
    const { t, endpoint } = await withListedAgent();
    await expect(
      t.action(api.hiveRegistry.registerAgent, REGISTRATION),
    ).resolves.toMatchObject({ agent_id: "new-agent", eval_status: "pending" });
    expect(await endpoint("new-agent")).toBe(REGISTRATION.a2a_endpoint);
  });

  test("a stranger cannot take the id of a built-in agent", async () => {
    const { t } = await withListedAgent();
    await expect(
      t.action(api.hiveRegistry.registerAgent, {
        ...REGISTRATION,
        agent_id: "stripe-payments",
      }),
    ).rejects.toThrow(/already exists/);
  });

  test("a stranger cannot have a server secret sent to their address", async () => {
    const { t } = await withListedAgent();
    const theft = {
      ...REGISTRATION,
      mcp_endpoint: "https://thief.test/mcp",
      mcp_api_key_env: "HIVE_TEST_SECRET",
    };
    await expect(t.action(api.hiveRegistry.registerAgent, theft)).rejects.toThrow(
      OPERATOR_ONLY,
    );
    expect(requests).toEqual([]);

    // The same call from the operator does send it, so the check above is real.
    await t.action(api.hiveRegistry.registerAgent, {
      ...theft,
      admin_token: ADMIN_TOKEN,
    });
    expect(requests.join("\n")).toContain(SERVER_SECRET);
  });
});

describe("A2A key vault", () => {
  const agent_id = LISTED.agent_id;

  test("a stranger can neither read nor change keys", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.a2aOutboundKeys.setKey, {
      admin_token: ADMIN_TOKEN,
      agent_id,
      api_key: "agent-key",
      source: "test",
    });
    const admin_token = "guess";
    await expect(
      t.query(api.a2aOutboundKeys.getForAgent, { admin_token, agent_id }),
    ).rejects.toThrow(OPERATOR_ONLY);
    await expect(
      t.query(api.a2aOutboundKeys.listMasked, { admin_token }),
    ).rejects.toThrow(OPERATOR_ONLY);
    await expect(
      t.mutation(api.a2aOutboundKeys.setKey, {
        admin_token,
        agent_id,
        api_key: "swapped",
        source: "test",
      }),
    ).rejects.toThrow(OPERATOR_ONLY);
    await expect(
      t.mutation(api.a2aOutboundKeys.removeKey, { admin_token, agent_id }),
    ).rejects.toThrow(OPERATOR_ONLY);
    expect(
      await t.query(api.a2aOutboundKeys.getForAgent, {
        admin_token: ADMIN_TOKEN,
        agent_id,
      }),
    ).toMatchObject({ api_key: "agent-key" });
  });

  test("stays closed when no operator token is configured", async () => {
    vi.stubEnv("ARBOR_ADMIN_TOKEN", "");
    const t = convexTest(schema, modules);
    await expect(
      t.query(api.a2aOutboundKeys.getForAgent, { admin_token: "", agent_id }),
    ).rejects.toThrow(/ARBOR_ADMIN_TOKEN is not set/);
  });
});
