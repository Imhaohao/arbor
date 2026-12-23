// Hive-mind Layer 4 shared context store: pure types + prompt formatting.
// NO Convex imports — this module is safe to import from anywhere (Convex
// runtime, Node actions, browser, tests). The actual reads/writes live in
// convex/scratchpad.ts and convex/scratchpadActions.ts.

import { formatStructuredBlock, type AgentFormat } from "../toon";
import { blackboardRef, safeCutIndex, type BlackboardKind } from "./blackboard-core";

export interface ScratchpadWrite {
  dag_id: string;
  node_id?: string;
  task_id?: string;
  artifact_id?: string;
  agent_id: string;
  kind: BlackboardKind;
  namespace?: string;
  content: string;
  content_format?: "text" | AgentFormat;
  content_type?: string;
  writer_did?: string;
  verified_writer?: boolean;
  supersedes_entry_id?: string;
  revision?: number;
  confidence: number;
}

export interface ScratchpadEntry extends ScratchpadWrite {
  entry_id: string;
  created_at: number;
  embedding_model?: string;
}

const MAX_CONTENT_CHARS = 500;

/**
 * Render scratchpad entries as a newline-delimited prompt block.
 *
 * - Ordering is newest-LAST (entries are sorted ascending by created_at), so
 *   the most recent context sits closest to the model's generation point.
 * - Each line: "- [<kind> by <agent_id>, confidence <X.XX>] <content>" where
 *   content is truncated to 500 chars and confidence is fixed to 2 decimals.
 * - Total output is clamped to `maxChars` by dropping the OLDEST entries first.
 * - Returns "" for empty input.
 */
export function formatEntriesForPrompt(
  entries: Array<{
    agent_id: string;
    kind: string;
    confidence: number;
    content: string;
    created_at: number;
  }>,
  maxChars = 4000,
): string {
  if (entries.length === 0) return "";

  // Newest-last ordering.
  const sorted = [...entries].sort((a, b) => a.created_at - b.created_at);

  const lines = sorted.map((e) => {
    const content =
      e.content.length > MAX_CONTENT_CHARS
        ? e.content.slice(0, MAX_CONTENT_CHARS)
        : e.content;
    const confidence = e.confidence.toFixed(2);
    return `- [${e.kind} by ${e.agent_id}, confidence ${confidence}] ${content}`;
  });

  // Drop oldest lines (front of the array) until the joined block fits.
  let start = 0;
  while (start < lines.length) {
    const candidate = lines.slice(start).join("\n");
    if (candidate.length <= maxChars) return candidate;
    start += 1;
  }

  // Every individual line exceeds maxChars; return the newest one anyway so the
  // caller still gets the latest context rather than an empty string.
  return lines[lines.length - 1];
}

interface ContextEntry {
  entry_id?: string;
  artifact_id?: string;
  agent_id: string;
  kind: string;
  confidence: number;
  content: string;
  created_at: number;
}

/**
 * Merge dependency-output entries and semantic-recall entries into a single
 * prompt block for a node's child agent.
 *
 * - Dependency entries ALWAYS come first, then recall entries.
 * - De-duplicated by `entry_id`, keeping the first occurrence (so a recall
 *   entry that re-surfaces a dependency entry is dropped). Entries that lack an
 *   `entry_id` are never deduped against each other.
 * - Empty + empty returns "".
 * - The char budget is applied by delegating the merged, ordered list to
 *   formatEntriesForPrompt (which drops OLDEST entries first to fit).
 */
export function assembleNodeContext(args: {
  dependencyEntries: ContextEntry[];
  recallEntries: ContextEntry[];
  maxChars?: number;
}): string {
  const merged = [...args.dependencyEntries, ...args.recallEntries];
  if (merged.length === 0) return "";

  const seen = new Set<string>();
  const deduped: ContextEntry[] = [];
  for (const entry of merged) {
    if (entry.entry_id !== undefined) {
      if (seen.has(entry.entry_id)) continue;
      seen.add(entry.entry_id);
    }
    deduped.push(entry);
  }

  return formatEntriesForPrompt(deduped, args.maxChars ?? 4000);
}

type PointerEntry = ContextEntry & {
  namespace?: string;
  revision?: number;
  content_format?: string;
};

const MIN_EXCERPT_CHARS = 100;

function uniqueByEntryId(entries: PointerEntry[]): PointerEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (!entry.entry_id) return true;
    if (seen.has(entry.entry_id)) return false;
    seen.add(entry.entry_id);
    return true;
  });
}

/**
 * Compact blackboard view for worker prompts. Each row carries a link, the
 * note's full length and an excerpt, so a worker can see when text is missing
 * and open the rest with blackboard_read.
 *
 * `required` notes (upstream results and critiques) use any spare budget for
 * longer excerpts. `related` notes (semantic recall) are dropped first when the
 * block does not fit, then `required` ones from the end of the list.
 */
export function assembleBlackboardPointers(args: {
  dagId: string;
  required: PointerEntry[];
  related: PointerEntry[];
  maxChars?: number;
  format?: AgentFormat;
}): string {
  const all = uniqueByEntryId([...args.required, ...args.related]);
  if (all.length === 0) return "";
  const required = new Set(args.required);
  const requiredCount = all.filter((entry) => required.has(entry)).length;
  const maxChars = args.maxChars ?? 4000;

  const render = (entries: PointerEntry[], requiredExcerpt: number): string => {
    const rows = [...entries]
      .sort((a, b) => a.created_at - b.created_at)
      .map((entry) => ({
        ref: entry.entry_id
          ? blackboardRef(args.dagId, entry.namespace, entry.entry_id)
          : `bb://${args.dagId}/${entry.namespace ?? "general"}`,
        artifact_ref: entry.artifact_id
          ? `artifact://${entry.artifact_id}`
          : undefined,
        namespace: entry.namespace ?? "general",
        kind: entry.kind,
        writer: entry.agent_id,
        confidence: Number(entry.confidence.toFixed(2)),
        revision: entry.revision ?? 0,
        format: entry.content_format ?? "text",
        total_chars: entry.content.length,
        excerpt: entry.content.slice(
          0,
          safeCutIndex(
            entry.content,
            required.has(entry) ? requiredExcerpt : MAX_CONTENT_CHARS,
          ),
        ),
      }));
    return formatStructuredBlock("Blackboard pointers", { entries: rows }, {
      override: args.format,
    }).text;
  };

  let kept = all;
  let excerpt = Math.max(
    MIN_EXCERPT_CHARS,
    Math.floor(maxChars / Math.max(1, requiredCount)),
  );
  let block = render(kept, excerpt);
  while (block.length > maxChars) {
    if (requiredCount > 0 && excerpt > MAX_CONTENT_CHARS) {
      excerpt = Math.max(MAX_CONTENT_CHARS, Math.floor(excerpt * 0.9));
    } else if (kept.length > requiredCount) {
      kept = kept.slice(0, -1);
    } else if (excerpt > MIN_EXCERPT_CHARS) {
      excerpt = Math.max(MIN_EXCERPT_CHARS, Math.floor(excerpt * 0.9));
    } else if (kept.length > 1) {
      kept = kept.slice(0, -1);
    } else {
      break;
    }
    block = render(kept, excerpt);
  }
  return block;
}
