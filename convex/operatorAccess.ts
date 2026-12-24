// Gate for functions that only an Arbor operator, or the Next server acting for
// one, may call. Convex publishes every query, mutation and action to the
// internet, so an admin check in a Next route does not protect them.

import { ConvexError } from "convex/values";

export function constantTimeEqual(left: string, right: string): boolean {
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return diff === 0;
}

/** Throws unless the caller holds ARBOR_ADMIN_TOKEN. Closed when it is unset. */
export function requireOperator(adminToken: string): void {
  const expected = process.env.ARBOR_ADMIN_TOKEN?.trim();
  if (!expected) {
    throw new ConvexError("ARBOR_ADMIN_TOKEN is not set on the Convex deployment");
  }
  if (!constantTimeEqual(adminToken, expected)) {
    throw new ConvexError("Only an Arbor operator can do this");
  }
}
