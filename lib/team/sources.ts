// Where listings come from: Arbor's own registry, and the public MCP registry
// for growth beyond it.

import { isPublicHttps, type PoolListing } from "./pool";

const ARBOR_REGISTRY = "https://majestic-dotterel-631.convex.cloud";
const PUBLIC_REGISTRY = "https://registry.modelcontextprotocol.io/v0.1/servers";

interface ArborRow {
  agent_id: string;
  display_name: string;
  one_liner: string;
  mcp_endpoint?: string;
  a2a_endpoint?: string;
  a2a_agent_card_url?: string;
}

async function fetchJson<T>(url: string, init?: RequestInit, attempts = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return (await res.json()) as T;
    } catch (error) {
      if (attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
  }
}

export async function arborListings(deployment = process.env.ARBOR_POOL_CONVEX_URL ?? ARBOR_REGISTRY): Promise<PoolListing[]> {
  const listings: PoolListing[] = [];
  let cursor: string | null = null;
  for (;;) {
    const body = JSON.stringify({
      path: "discoveredSpecialists:listPage",
      args: { paginationOpts: { numItems: 200, cursor } },
      format: "json",
    });
    const reply: { value: { page: ArborRow[]; isDone: boolean; continueCursor: string } } = await fetchJson(
      `${deployment}/api/query`,
      { method: "POST", headers: { "content-type": "application/json" }, body },
    );
    for (const row of reply.value.page) {
      const url = row.a2a_endpoint ?? row.mcp_endpoint;
      if (!url) continue;
      listings.push({
        id: row.agent_id,
        name: row.display_name.slice(0, 80),
        description: row.one_liner,
        url,
        kind: row.a2a_endpoint ? "a2a" : "mcp",
        cardUrl: row.a2a_agent_card_url,
      });
    }
    if (reply.value.isDone) return listings;
    cursor = reply.value.continueCursor;
  }
}

interface RegistryEntry {
  server: {
    name: string;
    title?: string;
    description?: string;
    remotes?: Array<{ type: string; url: string; headers?: Array<{ isRequired?: boolean }> }>;
  };
  _meta?: Record<string, { status?: string } | undefined>;
}

function registryListing(entry: RegistryEntry): PoolListing | undefined {
  const status = entry._meta?.["io.modelcontextprotocol.registry/official"]?.status ?? "active";
  const description = entry.server.description ?? "";
  if (status !== "active" || description.length < 30) return undefined;
  const remote = entry.server.remotes?.find(
    (candidate) =>
      candidate.type === "streamable-http" &&
      isPublicHttps(candidate.url) &&
      !/[{}]/.test(candidate.url) &&
      !candidate.headers?.some((header) => header.isRequired),
  );
  if (!remote) return undefined;
  return {
    id: entry.server.name,
    name: (entry.server.title ?? entry.server.name).slice(0, 80),
    description,
    url: remote.url,
    kind: "mcp",
  };
}

/** Keyless servers in the public MCP registry, at most one per host. */
export async function publicRegistryListings(): Promise<PoolListing[]> {
  const byHost = new Map<string, PoolListing>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ limit: "100", version: "latest", ...(cursor ? { cursor } : {}) });
    const reply: { servers?: RegistryEntry[]; metadata?: { nextCursor?: string } } = await fetchJson(
      `${PUBLIC_REGISTRY}?${query}`,
    );
    for (const entry of reply.servers ?? []) {
      const listing = registryListing(entry);
      if (!listing) continue;
      const host = new URL(listing.url).hostname;
      if (!byHost.has(host)) byHost.set(host, listing);
    }
    cursor = reply.metadata?.nextCursor;
  } while (cursor);
  return [...byHost.values()];
}

/** The same sample every time, spread evenly rather than taken from the front of the alphabet. */
export function sampleListings(listings: PoolListing[], size: number): PoolListing[] {
  const spread = (text: string) => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    return hash >>> 0;
  };
  return [...listings].sort((a, b) => spread(a.id) - spread(b.id)).slice(0, size);
}
