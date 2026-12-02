// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { verifyBearer, SESSION_CHECK_TIMEOUT_MS } from "./auth";

const cfg = (fetchImpl: typeof fetch) => ({
  url: "https://proj.supabase.co",
  anonKey: "anon-key",
  fetchImpl,
});
const ok = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("verifyBearer", () => {
  it("returns null without a header, without calling fetch", async () => {
    const f = ok({ id: "u1" });
    expect(await verifyBearer(null, cfg(f))).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it.each(["", "Bearer", "Bearer ", "Basic abc", "abc", "Bearer a b", " Bearer abc", "Bearer abc ", "Bearer  abc"])(
    "returns null on the malformed header %j",
    async (h) => {
      const f = ok({ id: "u1" });
      expect(await verifyBearer(h, cfg(f))).toBeNull();
      expect(f).not.toHaveBeenCalled();
    },
  );

  it("returns null on a 401", async () => {
    expect(await verifyBearer("Bearer t", cfg(ok({ id: "u1" }, 401)))).toBeNull();
  });

  it("returns null on any non-200 status, even with an id in the body", async () => {
    expect(await verifyBearer("Bearer t", cfg(ok({ id: "u1" }, 204)))).toBeNull();
    expect(await verifyBearer("Bearer t", cfg(ok({ id: "u1" }, 500)))).toBeNull();
  });

  it("returns the user id and token on a 200, and calls the auth endpoint with both headers", async () => {
    const f = ok({ id: "user-123" });
    expect(await verifyBearer("Bearer tok.en", cfg(f))).toEqual({ userId: "user-123", token: "tok.en" });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://proj.supabase.co/auth/v1/user");
    expect(init.method ?? "GET").toBe("GET");
    expect(init.headers).toEqual({ apikey: "anon-key", Authorization: "Bearer tok.en" });
  });

  it("accepts the scheme in any case", async () => {
    expect(await verifyBearer("bEaReR t", cfg(ok({ id: "u" })))).toEqual({ userId: "u", token: "t" });
  });

  it("returns null when fetch throws", async () => {
    const f = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await verifyBearer("Bearer t", cfg(f))).toBeNull();
  });

  it.each([
    ["no id", {}],
    ["empty id", { id: "" }],
    ["numeric id", { id: 42 }],
    ["null id", { id: null }],
    ["array body", []],
    ["null body", null],
    ["string body", "x"],
  ])("returns null on a 200 with a malformed body (%s)", async (_n, body) => {
    expect(await verifyBearer("Bearer t", cfg(ok(body)))).toBeNull();
  });

  it("returns null on a 200 whose body is not JSON", async () => {
    const f = vi.fn(async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    expect(await verifyBearer("Bearer t", cfg(f))).toBeNull();
  });

  it("aborts the session check after 3 s", async () => {
    expect(SESSION_CHECK_TIMEOUT_MS).toBe(3_000);
    const spy = vi.spyOn(AbortSignal, "timeout");
    await verifyBearer("Bearer t", cfg(ok({ id: "u" })));
    expect(spy).toHaveBeenCalledWith(3_000);
    spy.mockRestore();
  });

  it("returns null when the fetch is aborted by its signal", async () => {
    const f = vi.fn(
      (_u: string, init: RequestInit) =>
        new Promise((_res, rej) => {
          init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "TimeoutError")));
        }),
    ) as unknown as typeof fetch;
    vi.useFakeTimers();
    const p = verifyBearer("Bearer t", cfg(f));
    await vi.advanceTimersByTimeAsync(3_001);
    expect(await p).toBeNull();
    vi.useRealTimers();
  });
});
