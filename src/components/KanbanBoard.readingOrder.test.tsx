import "fake-indexeddb/auto";
import { render, screen, cleanup } from "@testing-library/react";
import { describe, it, expect, vi, afterEach } from "vitest";

const { state } = vi.hoisted(() => ({ state: { mobile: false } }));

vi.mock("@/hooks/useIsMobile", () => ({ useIsMobile: () => state.mobile }));
vi.mock("@/hooks/useBooks", () => ({
  useBooksByStage: () => ({
    a_acheter: [],
    tsundoku: [
      { id: "a", title: "Alpha", author: "Au", coverUrl: "", stage: "tsundoku", position: 0, createdAt: 1, updatedAt: 1 },
    ],
    bibliotheque: [],
    revendre: [],
  }),
}));
vi.mock("./ReadingOrderButton", () => ({ default: () => <button data-testid="entry">entry</button> }));
vi.mock("@/lib/supabase", () => ({ supabase: null }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import KanbanBoard from "./KanbanBoard";
import { PreferencesProvider } from "@/lib/preferences";

afterEach(cleanup);

const board = (searchQuery = "") =>
  render(
    <PreferencesProvider>
      <KanbanBoard searchQuery={searchQuery} />
    </PreferencesProvider>,
  );

describe("KanbanBoard reading-order entry", () => {
  it("sits in the Tsundoku column body, above the first card, and not in a column header", () => {
    board();
    const entry = screen.getByTestId("entry");
    const heading = screen.getByRole("heading", { name: "Tsundoku" });
    expect(heading.parentElement?.contains(entry)).toBe(false);
    const card = screen.getByRole("heading", { name: "Alpha" });
    expect(entry.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(entry.parentElement).toBe(card.closest(".space-y-2"));
    expect(screen.getAllByTestId("entry")).toHaveLength(1);
  });

  it("is hidden while searching", () => {
    board("alp");
    expect(screen.queryByTestId("entry")).not.toBeInTheDocument();
  });

  it("is shown above the list on mobile", () => {
    state.mobile = true;
    try {
      board();
      expect(screen.getAllByTestId("entry")).toHaveLength(1);
    } finally {
      state.mobile = false;
    }
  });
});
