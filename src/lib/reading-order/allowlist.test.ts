// @vitest-environment node
import { describe, it, expect } from "vitest";
import { isAllowed } from "./allowlist";

describe("isAllowed", () => {
  it("is false for an unset, empty or whitespace list", () => {
    expect(isAllowed("u1", undefined)).toBe(false);
    expect(isAllowed("u1", "")).toBe(false);
    expect(isAllowed("u1", "   ")).toBe(false);
    expect(isAllowed("u1", " , ,")).toBe(false);
  });

  it("is false for an empty user id even when the list has empty entries", () => {
    expect(isAllowed("", "a,,b")).toBe(false);
  });

  it("matches an exact entry, trimming around it", () => {
    expect(isAllowed("u1", "u1")).toBe(true);
    expect(isAllowed("u2", "u1, u2 ,u3")).toBe(true);
    expect(isAllowed("u3", "u1,\nu3\n")).toBe(true);
  });

  it("is false for an id that is a prefix, a suffix or a substring of a listed one", () => {
    expect(isAllowed("u1", "u12")).toBe(false);
    expect(isAllowed("2", "u12")).toBe(false);
    expect(isAllowed("u12", "u1,u123")).toBe(false);
  });

  it("is case-sensitive", () => {
    expect(isAllowed("ABC", "abc")).toBe(false);
  });
});
