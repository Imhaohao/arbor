/** Server-side only: the shared secret that opens operator functions in Convex. */
export function adminToken(): string {
  const token = process.env.ARBOR_ADMIN_TOKEN?.trim();
  if (!token) throw new Error("ARBOR_ADMIN_TOKEN is not set");
  return token;
}
