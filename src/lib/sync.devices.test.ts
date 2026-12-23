import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCloud, newBook, restoreGlobals, type Cloud, type Device } from "./sync.devices.harness";
import type { Book } from "./types";

// Regression: eb84240, 9e36e17, c9cf72e — a deleted book came back from another device.
// Two devices of one account, against the real schema. On the code before 2.11.3 a
// book deleted on one of them came back from the other.

let cloud: Cloud;
let a: Device;
let b: Device;
let x: Book;
let z: Book;

beforeAll(async () => {
  cloud = await createCloud();
}, 60_000);
afterAll(() => cloud.close());
beforeEach(() => cloud.reset());
afterEach(() => {
  a.close();
  b.close();
  restoreGlobals();
});

/** Both devices hold x and z in the same column, and are up to date. */
async function start({ clockOfB = 0 } = {}) {
  a = await cloud.device("A");
  b = await cloud.device("B", { clock: clockOfB });
  x = await a.run(() => a.books.addBook(newBook("x")));
  z = await a.run(() => a.books.addBook(newBook("z")));
  await b.sync();
  expect(await b.has(x.id)).toBe(true);
  cloud.wait(10);
}

async function syncBoth() {
  for (const device of [b, a, b]) {
    cloud.wait(5);
    await device.sync();
  }
}

/** Where the book is alive: the cloud, device A, device B. */
const whereIs = async (id: string) => [await cloud.has(id), await a.has(id), await b.has(id)];
const EVERYWHERE = [true, true, true];
const NOWHERE = [false, false, false];

async function expectGoneForGood(id: string) {
  await syncBoth();
  expect(await whereIs(id)).toEqual(NOWHERE);
  await b.resync();
  await a.resync();
  expect(await whereIs(id)).toEqual(NOWHERE);
  expect(cloud.refusals).toEqual([]);
}

describe("a deleted book does not come back", () => {
  it("when a neighbour is moved on a device that has not pulled yet", async () => {
    await start();
    await a.run(() => a.books.deleteBook(x.id));
    await b.run(() => b.books.moveBookToPosition(z.id, "tsundoku", 1));
    expect(await cloud.has(x.id)).toBe(false);
    await expectGoneForGood(x.id);

    const c = await cloud.device("C");
    await c.sync();
    expect([await c.has(x.id), await c.has(z.id)]).toEqual([false, true]);
    c.close();
  });

  it("when it was edited offline elsewhere, before or after the deletion", async () => {
    await start();
    await b.run(() => b.books.updateBook(x.id, { notes: "before" }), { offline: true });
    await a.run(() => a.books.deleteBook(x.id));
    cloud.wait(5);
    await b.run(() => b.books.updateBook(x.id, { notes: "after" }), { offline: true });
    await expectGoneForGood(x.id);
  });

  it.each([5, -5])("when the clock of the other device is off by %i min, without a pull in between", async (clockOfB) => {
    await start({ clockOfB });
    await b.run(() => b.books.updateBook(x.id, { notes: "n" }));
    await a.sync();
    await a.run(() => a.books.deleteBook(x.id));
    await expectGoneForGood(x.id);
  });

  it("when that clock runs ahead and the device pulled in between", async () => {
    await start({ clockOfB: 5 });
    await b.run(() => b.books.updateBook(x.id, { notes: "n" }));
    await b.sync();
    await a.sync();
    await a.run(() => a.books.deleteBook(x.id));
    await expectGoneForGood(x.id);
  });

  it("when the purge has emptied it before the other device returns", async () => {
    await start();
    await a.run(() => a.books.deleteBook(x.id));
    cloud.wait(40 * 24 * 60);
    await cloud.purge();
    expect((await cloud.row(x.id))?.title).toBe("");
    await b.run(() => b.books.updateBook(x.id, { notes: "late" }));
    await expectGoneForGood(x.id);
    expect((await cloud.row(x.id))?.title).toBe("");
  });

  it("when it is deleted while a pull is under way", async () => {
    await start();
    let deleted = false;
    cloud.afterAnswer = async (request) => {
      if (deleted || request !== "books select") return;
      deleted = true;
      await a.books.deleteBook(x.id);
      // Until the deletion has reached the cloud and left the queue.
      while (await cloud.has(x.id)) await new Promise((resolve) => setTimeout(resolve, 1));
      while ((await a.db.sync_queue.count()) > 0) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    await a.resync();
    expect(deleted).toBe(true);
    expect(await a.has(x.id)).toBe(false);
    await expectGoneForGood(x.id);
  });

  it("nor for a moment, on the device that deleted it offline", async () => {
    await start();
    await a.run(() => a.books.updateBook(x.id, { notes: "just written" }));
    await a.run(() => a.books.deleteBook(x.id), { offline: true });
    let seen: boolean | null = null;
    cloud.afterAnswer = async (request) => {
      if (request === "books update") seen = await a.has(x.id);
    };
    await a.sync();
    expect(seen).toBe(false);
    await expectGoneForGood(x.id);
  });
});

describe("what an idle device downloads", () => {
  it("falls to nothing once the newest arrival is old enough, and misses nothing after", async () => {
    await start();
    await b.run(async () => b.books.importBooks(await b.books.exportBooks(), "merge"));
    await syncBoth();
    await syncBoth();
    cloud.wait(5);
    expect(await cloud.rowsDownloaded(b.sync)).toBe(0);

    await a.run(() => a.books.updateBook(x.id, { notes: "later" }));
    expect(await cloud.rowsDownloaded(b.sync)).toBe(1);
    expect((await b.book(x.id))?.notes).toBe("later");
  });

  // A write is dated when it starts: it can land after a pull has seen a later one.
  it("does not skip a write that lands late", async () => {
    await start();
    await a.run(() => a.books.updateBook(z.id, { notes: "k" }));
    await b.sync();
    await cloud.landLate(x.id, "late", 8);
    await b.sync();
    expect((await b.book(x.id))?.notes).toBe("late");
  });
});

describe("what one device sends reaches the other", () => {
  it("a book added offline and sent after the other device has moved on", async () => {
    await start();
    const late = await b.run(() => b.books.addBook(newBook("late")), { offline: true });
    cloud.wait(30);
    await a.run(() => a.books.updateBook(z.id, { notes: "k" }));
    await a.sync();
    await syncBoth();
    expect(await whereIs(late.id)).toEqual(EVERYWHERE);
  });

  it("a recent note, although the other device then moves a neighbour", async () => {
    await start();
    await a.run(() => a.books.updateBook(x.id, { notes: "recent" }));
    await b.run(() => b.books.moveBookToPosition(z.id, "tsundoku", 1));
    expect((await cloud.row(x.id))?.notes).toBe("recent");
    await syncBoth();
    expect((await b.book(x.id))?.notes).toBe("recent");
  });

  it("an edit made on a slow clock over a copy dated ahead", async () => {
    await start({ clockOfB: 5 });
    await b.run(() => b.books.updateBook(x.id, { notes: "from B" }));
    await a.sync();
    await a.run(() => a.books.updateBook(x.id, { notes: "then A" }));
    await syncBoth();
    expect((await cloud.row(x.id))?.notes).toBe("then A");
    expect((await b.book(x.id))?.notes).toBe("then A");
  });
});

describe("two edits that carry the same date", () => {
  // A copy dated ahead: every later edit is dated one millisecond after it.
  it("leave both devices with the one the cloud kept", async () => {
    await start({ clockOfB: 30 });
    await b.run(() => b.books.updateBook(x.id, { notes: "ahead" }));
    await a.sync();
    b.close();
    b = await cloud.device("B, clock set right");
    await b.sync();

    await a.run(() => a.books.updateBook(x.id, { notes: "from A" }));
    await b.run(() => b.books.updateBook(x.id, { notes: "from B" }));
    await syncBoth();
    expect((await cloud.row(x.id))?.notes).toBe("from B");
    expect((await a.book(x.id))?.notes).toBe("from B");
    expect((await b.book(x.id))?.notes).toBe("from B");
  });

  it("do not undo the local renumbering that adding a book causes", async () => {
    await start();
    await a.run(() => a.books.addBook(newBook("first")));
    const order = (await a.books.getAllBooks()).map((book) => [book.id, book.position]);
    await a.resync();
    expect((await a.books.getAllBooks()).map((book) => [book.id, book.position])).toEqual(order);
  });
});

describe("a restored backup", () => {
  it.each(["merge", "replace"] as const)("brings a deleted book back everywhere (%s)", async (mode) => {
    await start();
    const backup = await a.books.exportBooks();
    await a.run(() => a.books.deleteBook(x.id));
    await syncBoth();
    expect(await whereIs(x.id)).toEqual(NOWHERE);
    await a.run(() => a.books.importBooks(backup, mode));
    await syncBoth();
    expect(await whereIs(x.id)).toEqual(EVERYWHERE);
    expect(await whereIs(z.id)).toEqual(EVERYWHERE);
  });

  it("does so when restored offline, after the purge, and edited before it is sent", async () => {
    await start();
    const backup = await a.books.exportBooks();
    await a.run(() => a.books.deleteBook(x.id));
    await b.sync();
    cloud.wait(40 * 24 * 60);
    await cloud.purge();
    await a.run(
      async () => {
        await a.books.importBooks(backup, "merge");
        await a.books.updateBook(x.id, { notes: "added after" });
      },
      { offline: true },
    );
    await a.sync();
    expect(await a.has(x.id)).toBe(true);
    await syncBoth();
    expect(await whereIs(x.id)).toEqual(EVERYWHERE);
    expect(await b.book(x.id)).toMatchObject({ title: "x", notes: "added after" });
  });

  // The cloud dates a restored book after the copy it replaces: until the device
  // knew that date, whatever it changed next was refused, then overwritten.
  const screen = async (device: Device) =>
    (await device.books.getAllBooks())
      .sort((one, other) => one.position - other.position)
      .map((book) => `${book.title}${book.position}${book.notes ? ` ${book.notes}` : ""}`);

  async function shelfOfFive(clock = 0) {
    await start({ clockOfB: clock });
    await b.run(async () => {
      for (const { id } of await b.books.getAllBooks()) await b.books.deleteBook(id);
    });
    for (const title of ["e", "d", "c", "b", "a"]) await b.run(() => b.books.addBook(newBook(title)));
    await b.run(async () => {
      for (const { id } of await b.books.getAllBooks()) await b.books.updateBook(id, {});
    });
    cloud.wait(10);
    return b.books.exportBooks();
  }
  const idOf = (books: Book[], title: string) => books.find((book) => book.title === title)!.id;

  it("lets a column be reordered right after it", async () => {
    const backup = await shelfOfFive();
    await b.run(() => b.books.importBooks(backup, "merge"));
    await b.run(() => b.books.moveBookToPosition(idOf(backup, "e"), "tsundoku", 0));
    expect(await screen(b)).toEqual(["e0", "a1", "b2", "c3", "d4"]);
    await syncBoth();
    expect(await screen(b)).toEqual(["e0", "a1", "b2", "c3", "d4"]);
    expect(await screen(a)).toEqual(["e0", "a1", "b2", "c3", "d4"]);
  });

  it("keeps a note written right after it on a slow clock", async () => {
    const backup = await shelfOfFive(-5);
    const c = idOf(backup, "c");
    await b.run(() => b.books.deleteBook(c));
    await b.run(() => b.books.importBooks(backup, "merge"));
    await b.run(() => b.books.updateBook(c, { notes: "kept" }));
    await syncBoth();
    expect(await screen(b)).toEqual(["a0", "b1", "c2 kept", "d3", "e4"]);
    expect(await screen(a)).toEqual(["a0", "b1", "c2 kept", "d3", "e4"]);
  });

  it("keeps what is changed while it is being sent, on a slow clock", async () => {
    const backup = await shelfOfFive(-5);
    let changed = false;
    cloud.afterAnswer = async (request) => {
      if (changed || request !== "books upsert") return;
      changed = true;
      await b.books.moveBookToPosition(idOf(backup, "e"), "tsundoku", 0);
      await b.books.updateBook(idOf(backup, "c"), { notes: "kept" });
    };
    await b.run(() => b.books.importBooks(backup, "merge"));
    expect(changed).toBe(true);
    await syncBoth();
    expect(await screen(b)).toEqual(["e0", "a1", "b2", "c3 kept", "d4"]);
    expect(await screen(a)).toEqual(["e0", "a1", "b2", "c3 kept", "d4"]);
  });

  it("replaces a library offline, then takes a new book, on a slow clock", async () => {
    const backup = await shelfOfFive(-10);
    await b.run(() => b.books.importBooks(backup, "replace"), { offline: true });
    await b.run(() => b.books.addBook(newBook("new")), { offline: true });
    expect(await screen(b)).toEqual(["new0", "a1", "b2", "c3", "d4", "e5"]);
    await b.sync();
    await b.sync();
    expect(await screen(b)).toEqual(["new0", "a1", "b2", "c3", "d4", "e5"]);
  });

  it("can be deleted again, for good", async () => {
    await start();
    const backup = await a.books.exportBooks();
    await a.run(() => a.books.deleteBook(x.id));
    await a.run(() => a.books.importBooks(backup, "merge"));
    await syncBoth();
    await b.run(() => b.books.deleteBook(x.id));
    await a.run(() => a.books.moveBookToPosition(z.id, "tsundoku", 1));
    await expectGoneForGood(x.id);
  });
});
  // The cloud dates a restored book after the copy it replaces: until the device
  // knew that date, whatever it changed next was refused, then overwritten.
  const screen = async (device: Device) =>
    (await device.books.getAllBooks())
      .sort((one, other) => one.position - other.position)
      .map((book) => `${book.title}${book.position}${book.notes ? ` ${book.notes}` : ""}`);

  async function shelfOfFive(clock = 0) {
    await start({ clockOfB: clock });
    await b.run(async () => {
      for (const { id } of await b.books.getAllBooks()) await b.books.deleteBook(id);
    });
    for (const title of ["e", "d", "c", "b", "a"]) await b.run(() => b.books.addBook(newBook(title)));
    await b.run(async () => {
      for (const { id } of await b.books.getAllBooks()) await b.books.updateBook(id, {});
    });
    cloud.wait(10);
    return b.books.exportBooks();
  }
  const idOf = (books: Book[], title: string) => books.find((book) => book.title === title)!.id;

  it("lets a column be reordered right after it", async () => {
    const backup = await shelfOfFive();
    await b.run(() => b.books.importBooks(backup, "merge"));
    await b.run(() => b.books.moveBookToPosition(idOf(backup, "e"), "tsundoku", 0));
    expect(await screen(b)).toEqual(["e0", "a1", "b2", "c3", "d4"]);
    await syncBoth();
    expect(await screen(b)).toEqual(["e0", "a1", "b2", "c3", "d4"]);
    expect(await screen(a)).toEqual(["e0", "a1", "b2", "c3", "d4"]);
  });

  it("keeps a note written right after it on a slow clock", async () => {
    const backup = await shelfOfFive(-5);
    const c = idOf(backup, "c");
    await b.run(() => b.books.deleteBook(c));
    await b.run(() => b.books.importBooks(backup, "merge"));
    await b.run(() => b.books.updateBook(c, { notes: "kept" }));
    await syncBoth();
    expect(await screen(b)).toEqual(["a0", "b1", "c2 kept", "d3", "e4"]);
    expect(await screen(a)).toEqual(["a0", "b1", "c2 kept", "d3", "e4"]);
  });

  it("keeps what is changed while it is being sent, on a slow clock", async () => {
    const backup = await shelfOfFive(-5);
    let changed = false;
    cloud.afterAnswer = async (request) => {
      if (changed || request !== "books upsert") return;
      changed = true;
      await b.books.moveBookToPosition(idOf(backup, "e"), "tsundoku", 0);
      await b.books.updateBook(idOf(backup, "c"), { notes: "kept" });
    };
    await b.run(() => b.books.importBooks(backup, "merge"));
    expect(changed).toBe(true);
    await syncBoth();
    expect(await screen(b)).toEqual(["e0", "a1", "b2", "c3 kept", "d4"]);
    expect(await screen(a)).toEqual(["e0", "a1", "b2", "c3 kept", "d4"]);
  });

  it("replaces a library offline, then takes a new book, on a slow clock", async () => {
    const backup = await shelfOfFive(-10);
    await b.run(() => b.books.importBooks(backup, "replace"), { offline: true });
    await b.run(() => b.books.addBook(newBook("new")), { offline: true });
    expect(await screen(b)).toEqual(["new0", "a1", "b2", "c3", "d4", "e5"]);
    await b.sync();
    await b.sync();
    expect(await screen(b)).toEqual(["new0", "a1", "b2", "c3", "d4", "e5"]);
  });

