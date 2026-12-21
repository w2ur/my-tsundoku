import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreferencesProvider } from "@/lib/preferences";
import { db } from "@/lib/db";
import ManualAddPage from "./page";

const push = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/Header", () => ({ default: () => null }));
vi.mock("@/lib/supabase", () => ({ supabase: null }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/sync", () => ({ enqueueUpsert: vi.fn(), enqueueDelete: vi.fn() }));

beforeEach(async () => {
  await db.books.clear();
});

afterEach(cleanup);

// Regression: 2026-12-22 — a note or shop link typed in the form, then erased on the
// preview screen, was saved anyway.
describe("manual add, fields erased on the preview screen", () => {
  it("does not save them", async () => {
    render(
      <PreferencesProvider>
        <ManualAddPage />
      </PreferencesProvider>,
    );
    const notes = "Recommandé par..., offert par...";
    const storeUrl = "https://www.amazon.fr/...";

    await userEvent.type(screen.getByPlaceholderText("Titre du livre"), "Dune");
    await userEvent.type(screen.getByPlaceholderText(notes), "old");
    await userEvent.type(screen.getByPlaceholderText(storeUrl), "https://s.fr");
    await userEvent.click(screen.getByRole("button", { name: "Aperçu" }));

    await userEvent.clear(screen.getByPlaceholderText(notes));
    await userEvent.clear(screen.getByPlaceholderText(storeUrl));
    await userEvent.click(screen.getByRole("button", { name: "Ajouter" }));

    await waitFor(() => expect(push).toHaveBeenCalled());
    const [book] = await db.books.toArray();
    expect(book.title).toBe("Dune");
    expect(book.notes).toBeUndefined();
    expect(book.storeUrl).toBeUndefined();
  });
});
