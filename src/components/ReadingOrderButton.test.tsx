import "fake-indexeddb/auto";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const { auth, getSession } = vi.hoisted(() => ({
  auth: { user: null as null | { id: string } },
  getSession: vi.fn(),
}));
vi.mock("@/lib/supabase", () => ({ supabase: { auth: { getSession } } }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: auth.user }) }));

import ReadingOrderButton from "./ReadingOrderButton";
import { PreferencesProvider } from "@/lib/preferences";
import { resetReadingOrderEnabled } from "@/lib/reading-order/client";
import { db } from "@/lib/db";

const fetchMock = vi.fn();
const enabled = (value: boolean) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ enabled: value }), { status: 200 }));

function setup() {
  render(
    <PreferencesProvider>
      <ReadingOrderButton books={[]} />
    </PreferencesProvider>,
  );
}

beforeEach(async () => {
  await db.settings.clear();
  resetReadingOrderEnabled();
  fetchMock.mockReset();
  getSession.mockReset();
  auth.user = { id: "u1" };
  getSession.mockResolvedValue({ data: { session: { access_token: "tok", user: { id: "u1" } } } });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ReadingOrderButton", () => {
  it("renders nothing when the route answers enabled: false", async () => {
    enabled(false);
    setup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders nothing, and asks nothing, when signed out", async () => {
    auth.user = null;
    setup();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens the dialog, and Escape closes it and returns focus to the button", async () => {
    enabled(true);
    setup();
    const button = await screen.findByRole("button", { name: "Par où continuer" });
    await userEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(button).toHaveFocus();
  });
});
