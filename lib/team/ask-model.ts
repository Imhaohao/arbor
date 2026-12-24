// Calls to our own model. Its failures must never be mistaken for an outside
// agent's, so they come back as ModelUnavailable.

import { activeLimits, Interrupted } from "./limits";

export class ModelUnavailable extends Error {}

const ATTEMPTS = 3;
const FIRST_WAIT_MS = 2_000;

/**
 * The HTTP status of a refused call, as in "azure-openai 429: ...". Other
 * errors can quote the model's own words, where "450 USD" is not a status.
 */
function statusIn(message: string): number | undefined {
  const found = /^[a-z][a-z -]{0,40}[ :]\(?([45]\d\d)\b/i.exec(message);
  return found && !/json/i.test(message.slice(0, found[0].length)) ? Number(found[1]) : undefined;
}

export function isTemporary(error: unknown): boolean {
  const { name = "", message = "" } = error instanceof Error ? error : { message: String(error) };
  if (name === "SyntaxError" || /could not parse json/i.test(message)) return true;
  const status = statusIn(message);
  if (status) return status === 408 || status === 409 || status === 429 || status >= 500;
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /timeout|timed out|fetch failed|network|socket|returned no/i.test(message)
  );
}

export async function askModel<T>(call: () => Promise<T>, firstWaitMs = FIRST_WAIT_MS): Promise<T> {
  const limits = activeLimits();
  for (let attempt = 1; ; attempt++) {
    limits?.check();
    try {
      return await (limits ? limits.wait(call()) : call());
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // The model refused this particular request, for example one agent's odd tool schema.
      if (statusIn(message) === 400) throw error;
      if (attempt === ATTEMPTS || !isTemporary(error)) {
        throw new ModelUnavailable(`our own model did not answer: ${message.slice(0, 200)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, firstWaitMs * attempt * attempt));
    }
  }
}
