/** The route's `maxDuration` also has to hold the model call's timeout: the session check gets only this much. */
export const SESSION_CHECK_TIMEOUT_MS = 3_000;

const BEARER = /^bearer ([^\s]+)$/i;

/**
 * Checks a caller's Supabase session by asking the auth server who the token
 * belongs to. Accepts only `Authorization: Bearer <token>`; anything else,
 * any non-200, a thrown fetch or a body without a non-empty string `id` is
 * `null`, so the route can answer 401 without telling the cases apart.
 */
export async function verifyBearer(
  header: string | null,
  cfg: { url: string; anonKey: string; fetchImpl?: typeof fetch },
): Promise<{ userId: string; token: string } | null> {
  const match = header === null ? null : BEARER.exec(header);
  if (!match) return null;
  const token = match[1];
  const doFetch = cfg.fetchImpl ?? fetch;

  try {
    const res = await doFetch(`${cfg.url}/auth/v1/user`, {
      headers: { apikey: cfg.anonKey, Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    if (res.status !== 200) return null;
    const body: unknown = await res.json();
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || id === "") return null;
    return { userId: id, token };
  } catch {
    return null;
  }
}
