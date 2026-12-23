import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import { createCloud, newBook, restoreGlobals, type Cloud, type Device } from "./sync.devices.harness";
import type { Book, Stage } from "./types";

// One device alone with its cloud: nobody else writes, so a sync has nothing to
// teach it and must never change what is on screen, whatever its clock says.

const STAGES: Stage[] = ["a_acheter", "tsundoku", "bibliotheque"];

const arbGesture = fc.record({
  what: fc.constantFrom("add", "edit", "erase", "move", "read", "delete", "export", "restore", "replace", "sync"),
  pick: fc.nat(20),
  stage: fc.constantFrom(...STAGES),
  to: fc.nat(4),
  offline: fc.boolean(),
  wait: fc.constantFrom(0, 0, 0, 1, 6),
});
const arbGame = fc.record({
  clock: fc.integer({ min: -10, max: 10 }),
  gestures: fc.array(arbGesture, { minLength: 3, maxLength: 16 }),
});
type Game = typeof arbGame extends fc.Arbitrary<infer T> ? T : never;

async function screen(device: Device) {
  const books = await device.books.getAllBooks();
  return books
    .map(({ title, stage, position, notes, isReading }) => ({
      title,
      stage,
      position,
      notes: notes || undefined,
      isReading: !!isReading,
    }))
    .sort((one, other) => one.title.localeCompare(other.title));
}

async function play(cloud: Cloud, { clock, gestures }: Game) {
  await cloud.reset();
  const device = await cloud.device("A", { clock });
  const { books, run, sync } = device;
  async function syncUnseen(when: string) {
    const before = await screen(device);
    await sync();
    expect(await screen(device), when).toEqual(before);
  }
  try {
    for (let i = 0; i < 3; i++) await run(() => books.addBook({ ...newBook(`start ${i}`), stage: "tsundoku" }));
    let backup: Book[] = await books.exportBooks();
    for (const [i, { what, pick, stage, to, offline, wait }] of gestures.entries()) {
      cloud.wait(wait);
      const all = await books.getAllBooks();
      const id = all[pick % Math.max(all.length, 1)]?.id;
      if (what === "add") await run(() => books.addBook({ ...newBook(`added ${i}`), stage }), { offline });
      else if (what === "export") backup = await books.exportBooks();
      else if (what === "restore") await run(() => books.importBooks(backup, "merge"), { offline });
      else if (what === "replace") await run(() => books.importBooks(backup, "replace"), { offline });
      else if (what === "sync") await syncUnseen(`sync at gesture ${i}`);
      else if (id === undefined) continue;
      else if (what === "edit") await run(() => books.updateBook(id, { notes: `note ${i}` }), { offline });
      else if (what === "erase") await run(() => books.updateBook(id, { notes: "" }), { offline });
      else if (what === "move") await run(() => books.moveBookToPosition(id, stage, to), { offline });
      else if (what === "read") await run(() => books.markAsReading(id), { offline });
      else await run(() => books.deleteBook(id), { offline });
    }
    await syncUnseen("first sync at the end");
    cloud.wait(6);
    await syncUnseen("second sync at the end");
    cloud.wait(6);
    await syncUnseen("third sync at the end");
    expect(cloud.refusals).toEqual([]);
  } finally {
    device.close();
  }
}

afterEach(restoreGlobals);

describe("one device, random gestures", () => {
  it("never sees a sync change its books, their order or their notes", async () => {
    const cloud = await createCloud();
    try {
      await fc.assert(fc.asyncProperty(arbGame, (game) => play(cloud, game)), {
        numRuns: 60,
      });
    } finally {
      await cloud.close();
    }
  }, 180_000);
});
