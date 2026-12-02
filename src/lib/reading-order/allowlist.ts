/**
 * `raw` is READING_ORDER_USER_IDS: comma-separated Supabase user ids. Entries
 * are trimmed, empty ones ignored, and a match is exact: unset or empty means
 * the feature is closed to everyone.
 */
export function isAllowed(userId: string, raw: string | undefined): boolean {
  if (userId === "" || !raw) return false;
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .some((entry) => entry !== "" && entry === userId);
}
