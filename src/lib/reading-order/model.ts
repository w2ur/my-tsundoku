import Anthropic from "@anthropic-ai/sdk";

export type ModelErrorKind = "refusal" | "max_tokens" | "timeout" | "bad_output" | "api";

/**
 * The only error the route sees from the model call. Messages are fixed text:
 * never the SDK's message and never the request, which holds the reader's shelf.
 */
export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  constructor(kind: ModelErrorKind, message: string) {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
  }
}

const MODEL = "claude-sonnet-5-5";

/** One paid request, never retried: a retry would double the bill on a slow answer. */
export async function callModel(
  input: { system: string; user: string; schema: object },
  cfg: { apiKey: string },
): Promise<{ raw: unknown; usage: { input: number; output: number } }> {
  const client = new Anthropic({ apiKey: cfg.apiKey, maxRetries: 0, timeout: 50_000 });

  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 6000,
      system: input.system,
      messages: [{ role: "user", content: input.user }],
      output_config: {
        effort: "medium",
        format: { type: "json_schema", schema: input.schema as Record<string, unknown> },
      },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  } catch (error) {
    if (error instanceof Anthropic.APIConnectionTimeoutError) {
      throw new ModelError("timeout", "Model call timed out");
    }
    const status = error instanceof Anthropic.APIError ? error.status : undefined;
    throw new ModelError("api", status ? `Model call failed (status ${status})` : "Model call failed");
  }

  if (response.stop_reason === "refusal") throw new ModelError("refusal", "Model refused the request");
  if (response.stop_reason === "max_tokens") throw new ModelError("max_tokens", "Model answer was cut off");

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ModelError("bad_output", "Model answer is not valid JSON");
  }

  return { raw, usage: { input: response.usage.input_tokens, output: response.usage.output_tokens } };
}
