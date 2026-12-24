// What happened each time we used an agent. A listing can claim anything; this
// is what it did for us. Several Claude sessions share the file, so each outcome
// is one added line and nobody rewrites what another session wrote.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type Outcome = "done" | "failed" | "locked";

interface Entry {
  agent: string;
  outcome: Outcome;
  at: string;
}

interface Tally {
  done: number;
  failed: number;
  /** When it last asked for payment or a key in the middle of a call. */
  lockedAt?: number;
}

const LOCK_DAYS = 14;
const ASKS_FOR_MONEY_OR_KEY = /\b40[123]\b|payment required|x402|unauthori[sz]ed|api[ _-]?key/i;

/** Failing because of a paywall or missing key says nothing about skill, but it will happen again tomorrow. */
export function outcomeOf(failure: string | undefined, receipts: Array<{ ok: boolean; preview: string }>): Outcome {
  if (!failure) return "done";
  const turnedAway = receipts.filter((receipt) => !receipt.ok && ASKS_FOR_MONEY_OR_KEY.test(receipt.preview));
  return receipts.length > 0 && turnedAway.length === receipts.length ? "locked" : "failed";
}

export class TrackRecord {
  private tallies = new Map<string, Tally>();

  constructor(private readonly path?: string) {
    this.refresh();
  }

  /** Picks up what other sessions have learned since. */
  refresh(): void {
    if (!this.path) return;
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Track record not read: ${(error as Error).message}`);
      return;
    }
    this.tallies = new Map();
    for (const line of text.split("\n")) {
      const entry = parseEntry(line);
      if (entry) this.count(entry);
    }
  }

  note(agent: string, outcome: Outcome): void {
    const entry: Entry = { agent, outcome, at: new Date().toISOString() };
    this.count(entry);
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      // Losing one note must not lose the work it is about.
      console.error(`Track record not saved: ${(error as Error).message}`);
    }
  }

  isLocked(agent: string, now = Date.now()): boolean {
    const lockedAt = this.tallies.get(agent)?.lockedAt;
    return lockedAt !== undefined && now - lockedAt < LOCK_DAYS * 86_400_000;
  }

  describe(agent: string): string {
    const tally = this.tallies.get(agent);
    if (!tally || tally.done + tally.failed === 0) return "";
    return `Used before: ${tally.done} jobs done, ${tally.failed} not done.`;
  }

  private count({ agent, outcome, at }: Entry): void {
    const tally = this.tallies.get(agent) ?? { done: 0, failed: 0 };
    if (outcome === "locked") tally.lockedAt = Date.parse(at);
    else tally[outcome]++;
    if (outcome === "done") delete tally.lockedAt;
    this.tallies.set(agent, tally);
  }
}

function parseEntry(line: string): Entry | undefined {
  try {
    const entry = JSON.parse(line) as Partial<Entry>;
    const known = entry.outcome === "done" || entry.outcome === "failed" || entry.outcome === "locked";
    return known && typeof entry.agent === "string" && typeof entry.at === "string" ? (entry as Entry) : undefined;
  } catch {
    return undefined;
  }
}
