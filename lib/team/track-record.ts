// What happened each time we used an agent. A listing can claim anything; this
// is what it did for us.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Outcome = "done" | "failed" | "locked";

interface Tally {
  done: number;
  failed: number;
  /** When it last asked for payment or a key in the middle of a call. */
  lockedAt?: string;
}

const LOCK_DAYS = 14;
const ASKS_FOR_MONEY_OR_KEY = /\b40[123]\b|payment required|x402|unauthori[sz]ed|api[ _-]?key/i;

/** Failing because of a paywall or missing key says nothing about skill, but it will happen again tomorrow. */
export function outcomeOf(failure: string | undefined, receipts: Array<{ ok: boolean; preview: string }>): Outcome {
  if (!failure) return "done";
  const blocked = receipts.filter((receipt) => ASKS_FOR_MONEY_OR_KEY.test(receipt.preview));
  return receipts.length > 0 && blocked.length === receipts.length ? "locked" : "failed";
}

export class TrackRecord {
  private readonly tallies: Record<string, Tally>;

  constructor(private readonly path?: string) {
    this.tallies = path ? readTallies(path) : {};
  }

  note(agentId: string, outcome: Outcome): void {
    const tally = (this.tallies[agentId] ??= { done: 0, failed: 0 });
    if (outcome === "locked") tally.lockedAt = new Date().toISOString();
    else {
      tally[outcome]++;
      if (outcome === "done") delete tally.lockedAt;
    }
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.new`, JSON.stringify(this.tallies));
    renameSync(`${this.path}.new`, this.path);
  }

  isLocked(agentId: string, now = Date.now()): boolean {
    const lockedAt = this.tallies[agentId]?.lockedAt;
    return lockedAt !== undefined && now - Date.parse(lockedAt) < LOCK_DAYS * 86_400_000;
  }

  describe(agentId: string): string {
    const tally = this.tallies[agentId];
    if (!tally || tally.done + tally.failed === 0) return "";
    return `Used before: ${tally.done} jobs done, ${tally.failed} not done.`;
  }
}

function readTallies(path: string): Record<string, Tally> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, Tally>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}
