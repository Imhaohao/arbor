// What stops a run: its spending limit, its time limit, or the user. Every call
// to our own model checks the limits of the run it belongs to (see ask-model.ts).

import { AsyncLocalStorage } from "node:async_hooks";

export class Interrupted extends Error {}

export interface LimitOptions {
  maxUsd: number;
  maxMs: number;
  /** Spent before these limits began. */
  spentUsd?: number;
  /** Fires when the user stops the run. */
  cancel?: AbortSignal;
}

export class Limits {
  spentUsd: number;
  private readonly maxUsd: number;
  private readonly stopped = new AbortController();
  private readonly timer: NodeJS.Timeout;

  constructor({ maxUsd, maxMs, spentUsd = 0, cancel }: LimitOptions) {
    if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error("the spending limit must be a number above 0");
    this.maxUsd = maxUsd;
    this.spentUsd = spentUsd;
    const stop = (reason: string) => this.stopped.abort(new Interrupted(reason));
    this.timer = setTimeout(() => stop(`stopped at the time limit of ${Math.round(maxMs / 1000)} seconds`), maxMs);
    if (cancel?.aborted) stop("cancelled");
    cancel?.addEventListener("abort", () => stop("cancelled"), { once: true, signal: this.stopped.signal });
  }

  /** Runs `work` so that everything it calls can find these limits, and clears the clock afterwards. */
  async around<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await active.run(this, work);
    } finally {
      clearTimeout(this.timer);
    }
  }

  /** Throws when the run may not start anything new. */
  check(): void {
    this.stopped.signal.throwIfAborted();
    if (this.spentUsd >= this.maxUsd) {
      throw new Interrupted(`stopped at the spending limit of $${this.maxUsd.toFixed(2)}`);
    }
  }

  async wait<T>(work: Promise<T>): Promise<T> {
    const { signal } = this.stopped;
    let stop: () => void = () => undefined;
    const interruption = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([work, interruption]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
}

const active = new AsyncLocalStorage<Limits>();

/** The limits of the run this code is part of, or undefined outside a run. */
export function activeLimits(): Limits | undefined {
  return active.getStore();
}

/** Gives up on an outside server after `ms`, whatever that server does. */
export async function withinTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} seconds`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
