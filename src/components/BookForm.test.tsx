import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreferencesProvider } from "@/lib/preferences";
import { db } from "@/lib/db";
import { addBook, updateBook } from "@/lib/books";
import { enqueueUpsert } from "@/lib/sync";
import { searchCommunityBooks } from "@/lib/community-search";
import BookForm from "./BookForm";

vi.mock("@/lib/supabase", () => ({ supabase: null }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/sync", () => ({ enqueueUpsert: vi.fn(), enqueueDelete: vi.fn() }));
vi.mock("@/lib/community-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community-search")>()),
  searchCommunityBooks: vi.fn(),
}));

beforeEach(async () => {
  await db.books.clear();
  vi.mocked(enqueueUpsert).mockClear();
  vi.mocked(searchCommunityBooks).mockReset().mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Regression: 2026-12-22 — the form left an emptied field out of what it submitted, and
// updateBook merges over the stored book, so an erased note or shop link came back.
describe("BookForm clearing a field of an existing book", () => {
  it.each([
    ["notes", "Recommandé par..., offert par..."],
    ["storeUrl", "https://www.amazon.fr/..."],
  ] as const)("saves an emptied %s", async (field, placeholder) => {
    const book = await addBook({
      title: "Dune",
      author: "Frank Herbert",
      coverUrl: "",
      notes: "old",
      storeUrl: "https://s.fr",
    });
    render(
      <PreferencesProvider>
        <BookForm
          initial={{
            title: book.title,
            author: book.author,
            coverUrl: book.coverUrl,
            notes: book.notes,
            storeUrl: book.storeUrl,
          }}
          onSubmit={(data) => updateBook(book.id, data)}
          submitLabel="Enregistrer"
          excludeBookId={book.id}
        />
      </PreferencesProvider>,
    );

    await userEvent.clear(screen.getByPlaceholderText(placeholder));
    await userEvent.click(screen.getByRole("button", { name: "Enregistrer" }));

    await waitFor(async () => expect((await db.books.get(book.id))?.[field]).toBe(""));
    // The cloud is pushed the same cleared value, a moment after the local write.
    await waitFor(() =>
      expect(enqueueUpsert).toHaveBeenLastCalledWith(expect.objectContaining({ [field]: "" })),
    );
  });
});

// Regression: 2026-12-22 — handleSearch had no error handling, so an unreachable
// Open Library left the button on "..." and disabled until the page was reloaded.
describe("BookForm search when a source cannot be reached", () => {
  async function search() {
    render(
      <PreferencesProvider>
        <BookForm initial={{ title: "Dune" }} onSubmit={vi.fn()} />
      </PreferencesProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Rechercher" }));
  }

  const rearmed = () =>
    waitFor(() => expect(screen.getByRole("button", { name: "Rechercher" })).toBeEnabled());

  it("re-arms the button and keeps the shared-catalogue results", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    vi.mocked(searchCommunityBooks).mockResolvedValue([
      { id: "c1", title: "Dune Messiah", author: "Frank Herbert", isbn: null, contributed_at: "" },
    ]);

    await search();

    await rearmed();
    expect(screen.getByText("Dune Messiah")).toBeInTheDocument();
    // Open Library was not reached, so the form must not claim it has no such book.
    expect(screen.queryByRole("link", { name: "Ajoutez-le" })).toBeNull();
  });

  it("keeps the Open Library results when the shared catalogue throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ docs: [{ title: "Dune", author_name: ["Frank Herbert"] }] }),
      }),
    );
    vi.mocked(searchCommunityBooks).mockRejectedValue(new TypeError("Failed to fetch"));

    await search();

    await rearmed();
    expect(screen.getByText("Frank Herbert")).toBeInTheDocument();
  });

  it("still says so when Open Library answers with nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ docs: [] }) }),
    );

    await search();

    await rearmed();
    expect(screen.getByRole("link", { name: "Ajoutez-le" })).toBeInTheDocument();
  });
});
