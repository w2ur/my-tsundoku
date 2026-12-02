// @vitest-environment node
import { describe, it, expect, vi, afterEach } from "vitest";
import { handleReadingOrder, type HandlerDeps } from "./handler";
import { ModelError } from "./model";

const NOW = Date.UTC(2026, 11, 2);
const OWNER = "user-listed";
const ENV = {
  ANTHROPIC_API_KEY: "sk-test",
  NEXT_PUBLIC_SUPABASE_URL: "https://sb.test",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
  READING_ORDER_USER_IDS: OWNER,
};

const book = (id: string, title: string, author: string, over: Record<string, unknown> = {}) => ({
  id,
  title,
  author,
  stage: "tsundoku",
  isReading: false,
  createdAt: NOW - 86_400_000 * 10,
  ...over,
});
const BOOKS = [
  book("b1", "Le Titre Secret Un", "Auteure Confidentielle"),
  book("b2", "Le Titre Secret Deux", "Autre Plume Privee"),
  book("b3", "Livre Garde", "Gardien Discret", { stage: "bibliotheque" }),
];

const post = (body: unknown, token: string | null = "tok") =>
  new Request("https://x.test/api/reading-order", {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const get = (token: string | null = "tok") =>
  new Request("https://x.test/api/reading-order", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

function deps(over: Partial<HandlerDeps> = {}) {
  const verifyBearer = vi.fn(async (header: string | null) =>
    header === "Bearer tok" ? { userId: OWNER, token: "tok" } : header === "Bearer other" ? { userId: "stranger", token: "other" } : null,
  );
  const callModel = vi.fn(async () => ({
    raw: { next: [{ id: "p01", reason: "Parce que.", basis: "cycle" }, { id: "ZZZ", reason: "x", basis: "cycle" }], threads: [], unknown: [] },
    usage: { input: 100, output: 20 },
  }));
  const d = { env: ENV, verifyBearer, callModel, now: () => NOW, ...over } as HandlerDeps;
  return { d, verifyBearer, callModel };
}

const spies = () => ({
  info: vi.spyOn(console, "info").mockImplementation(() => {}),
  error: vi.spyOn(console, "error").mockImplementation(() => {}),
  warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
  log: vi.spyOn(console, "log").mockImplementation(() => {}),
});

afterEach(() => vi.restoreAllMocks());

describe("handleReadingOrder", () => {
  it("answers 401 without a valid token and never calls the model", async () => {
    const { d, callModel } = deps();
    const res = await handleReadingOrder(post({ books: BOOKS }, null), d);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(callModel).not.toHaveBeenCalled();
  });

  it("answers 403 to a signed-in account that is not listed and never calls the model", async () => {
    const { d, callModel } = deps();
    const res = await handleReadingOrder(post({ books: BOOKS }, "other"), d);
    expect(res.status).toBe(403);
    expect(callModel).not.toHaveBeenCalled();
  });

  it("answers 403 to everyone when the list is unset", async () => {
    for (const raw of [undefined, ""]) {
      const { d, callModel } = deps({ env: { ...ENV, READING_ORDER_USER_IDS: raw } });
      const res = await handleReadingOrder(post({ books: BOOKS }), d);
      expect(res.status).toBe(403);
      expect(callModel).not.toHaveBeenCalled();
    }
  });

  it("answers 500 without ANTHROPIC_API_KEY and never calls the model", async () => {
    for (const key of ["ANTHROPIC_API_KEY", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"] as const) {
      for (const value of [undefined, ""]) {
        const { d, callModel, verifyBearer } = deps({ env: { ...ENV, [key]: value } });
        const res = await handleReadingOrder(post({ books: BOOKS }), d);
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "server_misconfigured" });
        expect((await handleReadingOrder(get(), d)).status).toBe(500);
        expect(callModel).not.toHaveBeenCalled();
        expect(verifyBearer).not.toHaveBeenCalled();
      }
    }
  });

  it("answers 400 on a malformed body before checking the session", async () => {
    const { d, verifyBearer, callModel } = deps();
    const bodies = ["not json", JSON.stringify({ books: "x" }), JSON.stringify({ books: BOOKS, extra: 1 }), "x".repeat(2_000_001)];
    for (const body of bodies) {
      const res = await handleReadingOrder(post(body, null), d);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request" });
    }
    const small = await handleReadingOrder(post({ books: [BOOKS[0]] }, null), d);
    expect(small.status).toBe(400);
    expect(await small.json()).toEqual({ error: "pile_too_small" });
    expect(verifyBearer).not.toHaveBeenCalled();
    expect(callModel).not.toHaveBeenCalled();
  });

  it("a 200 result holds pile ids only when the model returns an outside id", async () => {
    const { d, callModel } = deps();
    const res = await handleReadingOrder(post({ books: BOOKS }), d);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.truncated).toBe(false);
    expect(body.result.next.map((n: { bookId: string }) => n.bookId)).toEqual(["b1"]);
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it("answers 502 on a model refusal, and on any other thrown value", async () => {
    for (const thrown of [new ModelError("refusal", "Model refused the request"), new Error("upstream says: Le Titre Secret Un"), "boom"]) {
      const { d } = deps({ callModel: vi.fn(async () => { throw thrown; }) });
      const res = await handleReadingOrder(post({ books: BOOKS }), d);
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: "model_failed" });
    }
  });

  it("GET answers enabled: false to an unlisted account and 401 without a token", async () => {
    const { d, callModel } = deps();
    const listed = await handleReadingOrder(get("tok"), d);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ enabled: true });
    const unlisted = await handleReadingOrder(get("other"), d);
    expect(unlisted.status).toBe(200);
    expect(await unlisted.json()).toEqual({ enabled: false });
    expect((await handleReadingOrder(get(null), d)).status).toBe(401);
    expect(callModel).not.toHaveBeenCalled();
  });

  it("answers 405 to any other method", async () => {
    const { d } = deps();
    const res = await handleReadingOrder(new Request("https://x.test/api/reading-order", { method: "PUT" }), d);
    expect(res.status).toBe(405);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers 500 internal on an unexpected exception, naming only the class", async () => {
    const s = spies();
    const { d } = deps({ verifyBearer: vi.fn(async () => { throw new TypeError("Le Titre Secret Un"); }) });
    const res = await handleReadingOrder(post({ books: BOOKS }), d);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    const logged = JSON.stringify(s.info.mock.calls);
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("Secret");
  });

  it("every response carries Cache-Control: no-store", async () => {
    const { d } = deps();
    const responses = [
      await handleReadingOrder(post({ books: BOOKS }), d),
      await handleReadingOrder(post({ books: BOOKS }, null), d),
      await handleReadingOrder(post({ books: BOOKS }, "other"), d),
      await handleReadingOrder(post("nope"), d),
      await handleReadingOrder(get(), d),
      await handleReadingOrder(get(null), d),
      await handleReadingOrder(post({ books: BOOKS }), { ...d, env: {} }),
      await handleReadingOrder(post({ books: BOOKS }), { ...d, callModel: vi.fn(async () => { throw new ModelError("api", "x"); }) }),
    ];
    for (const res of responses) expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("no log line contains a title of the request", async () => {
    const s = spies();
    const ok = deps();
    await handleReadingOrder(post({ books: BOOKS }), ok.d);
    const failing = deps({ callModel: vi.fn(async () => { throw new ModelError("refusal", "Le Titre Secret Un"); }) });
    await handleReadingOrder(post({ books: BOOKS }), failing.d);

    const lines = [s.info, s.error, s.warn, s.log].flatMap((spy) => spy.mock.calls);
    const logged = JSON.stringify(lines);
    expect(s.info).toHaveBeenCalledTimes(2);
    expect(logged).toContain("[reading-order]");
    expect(logged).toContain("refusal");
    for (const b of BOOKS) {
      expect(logged).not.toContain(b.title);
      expect(logged).not.toContain(b.author);
    }
    expect(logged).not.toContain(OWNER);
  });
});
