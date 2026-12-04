/** The route's `maxDuration` also has to hold the model call's timeout: the slot claim gets only this much. */
export const QUOTA_CHECK_TIMEOUT_MS = 3_000;

export type ClaimResult = { kind: "ok"; remaining: number } | { kind: "user" | "global" | "error" };

/**
 * Claims one of today's reading-order slots through `claim_reading_order_slot()`,
 * called with the caller's own token so the database sees their uid. Only a 200
 * whose body says `allowed: true` with a non-negative integer `remaining` is `ok`;
 * a refused 200 names its reason; every other outcome (404 before the migration
 * is applied, a malformed body, 4xx, 5xx, a thrown fetch, a timeout) is `error`,
 * so the route can fail closed without telling the cases apart.
 */
export async function claimSlot(
  token: string,
  cfg: { url: string; anonKey: string; fetchImpl?: typeof fetch },
): Promise<ClaimResult> {
  const doFetch = cfg.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`${cfg.url}/rest/v1/rpc/claim_reading_order_slot`, {
      method: "POST",
      headers: { apikey: cfg.anonKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{}",
      cache: "no-store",
      signal: AbortSignal.timeout(QUOTA_CHECK_TIMEOUT_MS),
    });
    if (res.status !== 200) return { kind: "error" };
    const body = (await res.json()) as { allowed?: unknown; reason?: unknown; remaining?: unknown } | null;
    if (body?.allowed === true) {
      const remaining = body.remaining;
      return typeof remaining === "number" && Number.isInteger(remaining) && remaining >= 0
        ? { kind: "ok", remaining }
        : { kind: "error" };
    }
    if (body?.allowed === false && (body.reason === "user" || body.reason === "global")) {
      return { kind: body.reason };
    }
    return { kind: "error" };
  } catch {
    return { kind: "error" };
  }
}
