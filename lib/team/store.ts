import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { embeddingBackend, embedTextsWith } from "../hive/embeddings";
import { canBeUsed, type PoolAgent } from "./pool";
import { toolText, type PoolIndex, type ToolRef } from "./search";

const BATCH = 64;
const PARALLEL_BATCHES = 3;
const WAIT_WHEN_LIMITED_MS = 15_000;
const LONGEST_WAIT_MS = 20 * 60_000;
/** The first 512 numbers of these embeddings carry nearly all the meaning at a third of the size. */
const STORED_DIMENSIONS = 512;
/** Servers that list hundreds of tools would otherwise crowd out everyone else. */
const TOOLS_PER_AGENT = 60;

function shorten(vector: number[]): number[] {
  const kept = vector.slice(0, STORED_DIMENSIONS);
  const length = Math.hypot(...kept) || 1;
  return kept.map((value) => value / length);
}

async function embedBatch(backend: PoolIndex["embedder"], texts: string[]): Promise<number[][]> {
  const giveUpAt = Date.now() + LONGEST_WAIT_MS;
  for (;;) {
    try {
      const vectors = await embedTextsWith(backend, texts);
      return backend === "local-hash" ? vectors : vectors.map(shorten);
    } catch (error) {
      if (Date.now() > giveUpAt) throw error;
      await new Promise((resolve) => setTimeout(resolve, WAIT_WHEN_LIMITED_MS));
    }
  }
}

export async function embedQuery(index: PoolIndex, text: string): Promise<number[]> {
  const [vector] = await embedBatch(index.embedder, [text]);
  return vector;
}

async function embedAll(
  backend: PoolIndex["embedder"],
  texts: string[],
  known: Map<string, ArrayLike<number>>,
  onProgress?: (done: number, total: number) => void,
): Promise<ArrayLike<number>[]> {
  const fresh = [...new Set(texts.filter((text) => !known.has(text)))];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < fresh.length) {
      const batch = fresh.slice(next, (next += BATCH));
      const vectors = await embedBatch(backend, batch);
      batch.forEach((text, i) => known.set(text, vectors[i]));
      onProgress?.((done += batch.length), fresh.length);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_BATCHES }, worker));
  return texts.map((text) => known.get(text)!);
}

function vectorsByText(index: PoolIndex | undefined, embedder: PoolIndex["embedder"]): Map<string, ArrayLike<number>> {
  const known = new Map<string, ArrayLike<number>>();
  if (index?.embedder !== embedder) return known;
  index.refs.forEach((ref, row) => {
    const agent = index.agents[ref.agent];
    const start = row * index.dimensions;
    known.set(toolText(agent, agent.tools[ref.tool]), index.vectors.subarray(start, start + index.dimensions));
  });
  return known;
}

/** Only agents that answered, and only free tools that look things up, can be routed to. */
export async function buildIndex(
  agents: PoolAgent[],
  previous?: PoolIndex,
  onProgress?: (done: number, total: number) => void,
): Promise<PoolIndex> {
  const refs: ToolRef[] = [];
  const texts: string[] = [];
  agents.forEach((agent, agentIndex) => {
    if (agent.status !== "live") return;
    const usable = [...agent.tools.keys()].filter((i) => canBeUsed(agent.tools[i])).slice(0, TOOLS_PER_AGENT);
    for (const toolIndex of usable) {
      refs.push({ agent: agentIndex, tool: toolIndex });
      texts.push(toolText(agent, agent.tools[toolIndex]));
    }
  });
  const embedder = embeddingBackend();
  const rows = await embedAll(embedder, texts, vectorsByText(previous, embedder), onProgress);
  const dimensions = rows[0]?.length ?? 0;
  const vectors = new Float32Array(rows.length * dimensions);
  rows.forEach((row, i) => vectors.set(row, i * dimensions));
  return { builtAt: new Date().toISOString(), embedder, dimensions, agents, refs, vectors };
}

function writeSafely(path: string, content: string | Uint8Array): void {
  writeFileSync(`${path}.new`, content);
  renameSync(`${path}.new`, path);
}

/** The live check takes minutes, so it is kept even if indexing stops halfway. */
export function saveCheck(directory: string, agents: PoolAgent[]): void {
  mkdirSync(directory, { recursive: true });
  writeSafely(join(directory, "checked.json"), JSON.stringify(agents));
}

export function loadCheck(directory: string): PoolAgent[] {
  return JSON.parse(readFileSync(join(directory, "checked.json"), "utf8")) as PoolAgent[];
}

export function saveIndex(directory: string, index: PoolIndex): void {
  mkdirSync(directory, { recursive: true });
  const { vectors, ...rest } = index;
  writeSafely(join(directory, "vectors.f32"), new Uint8Array(vectors.buffer, vectors.byteOffset, vectors.byteLength));
  writeSafely(join(directory, "pool.json"), JSON.stringify(rest));
}

export function loadIndex(directory: string): PoolIndex {
  let rest: Omit<PoolIndex, "vectors">;
  try {
    rest = JSON.parse(readFileSync(join(directory, "pool.json"), "utf8"));
  } catch {
    throw new Error("No agent pool yet. Run `npm run team -- sync` first.");
  }
  const bytes = readFileSync(join(directory, "vectors.f32"));
  const vectors = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  if (vectors.length !== rest.refs.length * rest.dimensions) {
    throw new Error("The saved agent pool is damaged. Run `npm run team -- sync` again.");
  }
  return { ...rest, vectors };
}
