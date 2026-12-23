import { v4 as uuidv4 } from "uuid";
import { db } from "./db";
import { enqueueUpsert, enqueueDelete } from "./sync";
import { requestStoragePersistOnce } from "./storage-persist";
import type { Book, Stage } from "./types";
import { markEntryHint, persistEnteredApp } from "./entry";

/** The shelf is no longer empty: client navigation must not flash the landing. */
async function markEntered(): Promise<void> {
  markEntryHint();
  await persistEnteredApp();
}

/**
 * The date of an edit made now to a copy last dated `previous`. The cloud refuses
 * a copy older than its own, so an edit must be dated after what it edits, even
 * when that copy came from a device whose clock runs ahead.
 */
function editDate(previous = 0): number {
  return Math.max(Date.now(), previous + 1);
}

export async function addBook(
  data: Pick<Book, "title" | "author" | "coverUrl"> & {
    stage?: Stage;
    notes?: string;
    storeUrl?: string;
    isbn?: string;
    olWorkId?: string;
  }
): Promise<Book> {
  const stage = data.stage ?? "a_acheter";

  // Shift existing books down to make room at position 0
  const existing = await db.books.where("stage").equals(stage).toArray();
  if (existing.length > 0) {
    await Promise.all(
      existing.map((b) => db.books.update(b.id, { position: b.position + 1 }))
    );
  }

  const book: Book = {
    id: uuidv4(),
    title: data.title,
    author: data.author,
    coverUrl: data.coverUrl,
    stage,
    position: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...(data.notes && { notes: data.notes }),
    ...(data.storeUrl && { storeUrl: data.storeUrl }),
    ...(data.isbn && { isbn: data.isbn }),
    ...(data.olWorkId && { olWorkId: data.olWorkId }),
  };
  await db.books.add(book);
  enqueueUpsert(book);
  await markEntered();
  // Fire-and-forget: request persistent storage after the first book is added
  requestStoragePersistOnce();
  return book;
}

export async function getBook(id: string): Promise<Book | undefined> {
  return db.books.get(id);
}

export async function updateBook(
  id: string,
  data: Partial<Pick<Book, "title" | "author" | "coverUrl" | "stage" | "notes" | "storeUrl" | "isbn" | "isReading" | "olWorkId">>
): Promise<void> {
  const previous = await db.books.get(id);
  await db.books.update(id, { ...data, updatedAt: editDate(previous?.updatedAt) });
  const updated = await db.books.get(id);
  if (updated) enqueueUpsert(updated);
}

export async function deleteBook(id: string): Promise<void> {
  await db.books.delete(id);
  enqueueDelete(id);
}

export async function getAllBooks(): Promise<Book[]> {
  return db.books.toArray();
}

export async function exportBooks(): Promise<Book[]> {
  return db.books.toArray();
}

export function ensurePositions(books: Book[]): Book[] {
  const needsAssignment = books.some((b) => b.position == null);
  if (!needsAssignment) return books;

  const byStage: Record<string, Book[]> = {};
  for (const book of books) {
    if (!byStage[book.stage]) byStage[book.stage] = [];
    byStage[book.stage].push(book);
  }

  const result: Book[] = [];
  for (const stageBooks of Object.values(byStage)) {
    stageBooks.sort((a, b) => b.updatedAt - a.updatedAt);
    // If any book in the stage lacks a position, renumber the whole stage from
    // 0 so that we never assign the same index to two books (e.g. an existing
    // position=1 colliding with a null book that receives i=1).
    const stageHasNull = stageBooks.some((b) => b.position == null);
    stageBooks.forEach((book, i) => {
      result.push({ ...book, position: stageHasNull ? i : book.position });
    });
  }
  return result;
}

export async function importBooks(
  books: Book[],
  mode: "merge" | "replace"
): Promise<void> {
  const booksWithPosition = ensurePositions(books);
  if (mode === "replace") {
    const existing = await db.books.toArray();
    for (const book of existing) {
      enqueueDelete(book.id);
    }
    await db.books.clear();
  }
  await db.books.bulkPut(booksWithPosition);
  // One value per import: it tells the cloud that bringing a deleted book back,
  // or an older copy over a newer one, is what the user asked for.
  const restoredAt = new Date().toISOString();
  for (const book of booksWithPosition) {
    enqueueUpsert(book, restoredAt);
  }
  if (booksWithPosition.length > 0) await markEntered();
}

export function computeReorder(
  orderedIds: string[],
  movedId: string,
  targetIndex: number
): string[] {
  const result = orderedIds.filter((id) => id !== movedId);
  result.splice(targetIndex, 0, movedId);
  return result;
}

export async function moveBookToPosition(
  bookId: string,
  targetStage: Stage,
  targetIndex: number
): Promise<void> {
  const allBooks = await db.books.toArray();
  const book = allBooks.find((b) => b.id === bookId);
  if (!book) return;

  const sourceStage = book.stage;

  // Get books in target stage sorted by position
  const targetBooks = allBooks
    .filter((b) => b.stage === targetStage)
    .sort((a, b) => a.position - b.position);

  const targetIds = targetBooks.map((b) => b.id);
  const newTargetOrder = computeReorder(targetIds, bookId, targetIndex);

  // Build updates for target column
  const updates: Promise<unknown>[] = [];

  for (let i = 0; i < newTargetOrder.length; i++) {
    const id = newTargetOrder[i];
    if (id === bookId) {
      // The moved book: update stage (if changed) + position + updatedAt
      updates.push(
        db.books.update(id, {
          ...(sourceStage !== targetStage && { stage: targetStage }),
          position: i,
          updatedAt: editDate(book.updatedAt),
        })
      );
    } else {
      // Other books: only update if position actually changed
      const existing = targetBooks.find((b) => b.id === id);
      if (existing && existing.position !== i) {
        updates.push(db.books.update(id, { position: i }));
      }
    }
  }

  // If cross-column move, renumber source column
  if (sourceStage !== targetStage) {
    const sourceBooks = allBooks
      .filter((b) => b.stage === sourceStage && b.id !== bookId)
      .sort((a, b) => a.position - b.position);
    for (let i = 0; i < sourceBooks.length; i++) {
      if (sourceBooks[i].position !== i) {
        updates.push(db.books.update(sourceBooks[i].id, { position: i }));
      }
    }
  }

  await Promise.all(updates);

  // Enqueue all books whose position changed in affected stages
  const stagesToSync = sourceStage !== targetStage ? [sourceStage, targetStage] : [targetStage];
  const booksToSync = await db.books.where("stage").anyOf(stagesToSync).toArray();
  for (const b of booksToSync) {
    enqueueUpsert(b);
  }
}

export async function markAsReading(bookId: string): Promise<void> {
  const book = await db.books.get(bookId);
  if (!book) return;
  await moveBookToPosition(bookId, book.stage, 0);
  await updateBook(bookId, { isReading: true });
}

export async function unmarkReading(bookId: string): Promise<void> {
  await updateBook(bookId, { isReading: false });
}
