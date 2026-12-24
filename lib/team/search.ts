// Finds the agents whose real tools best fit a job, across the whole pool.
// Two rankings are combined: meaning (embeddings) and exact words (BM25).
// Meaning finds "exchange rates" for "currency conversion"; words find product
// names such as "arXiv" that embeddings blur.

import type { PoolAgent, PoolTool } from "./pool";
import { ownerOf } from "./pool";

export interface ToolRef {
  agent: number;
  tool: number;
}

export interface PoolIndex {
  builtAt: string;
  embedder: "azure" | "openai" | "local-hash";
  dimensions: number;
  agents: PoolAgent[];
  refs: ToolRef[];
  /** One row per ref, unit length. */
  vectors: Float32Array;
}

export interface Candidate {
  agent: PoolAgent;
  /** This agent's tools for the job, best first. */
  tools: PoolTool[];
  score: number;
}

const RANK_OFFSET = 60;
const TOOLS_CONSIDERED = 400;
const PER_OWNER = 2;

export function toolText(agent: PoolAgent, tool: PoolTool): string {
  const inputs = Object.keys((tool.inputSchema?.properties as Record<string, unknown>) ?? {}).join(", ");
  return `${agent.name}: ${tool.name.replace(/[_-]+/g, " ")}. ${tool.description.slice(0, 350)}${
    inputs ? ` Inputs: ${inputs.slice(0, 120)}.` : ""
  } About the agent: ${agent.description.slice(0, 120)}`;
}

function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2)
    .map((word) => (word.length > 4 ? word.replace(/(ies|es|s)$/, "") : word));
}

export interface WordIndex {
  postings: Map<string, Array<{ row: number; count: number }>>;
  lengths: number[];
  averageLength: number;
}

export function buildWordIndex(texts: string[]): WordIndex {
  const postings: WordIndex["postings"] = new Map();
  const lengths = texts.map((text, row) => {
    const counts = new Map<string, number>();
    const list = words(text);
    for (const word of list) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const [word, count] of counts) {
      const rows = postings.get(word);
      if (rows) rows.push({ row, count });
      else postings.set(word, [{ row, count }]);
    }
    return list.length;
  });
  const total = lengths.reduce((sum, length) => sum + length, 0);
  return { postings, lengths, averageLength: total / Math.max(1, lengths.length) };
}

function wordScores(index: WordIndex, query: string): Float32Array {
  const scores = new Float32Array(index.lengths.length);
  for (const word of new Set(words(query))) {
    const rows = index.postings.get(word);
    if (!rows) continue;
    const rarity = Math.log(1 + (index.lengths.length - rows.length + 0.5) / (rows.length + 0.5));
    for (const { row, count } of rows) {
      const lengthPenalty = 0.25 + 0.75 * (index.lengths[row] / index.averageLength);
      scores[row] += (rarity * count * 2.2) / (count + 1.2 * lengthPenalty);
    }
  }
  return scores;
}

function meaningScores(index: PoolIndex, query: number[]): Float32Array {
  const scores = new Float32Array(index.refs.length);
  for (let row = 0; row < scores.length; row++) {
    let sum = 0;
    const start = row * index.dimensions;
    for (let i = 0; i < index.dimensions; i++) sum += index.vectors[start + i] * query[i];
    scores[row] = sum;
  }
  return scores;
}

function topRows(scores: Float32Array, limit: number): number[] {
  return Array.from(scores.keys())
    .filter((row) => scores[row] > 0)
    .sort((a, b) => scores[b] - scores[a])
    .slice(0, limit);
}

/** Copies of one server listed under many names should not fill the shortlist. */
function sameToolset(a: PoolAgent, b: PoolAgent): boolean {
  const key = (agent: PoolAgent) => agent.tools.map((tool) => tool.name).sort().join("|");
  return key(a) === key(b);
}

export function searchPool(
  index: PoolIndex,
  wordIndex: WordIndex,
  query: { text: string; vector: number[] },
  limit: number,
  allowed: (agent: PoolAgent) => boolean = () => true,
): Candidate[] {
  const fused = new Map<number, number>();
  const addRanking = (scores: Float32Array) =>
    topRows(scores, TOOLS_CONSIDERED).forEach((row, rank) => {
      fused.set(row, (fused.get(row) ?? 0) + 1 / (RANK_OFFSET + rank));
    });
  addRanking(meaningScores(index, query.vector));
  addRanking(wordScores(wordIndex, query.text));

  const byAgent = new Map<number, Candidate>();
  for (const [row, score] of [...fused].sort((a, b) => b[1] - a[1])) {
    const ref = index.refs[row];
    const agent = index.agents[ref.agent];
    const existing = byAgent.get(ref.agent);
    if (existing) existing.tools.push(agent.tools[ref.tool]);
    else byAgent.set(ref.agent, { agent, tools: [agent.tools[ref.tool]], score });
  }

  const perOwner = new Map<string, number>();
  const chosen: Candidate[] = [];
  for (const candidate of byAgent.values()) {
    if (!allowed(candidate.agent)) continue;
    const owner = ownerOf(candidate.agent.url);
    if ((perOwner.get(owner) ?? 0) >= PER_OWNER) continue;
    if (chosen.some((other) => sameToolset(other.agent, candidate.agent))) continue;
    perOwner.set(owner, (perOwner.get(owner) ?? 0) + 1);
    chosen.push(candidate);
    if (chosen.length === limit) break;
  }
  return chosen;
}
