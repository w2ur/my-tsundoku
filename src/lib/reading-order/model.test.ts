// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  create: vi.fn(),
  ctorOpts: [] as unknown[],
}));

vi.mock("@anthropic-ai/sdk", () => {
  class APIError extends Error {
    status?: number;
    type?: string | null;
  }
  class APIConnectionTimeoutError extends APIError {}
  class Anthropic {
    static APIError = APIError;
    static APIConnectionTimeoutError = APIConnectionTimeoutError;
    beta = { messages: { create: h.create } };
    constructor(opts: unknown) {
      h.ctorOpts.push(opts);
    }
  }
  return { default: Anthropic };
});

import Anthropic from "@anthropic-ai/sdk";
import { callModel, ModelError } from "./model";

// Captured at module scope, before any beforeEach empties the array.
const ctorCallsAtImport = h.ctorOpts.length;

type MockErrors = {
  APIError: new (m: string) => Error & { status?: number; type?: string | null };
  APIConnectionTimeoutError: new (m: string) => Error;
};
const Errs = Anthropic as unknown as MockErrors;

const input = { system: "SYS-TEXT", user: "SECRET-BOOK-TITLE", schema: { type: "object", properties: {} } };
const cfg = { apiKey: "sk-test" };
const reply = (over: Record<string, unknown> = {}) => ({
  stop_reason: "end_turn",
  content: [{ type: "text", text: '{"next":[],"threads":[],"unknown":[]}' }],
  model: "claude-sonnet-5-5",
  usage: { input_tokens: 120, output_tokens: 45, iterations: null },
  ...over,
});

beforeEach(() => {
  h.create.mockReset();
  h.ctorOpts.length = 0;
});

describe("callModel", () => {
  it("sends exactly this set of top-level request keys, and no cache_control anywhere", async () => {
    h.create.mockResolvedValue(reply());
    await callModel(input, cfg);
    const body = h.create.mock.calls[0][0];
    expect(Object.keys(body).sort()).toEqual(
      ["betas", "fallbacks", "max_tokens", "messages", "model", "output_config", "system"].sort(),
    );
    expect(JSON.stringify(body)).not.toContain("cache_control");
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("tool_choice");
  });

  it("uses the model id claude-sonnet-5-5, the fixed limits, medium effort and the schema unchanged", async () => {
    h.create.mockResolvedValue(reply());
    await callModel(input, cfg);
    const body = h.create.mock.calls[0][0];
    expect(body.model).toBe("claude-sonnet-5-5");
    expect(body.max_tokens).toBe(6000);
    expect(body.system).toBe("SYS-TEXT");
    expect(body.messages).toEqual([{ role: "user", content: "SECRET-BOOK-TITLE" }]);
    expect(body.output_config.effort).toBe("medium");
    expect(body.output_config.format).toEqual({ type: "json_schema", schema: input.schema });
    expect(body.output_config.format.schema).toBe(input.schema);
    expect(body.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(body.fallbacks).toBe("default");
  });

  it("uses no retries and a 50 s timeout, with the key from cfg", async () => {
    h.create.mockResolvedValue(reply());
    await callModel(input, cfg);
    expect(h.ctorOpts).toEqual([{ apiKey: "sk-test", maxRetries: 0, timeout: 50_000 }]);
  });

  it("returns the parsed JSON and the token counts", async () => {
    h.create.mockResolvedValue(reply());
    expect(await callModel(input, cfg)).toEqual({
      raw: { next: [], threads: [], unknown: [] },
      usage: { input: 120, output: 45 },
      model: "claude-sonnet-5-5",
      fallback: false,
    });
  });

  it("sums every attempt of a call that fell back, and says which model answered", async () => {
    h.create.mockResolvedValue(
      reply({
        model: "claude-fallback-test",
        usage: {
          input_tokens: 80,
          output_tokens: 30,
          iterations: [
            { type: "message", model: "claude-sonnet-5-5", input_tokens: 120, output_tokens: 10 },
            { type: "fallback_message", model: "claude-fallback-test", input_tokens: 80, output_tokens: 30 },
          ],
        },
      }),
    );
    expect(await callModel(input, cfg)).toMatchObject({
      usage: { input: 200, output: 40 },
      model: "claude-fallback-test",
      fallback: true,
    });
  });

  it("reports no fallback when the iterations hold message entries only", async () => {
    h.create.mockResolvedValue(
      reply({
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          iterations: [{ type: "message", model: "claude-sonnet-5-5", input_tokens: 120, output_tokens: 45 }],
        },
      }),
    );
    expect(await callModel(input, cfg)).toMatchObject({ usage: { input: 120, output: 45 }, fallback: false });
  });

  it("carries the status and error type of an API error, never its message", async () => {
    const e = new Errs.APIError("400 echo SECRET-BOOK-TITLE");
    e.status = 400;
    e.type = "invalid_request_error";
    h.create.mockRejectedValue(e);
    const err = await callModel(input, cfg).catch((x) => x);
    expect(err).toMatchObject({ kind: "api", status: 400, errorType: "invalid_request_error" });
    expect(err.message).not.toContain("SECRET-BOOK-TITLE");
  });

  it("ignores non-text blocks and joins text blocks", async () => {
    h.create.mockResolvedValue(
      reply({
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: '{"a":' },
          { type: "text", text: "1}" },
        ],
      }),
    );
    expect((await callModel(input, cfg)).raw).toEqual({ a: 1 });
  });

  it("throws ModelError(refusal) on stop_reason refusal, before reading content", async () => {
    h.create.mockResolvedValue(reply({ stop_reason: "refusal", content: [] }));
    await expect(callModel(input, cfg)).rejects.toMatchObject({ name: "ModelError", kind: "refusal" });
  });

  it("throws ModelError(max_tokens) on a max_tokens stop", async () => {
    h.create.mockResolvedValue(reply({ stop_reason: "max_tokens", content: [{ type: "text", text: '{"next":' }] }));
    await expect(callModel(input, cfg)).rejects.toMatchObject({ kind: "max_tokens" });
  });

  it.each([
    ["not JSON", [{ type: "text", text: "Voici : pas du JSON" }]],
    ["no text block", [{ type: "thinking", thinking: "" }]],
    ["empty content", []],
  ])("throws ModelError(bad_output) when the answer is %s", async (_n, content) => {
    h.create.mockResolvedValue(reply({ content }));
    await expect(callModel(input, cfg)).rejects.toMatchObject({ kind: "bad_output" });
  });

  it("wraps an SDK timeout as ModelError(timeout)", async () => {
    h.create.mockRejectedValue(new Errs.APIConnectionTimeoutError("Request timed out."));
    await expect(callModel(input, cfg)).rejects.toMatchObject({ kind: "timeout" });
  });

  it("wraps any other SDK error as ModelError(api), without the request text", async () => {
    const e = new Errs.APIError("400 echo SECRET-BOOK-TITLE SYS-TEXT");
    e.status = 400;
    h.create.mockRejectedValue(e);
    const err = await callModel(input, cfg).catch((x) => x);
    expect(err).toBeInstanceOf(ModelError);
    expect(err.kind).toBe("api");
    expect(err.message).not.toContain("SECRET-BOOK-TITLE");
    expect(err.message).not.toContain("SYS-TEXT");
    expect(err.cause).toBeUndefined();
  });

  // Changed intent: a non-SDK throw used to be called "api" with no status; it is now "unexpected"
  // and carries its class name, so the log can tell it from an upstream API failure.
  it("a non-API throw is classified unexpected with its class name", async () => {
    h.create.mockRejectedValue(new TypeError("boom SECRET-BOOK-TITLE"));
    const err = await callModel(input, cfg).catch((x) => x);
    expect(err).toBeInstanceOf(ModelError);
    expect(err.kind).toBe("unexpected");
    expect(err.errorClass).toBe("TypeError");
    expect(err.message).not.toContain("SECRET-BOOK-TITLE");
  });

  it("does not construct the SDK client at import time (CI has no key)", () => {
    expect(ctorCallsAtImport).toBe(0);
  });
});
