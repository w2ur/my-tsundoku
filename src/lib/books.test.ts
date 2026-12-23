import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockAdd, mockGet, mockUpdate, mockDelete, mockClear, mockBulkPut, mockToArray, mockWhereToArray, mockEnqueueUpsert, mockEnqueueDelete } = vi.hoisted(() => ({
  mockAdd: vi.fn(),
  mockGet: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockClear: vi.fn(),
  mockBulkPut: vi.fn(),
  mockToArray: vi.fn(),
  mockWhereToArray: vi.fn(),
  mockEnqueueUpsert: vi.fn(),
  mockEnqueueDelete: vi.fn(),
}));

vi.mock("./db", () => ({
  db: {
    books: {
      add: mockAdd,
      get: mockGet,
      update: mockUpdate,
      delete: mockDelete,
      clear: mockClear,
      bulkPut: mockBulkPut,
      toArray: mockToArray,
      where: () => ({
        equals: () => ({ toArray: mockWhereToArray }),
        anyOf: () => ({ toArray: mockWhereToArray }),
      }),
    },
  },
}));

vi.mock("./supabase", () => ({ supabase: null }));

vi.mock("./sync", () => ({
  enqueueUpsert: mockEnqueueUpsert,
  enqueueDelete: mockEnqueueDelete,
}));

vi.mock("uuid", () => ({
  v4: () => "mock-uuid-1234",
}));

import { addBook, updateBook, deleteBook, getAllBooks, importBooks, computeReorder, moveBookToPosition, ensurePositions, markAsReading, unmarkReading } from "./books";
import type { Book } from "./types";

function makeBook(overrides: Partial<Book> & { id: string; stage: Book["stage"]; position: number }): Book {
  return {
    title: "Book",
    author: "Author",
    coverUrl: "",
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  } as Book;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockToArray.mockResolvedValue([]);
  mockWhereToArray.mockResolvedValue([]);
  mockEnqueueUpsert.mockResolvedValue(undefined);
  mockEnqueueDelete.mockResolvedValue(undefined);
});

describe("addBook", () => {
  it("creates a book with position 0 and shifts existing books", async () => {
    mockWhereToArray.mockResolvedValue([
      { id: "existing-1", stage: "a_acheter", position: 0 },
      { id: "existing-2", stage: "a_acheter", position: 1 },
    ]);
    mockAdd.mockResolvedValue(undefined);
    mockUpdate.mockResolvedValue(undefined);

    const book = await addBook({
      title: "Le Petit Prince",
      author: "Saint-Exupery",
      coverUrl: "",
    });

    expect(book.id).toBe("mock-uuid-1234");
    expect(book.title).toBe("Le Petit Prince");
    expect(book.author).toBe("Saint-Exupery");
    expect(book.stage).toBe("a_acheter");
    expect(book.position).toBe(0);
    expect(book.createdAt).toBeTypeOf("number");
    expect(book.updatedAt).toBeTypeOf("number");
    expect(mockUpdate).toHaveBeenCalledWith("existing-1", { position: 1 });
    expect(mockUpdate).toHaveBeenCalledWith("existing-2", { position: 2 });
    expect(mockAdd).toHaveBeenCalledWith(expect.objectContaining({ position: 0 }));
  });

  it("uses provided stage instead of default", async () => {
    mockWhereToArray.mockResolvedValue([]);
    mockAdd.mockResolvedValue(undefined);

    const book = await addBook({
      title: "Test",
      author: "Author",
      coverUrl: "",
      stage: "tsundoku",
    });

    expect(book.stage).toBe("tsundoku");
  });

  it("includes optional fields when provided", async () => {
    mockWhereToArray.mockResolvedValue([]);
    mockAdd.mockResolvedValue(undefined);

    const book = await addBook({
      title: "Test",
      author: "Author",
      coverUrl: "",
      notes: "Great book",
      storeUrl: "https://example.com",
      isbn: "978-0-123456-78-9",
    });

    expect(book.notes).toBe("Great book");
    expect(book.storeUrl).toBe("https://example.com");
    expect(book.isbn).toBe("978-0-123456-78-9");
  });
});

describe("updateBook", () => {
  it("updates provided fields and updatedAt", async () => {
    mockUpdate.mockResolvedValue(undefined);

    await updateBook("id-1", { title: "New Title", author: "New Author" });

    expect(mockUpdate).toHaveBeenCalledWith("id-1", {
      title: "New Title",
      author: "New Author",
      updatedAt: expect.any(Number),
    });
  });
});

// The cloud refuses a copy older than its own (migration 010): an edit made on a slow
// clock must still be dated after the copy it edits.
describe("date of an edit", () => {
  const ahead = Date.now() + 10 * 60_000;
  const book = makeBook({ id: "b", stage: "tsundoku", position: 0, updatedAt: ahead });

  it.each([
    ["updateBook", () => updateBook("b", { notes: "n" })],
    ["unmarkReading", () => unmarkReading("b")],
    ["moveBookToPosition", () => moveBookToPosition("b", "bibliotheque", 0)],
  ])("%s dates it just after a copy dated ahead of this device", async (_, edit) => {
    mockGet.mockResolvedValue(book);
    mockToArray.mockResolvedValue([book]);
    await edit();
    expect(mockUpdate).toHaveBeenCalledWith("b", expect.objectContaining({ updatedAt: ahead + 1 }));
  });

  it("uses the clock of the device otherwise", async () => {
    mockGet.mockResolvedValue({ ...book, updatedAt: 1000 });
    const start = Date.now();
    await updateBook("b", { notes: "n" });
    expect(mockUpdate.mock.calls[0][1].updatedAt).toBeGreaterThanOrEqual(start);
  });
});

describe("deleteBook", () => {
  it("calls delete with the correct id", async () => {
    mockDelete.mockResolvedValue(undefined);

    await deleteBook("id-1");

    expect(mockDelete).toHaveBeenCalledWith("id-1");
  });
});

describe("getAllBooks", () => {
  it("returns all books from the database", async () => {
    const mockBooks: Book[] = [
      {
        id: "1",
        title: "Book 1",
        author: "Author 1",
        coverUrl: "",
        stage: "tsundoku",
        position: 0,
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];
    mockToArray.mockResolvedValue(mockBooks);

    const result = await getAllBooks();

    expect(result).toEqual(mockBooks);
  });
});

describe("importBooks", () => {
  const mockBooks: Book[] = [
    {
      id: "1",
      title: "Book 1",
      author: "Author 1",
      coverUrl: "",
      stage: "tsundoku",
      position: 0,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ];

  it("clears database before importing in replace mode", async () => {
    mockClear.mockResolvedValue(undefined);
    mockBulkPut.mockResolvedValue(undefined);

    await importBooks(mockBooks, "replace");

    expect(mockClear).toHaveBeenCalled();
    // books already have positions, ensurePositions passes them through unchanged
    expect(mockBulkPut).toHaveBeenCalledWith(mockBooks);
  });

  it("does not clear database in merge mode", async () => {
    mockBulkPut.mockResolvedValue(undefined);

    await importBooks(mockBooks, "merge");

    expect(mockClear).not.toHaveBeenCalled();
    // books already have positions, ensurePositions passes them through unchanged
    expect(mockBulkPut).toHaveBeenCalledWith(mockBooks);
  });

  // Regression: importBooks did not enqueue any sync ops, causing imported books
  // to never reach Supabase and cleared books to resurrect on other devices.
  it("enqueues upserts for all imported books in merge mode, no deletes", async () => {
    const booksToImport: Book[] = [
      { id: "import-1", title: "A", author: "X", coverUrl: "", stage: "tsundoku", position: 0, createdAt: 1000, updatedAt: 1000 },
      { id: "import-2", title: "B", author: "X", coverUrl: "", stage: "tsundoku", position: 1, createdAt: 1000, updatedAt: 1000 },
    ];
    mockBulkPut.mockResolvedValue(undefined);

    await importBooks(booksToImport, "merge");

    expect(mockEnqueueDelete).not.toHaveBeenCalled();
    expect(mockEnqueueUpsert).toHaveBeenCalledTimes(2);
    // Announced as a restore, with one date for the whole import.
    const restoredAt = mockEnqueueUpsert.mock.calls[0][1];
    expect(new Date(restoredAt).toISOString()).toBe(restoredAt);
    expect(mockEnqueueUpsert).toHaveBeenCalledWith(booksToImport[0], restoredAt);
    expect(mockEnqueueUpsert).toHaveBeenCalledWith(booksToImport[1], restoredAt);
  });

  it("enqueues deletes for pre-existing books and upserts for imported books in replace mode", async () => {
    const preExisting: Book[] = [
      { id: "old-1", title: "Old A", author: "X", coverUrl: "", stage: "tsundoku", position: 0, createdAt: 500, updatedAt: 500 },
      { id: "old-2", title: "Old B", author: "X", coverUrl: "", stage: "bibliotheque", position: 0, createdAt: 500, updatedAt: 500 },
    ];
    const booksToImport: Book[] = [
      { id: "import-1", title: "New A", author: "X", coverUrl: "", stage: "tsundoku", position: 0, createdAt: 1000, updatedAt: 1000 },
    ];
    mockToArray.mockResolvedValue(preExisting);
    mockClear.mockResolvedValue(undefined);
    mockBulkPut.mockResolvedValue(undefined);

    await importBooks(booksToImport, "replace");

    expect(mockEnqueueDelete).toHaveBeenCalledTimes(2);
    expect(mockEnqueueDelete).toHaveBeenCalledWith("old-1");
    expect(mockEnqueueDelete).toHaveBeenCalledWith("old-2");
    expect(mockEnqueueUpsert).toHaveBeenCalledTimes(1);
    expect(mockEnqueueUpsert).toHaveBeenCalledWith(booksToImport[0], expect.any(String));
  });

  it("announces no restore for an ordinary addition or edit", async () => {
    mockGet.mockResolvedValue(mockBooks[0]);
    await addBook({ title: "A", author: "X", coverUrl: "" });
    await updateBook("1", { notes: "n" });
    expect(mockEnqueueUpsert).toHaveBeenCalledTimes(2);
    for (const call of mockEnqueueUpsert.mock.calls) expect(call).toHaveLength(1);
  });
});

describe("ensurePositions", () => {
  it("assigns positions to books without them", () => {
    const books = [
      { id: "a", stage: "tsundoku" as const, title: "A", author: "X", coverUrl: "", createdAt: 1000, updatedAt: 3000 },
      { id: "b", stage: "tsundoku" as const, title: "B", author: "X", coverUrl: "", createdAt: 1000, updatedAt: 1000 },
      { id: "c", stage: "tsundoku" as const, title: "C", author: "X", coverUrl: "", createdAt: 1000, updatedAt: 2000 },
    ] as Book[];

    const result = ensurePositions(books);

    // Sorted by updatedAt desc: a(3000)=0, c(2000)=1, b(1000)=2
    expect(result.find(b => b.id === "a")!.position).toBe(0);
    expect(result.find(b => b.id === "c")!.position).toBe(1);
    expect(result.find(b => b.id === "b")!.position).toBe(2);
  });

  it("preserves existing positions", () => {
    const books = [
      makeBook({ id: "a", stage: "tsundoku", position: 5 }),
      makeBook({ id: "b", stage: "tsundoku", position: 3 }),
    ];
    const result = ensurePositions(books);
    expect(result.find(b => b.id === "a")!.position).toBe(5);
    expect(result.find(b => b.id === "b")!.position).toBe(3);
  });

  // Regression: book.position ?? i collided when a stage had a book with
  // position=1 alongside a null-position book that received i=1 from the loop.
  it("emits unique positions per stage when some books lack positions", () => {
    const books = [
      makeBook({ id: "a", stage: "tsundoku", position: 1 }),
      { id: "b", stage: "tsundoku" as const, title: "B", author: "X", coverUrl: "", createdAt: 1000, updatedAt: 2000 } as Book,
      { id: "c", stage: "tsundoku" as const, title: "C", author: "X", coverUrl: "", createdAt: 1000, updatedAt: 3000 } as Book,
    ];
    const result = ensurePositions(books);
    const positions = result.map((b) => b.position);
    expect(new Set(positions).size).toBe(positions.length);
  });
});

describe("computeReorder", () => {
  it("moves item forward in list", () => {
    expect(computeReorder(["a", "b", "c"], "a", 2)).toEqual(["b", "c", "a"]);
  });

  it("moves item to top", () => {
    expect(computeReorder(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
  });

  it("inserts item not in list", () => {
    expect(computeReorder(["a", "b"], "c", 1)).toEqual(["a", "c", "b"]);
  });

  it("handles empty list", () => {
    expect(computeReorder([], "a", 0)).toEqual(["a"]);
  });

  it("no-ops when position unchanged", () => {
    expect(computeReorder(["a", "b", "c"], "b", 1)).toEqual(["a", "b", "c"]);
  });
});

describe("moveBookToPosition", () => {
  it("reorders within same column", async () => {
    const books = [
      makeBook({ id: "a", stage: "tsundoku", position: 0 }),
      makeBook({ id: "b", stage: "tsundoku", position: 1 }),
      makeBook({ id: "c", stage: "tsundoku", position: 2 }),
    ];
    mockToArray.mockResolvedValue(books);
    mockUpdate.mockResolvedValue(undefined);

    await moveBookToPosition("c", "tsundoku", 0);

    expect(mockUpdate).toHaveBeenCalledWith("c", { position: 0, updatedAt: expect.any(Number) });
    expect(mockUpdate).toHaveBeenCalledWith("a", { position: 1 });
    expect(mockUpdate).toHaveBeenCalledWith("b", { position: 2 });
  });

  it("moves book to top of different column", async () => {
    const books = [
      makeBook({ id: "a", stage: "tsundoku", position: 0 }),
      makeBook({ id: "b", stage: "tsundoku", position: 1 }),
      makeBook({ id: "c", stage: "bibliotheque", position: 0 }),
    ];
    mockToArray.mockResolvedValue(books);
    mockUpdate.mockResolvedValue(undefined);

    await moveBookToPosition("a", "bibliotheque", 0);

    // a moves to bibliotheque at position 0
    expect(mockUpdate).toHaveBeenCalledWith("a", {
      stage: "bibliotheque",
      position: 0,
      updatedAt: expect.any(Number),
    });
    // c shifts to position 1 in bibliotheque
    expect(mockUpdate).toHaveBeenCalledWith("c", { position: 1 });
    // b becomes position 0 in tsundoku (was 1, now fills gap)
    expect(mockUpdate).toHaveBeenCalledWith("b", { position: 0 });
  });

  it("does nothing if book not found", async () => {
    mockToArray.mockResolvedValue([]);
    await moveBookToPosition("nonexistent", "tsundoku", 0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe("markAsReading", () => {
  it("sets isReading to true and moves book to position 0", async () => {
    const book = makeBook({ id: "book-1", stage: "tsundoku", position: 2 });
    const allBooks = [
      makeBook({ id: "book-0", stage: "tsundoku", position: 0 }),
      makeBook({ id: "book-1", stage: "tsundoku", position: 2 }),
    ];
    mockGet.mockResolvedValue(book);
    mockToArray.mockResolvedValue(allBooks);
    mockUpdate.mockResolvedValue(undefined);

    await markAsReading("book-1");

    // moveBookToPosition should have been called (triggers toArray)
    expect(mockToArray).toHaveBeenCalled();
    // isReading update should follow
    expect(mockUpdate).toHaveBeenCalledWith("book-1", {
      isReading: true,
      updatedAt: expect.any(Number),
    });
  });

  it("is a no-op for position if book is already at position 0", async () => {
    const book = makeBook({ id: "solo-1", stage: "a_acheter", position: 0 });
    mockGet.mockResolvedValue(book);
    mockToArray.mockResolvedValue([book]);
    mockUpdate.mockResolvedValue(undefined);

    await markAsReading("solo-1");

    expect(mockUpdate).toHaveBeenCalledWith("solo-1", {
      isReading: true,
      updatedAt: expect.any(Number),
    });
  });

  it("does nothing when book is not found", async () => {
    mockGet.mockResolvedValue(undefined);

    await markAsReading("nonexistent");

    expect(mockToArray).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe("unmarkReading", () => {
  it("sets isReading to false without changing position", async () => {
    mockUpdate.mockResolvedValue(undefined);

    await unmarkReading("book-1");

    expect(mockUpdate).toHaveBeenCalledWith("book-1", {
      isReading: false,
      updatedAt: expect.any(Number),
    });
    expect(mockToArray).not.toHaveBeenCalled();
  });
});
