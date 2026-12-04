import "fake-indexeddb/auto";
import { StrictMode } from "react";
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ supabase: { auth: { getSession } } }));

import ReadingOrderDialog from "./ReadingOrderDialog";
import { PreferencesProvider } from "@/lib/preferences";
import { db } from "@/lib/db";
import { giveConsent, setLast } from "@/lib/reading-order/client";
import type { Book } from "@/lib/types";
import type { ReadingOrderResult } from "@/lib/reading-order/types";

const fetchMock = vi.fn();

const book = (id: string, title: string, over: Partial<Book> = {}): Book => ({
  id,
  title,
  author: `Author of ${title}`,
  coverUrl: "",
  stage: "tsundoku",
  position: 0,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const BOOKS = [
  book("a", "Alpha"),
  book("b", "Bravo"),
  book("c", "Charlie"),
  book("d", "Delta"),
  book("shelf", "Echo", { stage: "bibliotheque" }),
];

const RESULT: ReadingOrderResult = {
  next: [
    { bookId: "a", reason: "Reason for alpha.", basis: "cycle" },
    { bookId: "b", reason: "Reason for bravo.", basis: "respiration" },
  ],
  threads: [{ title: "A thread", bookIds: ["a", "b"], why: "Because they pair." }],
  unknown: ["c"],
};

const answer = (result: ReadingOrderResult = RESULT, truncated = false, remaining = 1) =>
  new Response(JSON.stringify({ result, truncated, remaining }), { status: 200, headers: { "Content-Type": "application/json" } });

function open(books: Book[] = BOOKS, onClose = vi.fn()) {
  render(
    <PreferencesProvider>
      <ReadingOrderDialog books={books} onClose={onClose} />
    </PreferencesProvider>,
  );
  return onClose;
}

beforeEach(async () => {
  await db.settings.clear();
  // Most tests are about what comes after the consent step; the ones about the step itself clear this row.
  await giveConsent("u1");
  fetchMock.mockReset();
  getSession.mockReset();
  getSession.mockResolvedValue({ data: { session: { access_token: "tok", user: { id: "u1" } } } });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  vi.unstubAllGlobals();
  document.body.style.overflow = "";
});

describe("ReadingOrderDialog", () => {
  it("opens on a lede and a request button when nothing is stored", async () => {
    open();
    // First test of the file: it pays the cold start (database open, first render), about half of the
    // default one-second wait when run alone, and more than all of it when the whole suite runs on a busy machine.
    expect(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Par où continuer" })).toHaveAttribute("aria-modal", "true");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens on the stored answer without a fetch", async () => {
    await setLast({ at: Date.UTC(2026, 11, 2, 12), result: RESULT, truncated: false });
    open();
    const list = await screen.findByRole("list");
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Alpha");
    expect(items[0]).toHaveTextContent("Reason for alpha.");
    expect(items[0]).toHaveTextContent("Dans l'ordre du cycle");
    expect(screen.getByText("Proposé le 2 décembre 2026")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Fils de lecture" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Livres non reconnus" })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a second tap while loading sends one request", async () => {
    let finish: (r: Response) => void = () => undefined;
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => (finish = resolve)));
    open();
    const user = userEvent.setup();
    const ask = await screen.findByRole("button", { name: "Demander" });
    await user.click(ask);
    await user.click(screen.getByRole("button", { name: "Demander" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/trentaine de secondes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Demander" })).toHaveAttribute("aria-disabled", "true");
    finish(answer());
    await screen.findByText("Reason for alpha.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows the AI line with every result, and replaces the stored answer on a new one", async () => {
    await setLast({ at: 1, result: RESULT, truncated: false });
    fetchMock.mockResolvedValue(
      answer({ next: [{ bookId: "d", reason: "Fresh reason.", basis: "autre" }], threads: [], unknown: [] }),
    );
    open();
    expect(await screen.findByText(/Elle peut se tromper sur un livre/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Demander à nouveau" }));
    await screen.findByText("Fresh reason.");
    expect(screen.queryByText("Reason for alpha.")).not.toBeInTheDocument();
    expect(screen.getByText(/Elle peut se tromper sur un livre/)).toBeInTheDocument();
    expect((await db.settings.get("readingOrder:last"))?.value).toMatchObject({
      result: { next: [{ bookId: "d" }] },
    });
  });

  it("an item whose basis is \"autre\" shows no basis label", async () => {
    await setLast({
      at: 1,
      result: { next: [{ bookId: "a", reason: "Reason for alpha.", basis: "autre" }], threads: [], unknown: [] },
      truncated: false,
    });
    open();
    const item = await screen.findByRole("listitem");
    expect(item).toHaveTextContent("Reason for alpha.");
    expect(item.querySelectorAll("p")).toHaveLength(3); // title, author, reason: no basis line
    expect(item).not.toHaveTextContent(/Autre|Other/);
  });

  it("skips a book of the stored answer that is no longer in the pile", async () => {
    await setLast({ at: 1, result: RESULT, truncated: false });
    open(BOOKS.map((b) => (b.id === "a" ? { ...b, stage: "bibliotheque" as const } : b)));
    await screen.findByText("Reason for bravo.");
    expect(screen.queryByText("Reason for alpha.")).not.toBeInTheDocument();
    // The thread keeps only one of its two books, so it is not shown.
    expect(screen.queryByText("A thread")).not.toBeInTheDocument();
  });

  it("shows one line and the retry button, not an empty list, when no stored book is still in the pile", async () => {
    await setLast({ at: 1, result: RESULT, truncated: false });
    open(BOOKS.map((b) => ({ ...b, stage: "bibliotheque" as const })));
    expect(await screen.findByText(/Aucun des livres proposés n'est encore dans votre pile/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Demander à nouveau" })).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("does the same for a fresh answer whose books all left the pile", async () => {
    fetchMock.mockResolvedValueOnce(
      answer({ next: [{ bookId: "gone", reason: "x", basis: "cycle" }], threads: [], unknown: [] }),
    );
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByRole("button", { name: "Demander" }));
    expect(await screen.findByText(/Aucun des livres proposés n'est encore dans votre pile/)).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("a suggested book that is now being read is not listed", async () => {
    await setLast({ at: 1, result: RESULT, truncated: false });
    open(BOOKS.map((b) => (b.id === "a" ? { ...b, isReading: true } : b)));
    await screen.findByText("Reason for bravo.");
    expect(screen.queryByText("Reason for alpha.")).not.toBeInTheDocument();
    // The thread keeps one unread book only, so it is not shown.
    expect(screen.queryByText("A thread")).not.toBeInTheDocument();
  });

  it("an answer with no next but a live thread shows the thread and not the empty line", async () => {
    await setLast({
      at: 1,
      result: { next: [], threads: [{ title: "A thread", bookIds: ["a", "b"], why: "Because they pair." }], unknown: [] },
      truncated: false,
    });
    open();
    expect(await screen.findByText("A thread")).toBeInTheDocument();
    expect(screen.queryByText(/Aucun des livres proposés n'est encore dans votre pile/)).not.toBeInTheDocument();
  });

  it("shows the current title, not the stored one", async () => {
    await setLast({ at: 1, result: RESULT, truncated: false });
    open(BOOKS.map((b) => (b.id === "a" ? { ...b, title: "Alpha renamed" } : b)));
    expect(await screen.findByText("Alpha renamed")).toBeInTheDocument();
  });

  it("says so when part of the library was left out", async () => {
    await setLast({ at: 1, result: RESULT, truncated: true });
    open();
    expect(await screen.findByText(/une partie n'a pas été prise en compte/)).toBeInTheDocument();
  });

  it("does not say so when nothing was left out", async () => {
    await setLast({ at: 1, result: RESULT, truncated: false });
    open();
    await screen.findByText("Reason for alpha.");
    expect(screen.queryByText(/une partie n'a pas été prise en compte/)).not.toBeInTheDocument();
  });

  it("says the request did not go through when the fetch is aborted, and offers to ask again", async () => {
    fetchMock.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Demander" }));
    expect(await screen.findByText(/La demande n'a pas abouti/)).toBeInTheDocument();
    fetchMock.mockResolvedValueOnce(answer());
    await userEvent.click(screen.getByRole("button", { name: "Demander à nouveau" }));
    expect(await screen.findByText("Reason for alpha.")).toBeInTheDocument();
    expect(screen.queryByText(/La demande n'a pas abouti/)).not.toBeInTheDocument();
  });

  it("explains a pile that is too small, without offering to ask again", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "pile_too_small" }), { status: 400 }),
    );
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Demander" }));
    expect(await screen.findByText(/au moins deux livres à lire/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Demander à nouveau" })).not.toBeInTheDocument();
  });

  // The intent changed with the client: a bare TypeError no longer means offline (a phone that
  // slept mid-call is still online); the browser's own offline flag does.
  it("says there is no connection when the browser is offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Demander" }));
    expect(await screen.findByText(/Pas de connexion/)).toBeInTheDocument();
  });

  it("does not say there is no connection when a request dies while online", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Demander" }));
    expect(await screen.findByText(/La demande n'a pas abouti/)).toBeInTheDocument();
    expect(screen.queryByText(/Pas de connexion/)).not.toBeInTheDocument();
  });

  it("closes on Escape and on the close button", async () => {
    const onClose = open();
    await screen.findByRole("button", { name: "Demander" });
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Fermer" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps Tab inside the dialog and freezes the page behind it", async () => {
    open();
    const user = userEvent.setup();
    const ask = await screen.findByRole("button", { name: "Demander" });
    const close = screen.getByRole("button", { name: "Fermer" });
    expect(document.body.style.overflow).toBe("hidden");
    ask.focus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(ask).toHaveFocus();
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
    cleanup();
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps Tab inside the dialog while it is loading", async () => {
    fetchMock.mockReturnValue(new Promise(() => undefined));
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Demander" }));
    const ask = screen.getByRole("button", { name: "Demander" });
    const close = screen.getByRole("button", { name: "Fermer" });
    expect(ask).toHaveAttribute("aria-disabled", "true");
    expect(ask).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(ask).toHaveFocus();
  });

  it("stores an answer that arrives after the dialog was closed, and shows it on reopening", async () => {
    const realPut = db.settings.put.bind(db.settings);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const put = vi.spyOn(db.settings, "put").mockImplementation(((...args: Parameters<typeof realPut>) =>
      gate.then(() => realPut(...args))) as typeof realPut);
    fetchMock.mockResolvedValue(answer());
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Demander" }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    cleanup(); // closed between the answer and the end of the write
    release();
    await waitFor(async () => expect((await db.settings.get("readingOrder:last"))?.value).toBeDefined());
    put.mockRestore();
    open();
    expect(await screen.findByText("Reason for alpha.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("moves focus into the dialog on open", async () => {
    open();
    await screen.findByRole("button", { name: "Demander" });
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("aborts the request when it is closed while loading", async () => {
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise(() => undefined);
    });
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Demander" }));
    await waitFor(() => expect(signal).toBeDefined());
    cleanup();
    expect(signal?.aborted).toBe(true);
  });

  describe("consent and quota", () => {
    const noConsent = () => db.settings.delete("readingOrder:consent:u1");
    const failWith = (status: number, body: unknown) =>
      fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));

    it("asks for consent before the first call and sends nothing when refused", async () => {
      await noConsent();
      open();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(await screen.findByRole("button", { name: "Accepter et demander" })).toBeInTheDocument();
      expect(screen.getByText(/sont envoyés à une IA/)).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Annuler" }));
      expect(screen.queryByRole("button", { name: "Accepter et demander" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Demander" })).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await db.settings.get("readingOrder:consent:u1")).toBeUndefined();
    });

    // Regression: strict mode runs the effect cleanup once on mount; a "closed" flag set there and never reset
    // made accept store the consent and send nothing.
    it("sends the accepted request under React strict mode", async () => {
      await noConsent();
      fetchMock.mockResolvedValue(answer());
      render(
        <StrictMode>
          <PreferencesProvider>
            <ReadingOrderDialog books={BOOKS} onClose={vi.fn()} />
          </PreferencesProvider>
        </StrictMode>,
      );
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await user.click(await screen.findByRole("button", { name: "Accepter et demander" }));
      await screen.findByText("Reason for alpha.");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("sends the accepted request once even when the consent cannot be stored", async () => {
      await noConsent();
      fetchMock.mockResolvedValue(answer());
      const realPut = db.settings.put.bind(db.settings);
      vi.spyOn(db.settings, "put").mockImplementation(((...args: Parameters<typeof realPut>) =>
        String(args[0].key).startsWith("readingOrder:consent:")
          ? Promise.reject(new Error("quota"))
          : realPut(...args)) as typeof realPut);
      open();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await user.click(await screen.findByRole("button", { name: "Accepter et demander" }));
      await screen.findByText("Reason for alpha.");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: "Accepter et demander" })).not.toBeInTheDocument();
    });

    it("sends nothing when Cancel is pressed while the consent is being stored", async () => {
      await noConsent();
      fetchMock.mockResolvedValue(answer());
      const realPut = db.settings.put.bind(db.settings);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const put = vi.spyOn(db.settings, "put").mockImplementation(((...args: Parameters<typeof realPut>) =>
        String(args[0].key).startsWith("readingOrder:consent:") ? gate.then(() => realPut(...args)) : realPut(...args)) as typeof realPut);
      open();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await user.click(await screen.findByRole("button", { name: "Accepter et demander" }));
      await waitFor(() => expect(put).toHaveBeenCalled());
      await user.click(screen.getByRole("button", { name: "Annuler" }));
      release();
      await new Promise((r) => setTimeout(r, 50));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.queryByText(/La demande n'a pas abouti/)).not.toBeInTheDocument();
    });

    it("shows the failed message when the session cannot be read while accepting", async () => {
      await noConsent();
      open();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await screen.findByRole("button", { name: "Accepter et demander" });
      getSession.mockRejectedValue(new Error("storage unavailable"));
      await user.click(await screen.findByRole("button", { name: "Accepter et demander" }));
      expect(await screen.findByText(/La demande n'a pas abouti/)).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps the remaining count across an error that carries none", async () => {
      fetchMock.mockResolvedValueOnce(answer(RESULT, false, 1));
      open();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await screen.findByText("Encore une demande possible aujourd'hui.");
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await user.click(screen.getByRole("button", { name: "Demander à nouveau" }));
      await screen.findByText(/Pas de connexion/);
      expect(screen.getByText("Encore une demande possible aujourd'hui.")).toBeInTheDocument();
    });

    it("sends the request after accepting, and does not ask again", async () => {
      await noConsent();
      fetchMock.mockResolvedValue(answer());
      open();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await user.click(await screen.findByRole("button", { name: "Accepter et demander" }));
      await screen.findByText("Reason for alpha.");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).consent).toBe(true);
      await user.click(screen.getByRole("button", { name: "Demander à nouveau" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("button", { name: "Accepter et demander" })).not.toBeInTheDocument();
    });

    it("does not ask again after consent", async () => {
      fetchMock.mockResolvedValue(answer());
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await screen.findByText("Reason for alpha.");
      expect(screen.queryByRole("button", { name: "Accepter et demander" })).not.toBeInTheDocument();
    });

    it("consent is per account", async () => {
      getSession.mockResolvedValue({ data: { session: { access_token: "tok", user: { id: "u2" } } } });
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(await screen.findByRole("button", { name: "Accepter et demander" })).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("shows the come-back-tomorrow message on quota_global", async () => {
      failWith(429, { error: "quota_global" });
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(await screen.findByText(/Trop de demandes aujourd'hui pour tout le monde/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Demander à nouveau" })).not.toBeInTheDocument();
    });

    it("shows the used-up message on quota_user and hides retry", async () => {
      failWith(429, { error: "quota_user" });
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(await screen.findByText(/Vous avez utilisé vos demandes du jour/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Demander/ })).not.toBeInTheDocument();
    });

    it.each([
      [1, "Encore une demande possible aujourd'hui."],
      [3, "Encore 3 demandes possibles aujourd'hui."],
      [0, "Plus de demande possible aujourd'hui."],
    ])("shows the remaining count after a result (%i)", async (remaining, line) => {
      fetchMock.mockResolvedValue(answer(RESULT, false, remaining));
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(await screen.findByText(line)).toBeInTheDocument();
    });

    it("a reopened stored answer shows no count line", async () => {
      await setLast({ at: 1, result: RESULT, truncated: false });
      open();
      await screen.findByText("Reason for alpha.");
      expect(screen.queryByText(/demandes? possibles?/)).not.toBeInTheDocument();
    });

    it("failed with remaining 0 hides retry and does not invite to ask again", async () => {
      failWith(502, { error: "model_failed", remaining: 0 });
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(await screen.findByText(/il ne reste plus de demande aujourd'hui\. Revenez demain\./)).toBeInTheDocument();
      expect(screen.queryByText(/Vous pouvez demander à nouveau/)).not.toBeInTheDocument();
      expect(screen.queryByText("Plus de demande possible aujourd'hui.")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Demander/ })).not.toBeInTheDocument();
    });

    it("a result with remaining 0 hides retry", async () => {
      fetchMock.mockResolvedValue(answer(RESULT, false, 0));
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(await screen.findByText("Plus de demande possible aujourd'hui.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Demander/ })).not.toBeInTheDocument();
    });

    it("a result with remaining 1 keeps retry", async () => {
      fetchMock.mockResolvedValue(answer(RESULT, false, 1));
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      await screen.findByText("Encore une demande possible aujourd'hui.");
      expect(screen.getByRole("button", { name: "Demander à nouveau" })).toBeInTheDocument();
    });

    it("the failed message carries the remaining count from a 502", async () => {
      failWith(502, { error: "model_failed", remaining: 1 });
      open();
      await userEvent.click(await screen.findByRole("button", { name: "Demander" }, { timeout: 5000 }));
      expect(
        await screen.findByText("La demande n'a pas abouti. Vous pouvez demander à nouveau. Encore une demande possible aujourd'hui."),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Demander à nouveau" })).toBeInTheDocument();
    });
  });
});
