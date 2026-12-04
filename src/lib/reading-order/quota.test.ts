// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { claimSlot, QUOTA_CHECK_TIMEOUT_MS } from "./quota";

const cfg = (fetchImpl: typeof fetch) => ({ url: "https://proj.supabase.co", anonKey: "anon-key", fetchImpl });
const reply = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("claimSlot", () => {
  it("ok only on a 200 with allowed true", async () => {
    const f = reply({ allowed: true, reason: "ok", remaining: 1 });
    expect(await claimSlot("tok", cfg(f))).toEqual({ kind: "ok", remaining: 1 });
    expect(await claimSlot("tok", cfg(reply({ allowed: true, reason: "ok", remaining: 0 })))).toEqual({ kind: "ok", remaining: 0 });
    // controls: allowed true with an unusable remaining, or allowed not true, is never ok
    for (const remaining of [-1, 1.5, "1", null, undefined]) {
      expect(await claimSlot("tok", cfg(reply({ allowed: true, reason: "ok", remaining })))).toEqual({ kind: "error" });
    }
    expect(await claimSlot("tok", cfg(reply({ allowed: "true", remaining: 1 })))).toEqual({ kind: "error" });
  });

  it("calls the RPC with the caller's token, an empty body and a timeout", async () => {
    const f = reply({ allowed: true, reason: "ok", remaining: 1 });
    await claimSlot("tok.en", cfg(f));
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://proj.supabase.co/rest/v1/rpc/claim_reading_order_slot");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ apikey: "anon-key", Authorization: "Bearer tok.en", "Content-Type": "application/json" });
    expect(init.body).toBe("{}");
    expect(init.cache).toBe("no-store");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(QUOTA_CHECK_TIMEOUT_MS).toBe(3_000);
  });

  it("user and global map from a refused 200", async () => {
    expect(await claimSlot("t", cfg(reply({ allowed: false, reason: "user", remaining: 0 })))).toEqual({ kind: "user" });
    expect(await claimSlot("t", cfg(reply({ allowed: false, reason: "global", remaining: 0 })))).toEqual({ kind: "global" });
    expect(await claimSlot("t", cfg(reply({ allowed: false, reason: "other", remaining: 0 })))).toEqual({ kind: "error" });
  });

  it("404 is error", async () => {
    expect(await claimSlot("t", cfg(reply({ message: "not found" }, 404)))).toEqual({ kind: "error" });
  });

  it("malformed 200 is error", async () => {
    for (const body of ["not json", "null", "[]", "{}", '"ok"']) {
      expect(await claimSlot("t", cfg(reply(body)))).toEqual({ kind: "error" });
    }
  });

  it("4xx and 5xx are error, even with an allowed body", async () => {
    for (const status of [400, 401, 403, 500, 503]) {
      expect(await claimSlot("t", cfg(reply({ allowed: true, reason: "ok", remaining: 1 }, status)))).toEqual({ kind: "error" });
    }
  });

  it("thrown fetch is error", async () => {
    const f = vi.fn(async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch;
    expect(await claimSlot("t", cfg(f))).toEqual({ kind: "error" });
  });
});
