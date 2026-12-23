import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real Supabase client under the real AuthProvider, books.ts and sync.ts: only
// fetch is a stand-in. Synthetic data only.

const API = "https://project.example.test";
const URL_USER = "11111111-1111-4111-8111-111111111111";
const TYPED_USER = "22222222-2222-4222-8222-222222222222";

const base64url = (value: object) =>
  btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** What the auth server hands out for a user. */
function grantFor(userId: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = [{ alg: "HS256", typ: "JWT" }, { sub: userId, exp }, {}].map(base64url).join(".");
  return { access_token: jwt, refresh_token: crypto.randomUUID(), expires_in: "3600", token_type: "bearer" };
}

const userRecord = (id: string) => ({ id, aud: "authenticated", email: `${id[0]}@example.test` });

const urlSession = () => new URLSearchParams(grantFor(URL_USER)).toString();

let uploadedRows: Array<{ user_id: string; title: string }>;
let cleanup: () => void = () => {};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  if (pathname === "/auth/v1/user") return json(userRecord(URL_USER));
  if (pathname === "/auth/v1/verify") {
    return json({ ...grantFor(TYPED_USER), expires_in: 3600, user: userRecord(TYPED_USER) });
  }
  // An account that has synced before: no "transfer your books?" question.
  if (pathname === "/rest/v1/sync_metadata") return json({ last_synced_at: "2026-01-01T00:00:00.000Z" });
  if (pathname === "/rest/v1/books" && request.method === "POST") {
    uploadedRows.push(...[await request.json()].flat());
    return json([], 201);
  }
  return json([]);
}

/** Loads the app at `address`, by default on a device where a book was just added. */
async function openApp(address: string, { addsBook = true } = {}) {
  window.history.replaceState(null, "", address);
  vi.resetModules();
  // Imported after the reset, so that everything shares one copy of React.
  const { act, cleanup: unmount, render, waitFor } = await import("@testing-library/react");
  const { addBook } = await import("./books");
  const { db } = await import("./db");
  const { supabase } = await import("./supabase");
  const { AuthProvider, useAuth } = await import("./auth");
  cleanup = unmount;

  if (addsBook) {
    await addBook({ title: "Synthetic title", author: "Synthetic author", coverUrl: "", stage: "tsundoku" });
  }

  const seen: { auth?: ReturnType<typeof useAuth> } = {};
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
  function Probe() {
    const auth = useAuth();
    return <button onClick={() => (seen.auth = auth)}>read</button>;
  }
  const auth = () => {
    document.querySelector("button")!.click();
    return seen.auth!;
  };
  await waitFor(() => expect(auth().isLoading).toBe(false));
  // Long enough for a session found at start-up to be announced and the queue sent.
  await act(() => new Promise((resolve) => setTimeout(resolve, 200)));

  return { act, waitFor, supabase: supabase!, db, auth };
}

beforeEach(() => {
  uploadedRows = [];
  localStorage.clear();
  Dexie.dependencies.indexedDB = new IDBFactory();
  vi.stubGlobal("indexedDB", Dexie.dependencies.indexedDB);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", API);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  vi.stubGlobal("fetch", vi.fn(answer));
});

afterEach(() => {
  cleanup();
  cleanup = () => {};
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

// Regression: 2026-12-23 — the client accepted a session from the page's address.
describe("signing in", () => {
  it.each([
    ["fragment", () => `/#${urlSession()}`],
    ["query string", () => `/?${urlSession()}`],
  ])("ignores a session carried by the address (%s)", async (_where, address) => {
    const app = await openApp(address());

    const { data } = await app.supabase.auth.getSession();
    expect.soft(data.session).toBeNull();
    expect.soft(app.auth().isSignedIn).toBe(false);
    expect.soft(uploadedRows).toEqual([]);
    expect.soft(await app.db.sync_queue.count()).toBe(1);
  });

  it("keeps the open session when the address carries another", async () => {
    const before = await openApp("/", { addsBook: false });
    await before.act(() => before.auth().verifyOtpCode("reader@example.test", "123456"));
    cleanup();

    const app = await openApp(`/#${urlSession()}`);

    expect.soft(app.auth().user?.id).toBe(TYPED_USER);
    expect.soft(uploadedRows.map((row) => row.user_id)).toEqual([TYPED_USER]);
  });

  it("still accepts a typed code, and sends the waiting book to that account", async () => {
    const app = await openApp("/");

    const result = await app.act(() => app.auth().verifyOtpCode("reader@example.test", "123456"));

    expect(result).toEqual({ error: null });
    await app.waitFor(() => expect(uploadedRows).toHaveLength(1));
    expect(app.auth().user?.id).toBe(TYPED_USER);
    expect(uploadedRows[0]).toMatchObject({ user_id: TYPED_USER, title: "Synthetic title" });
  });
});
