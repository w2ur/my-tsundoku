import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreferencesProvider } from "@/lib/preferences";
import { db } from "@/lib/db";
import { addBook, updateBook } from "@/lib/books";
import { enqueueUpsert } from "@/lib/sync";
import BookForm from "./BookForm";

vi.mock("@/lib/supabase", () => ({ supabase: null }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/sync", () => ({ enqueueUpsert: vi.fn(), enqueueDelete: vi.fn() }));

beforeEach(async () => {
  await db.books.clear();
  vi.mocked(enqueueUpsert).mockClear();
});

afterEach(cleanup);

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
    // The cloud is pushed the same cleared value.
    expect(enqueueUpsert).toHaveBeenLastCalledWith(expect.objectContaining({ [field]: "" }));
  });
});
