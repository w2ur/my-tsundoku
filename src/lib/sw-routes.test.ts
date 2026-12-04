import { describe, it, expect } from "vitest";
import { isReadingOrderRequest, isSupabaseApiRequest } from "./sw-routes";

describe("isSupabaseApiRequest", () => {
  const u = (s: string) => new URL(s);

  it("matches Supabase REST reads and writes", () => {
    expect(isSupabaseApiRequest(u("https://abc.supabase.co/rest/v1/books?select=*"))).toBe(true);
  });

  it("matches Supabase auth calls", () => {
    expect(isSupabaseApiRequest(u("https://abc.supabase.co/auth/v1/token"))).toBe(true);
  });

  it("leaves Supabase Storage cacheable so covers work offline", () => {
    expect(isSupabaseApiRequest(u("https://abc.supabase.co/storage/v1/object/public/covers/a.jpg"))).toBe(false);
  });

  it("ignores same-origin app requests", () => {
    expect(isSupabaseApiRequest(u("https://www.my-tsundoku.app/rest/v1/books"))).toBe(false);
  });

  it("ignores other third-party APIs", () => {
    expect(isSupabaseApiRequest(u("https://openlibrary.org/rest/v1/books"))).toBe(false);
  });

  it("is not fooled by a lookalike host", () => {
    expect(isSupabaseApiRequest(u("https://evil-supabase.co.attacker.com/rest/v1/books"))).toBe(false);
    expect(isSupabaseApiRequest(u("https://notsupabase.co/rest/v1/books"))).toBe(false);
  });
});

describe("isReadingOrderRequest", () => {
  const u = (s: string) => new URL(s);

  it("matches the reading-order route, which answers per account and must not be cached", () => {
    expect(isReadingOrderRequest(u("https://www.my-tsundoku.app/api/reading-order"))).toBe(true);
  });

  it("is not matched by the Supabase rule, so it needs its own NetworkOnly entry", () => {
    expect(isSupabaseApiRequest(u("https://www.my-tsundoku.app/api/reading-order"))).toBe(false);
  });

  it("leaves other routes to the caching rules", () => {
    expect(isReadingOrderRequest(u("https://www.my-tsundoku.app/api/keepalive"))).toBe(false);
    expect(isReadingOrderRequest(u("https://www.my-tsundoku.app/api/reading-order-extra"))).toBe(false);
  });
});
