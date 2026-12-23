import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import { rollback } from "../../supabase/migrations/pglite-harness";
import { createCloud, newBook, restoreGlobals, type Cloud } from "./sync.devices.harness";

// Random gestures on two devices whose clocks are off by up to ten minutes. On
// failure fast-check prints the seed and the shortest sequence it found.

const BOOKS = 4;

const arbGesture = fc.record({
  who: fc.nat(1),
  book: fc.nat(BOOKS - 1),
  what: fc.constantFrom("edit", "move", "delete", "restore", "sync", "resync"),
  to: fc.nat(BOOKS - 1),
  offline: fc.boolean(),
  wait: fc.nat(8),
});
const arbGame = fc.record({
  clocks: fc.tuple(fc.integer({ min: -10, max: 10 }), fc.integer({ min: -10, max: 10 })),
  gestures: fc.array(arbGesture, { minLength: 6, maxLength: 18 }),
});
type Game = typeof arbGame extends fc.Arbitrary<infer T> ? T : never;

/** Plays a game out until both devices have synced; says what went wrong, if anything. */
async function play(cloud: Cloud, { clocks, gestures }: Game) {
  await cloud.reset();
  const devices = [await cloud.device("A", { clock: clocks[0] }), await cloud.device("B", { clock: clocks[1] })];
  try {
    const ids: string[] = [];
    for (let i = 0; i < BOOKS; i++) {
      ids.push((await devices[0].run(() => devices[0].books.addBook(newBook(`book ${i}`)))).id);
    }
    const backup = await devices[0].books.exportBooks();
    await devices[1].sync();

    // Deleted somewhere and restored nowhere: these must be gone at the end.
    const deleted = new Set<string>();
    const restored = new Set<string>();
    for (const [i, { who, book, what, to, offline, wait }] of gestures.entries()) {
      const { books, run, has, sync, resync } = devices[who];
      const id = ids[book];
      cloud.wait(wait);
      if (what === "sync") await sync();
      else if (what === "resync") await resync();
      else if (what === "restore") {
        restored.add(id);
        await run(() => books.importBooks(backup.filter((saved) => saved.id === id), "merge"), { offline });
      } else if (await has(id)) {
        if (what === "edit") await run(() => books.updateBook(id, { notes: `note ${i}` }), { offline });
        else if (what === "move") await run(() => books.moveBookToPosition(id, "tsundoku", to), { offline });
        else {
          deleted.add(id);
          await run(() => books.deleteBook(id), { offline });
        }
      }
    }

    const cameBack = new Set<string>();
    const disagreements: string[] = [];
    async function check(when: string, skipNote: (id: string) => boolean = () => false) {
      for (const [i, id] of ids.entries()) {
        const row = await cloud.row(id);
        const alive = row?.deleted_at === null;
        if (alive && deleted.has(id) && !restored.has(id)) cameBack.add(id);
        for (const { name, book } of devices) {
          const local = await book(id);
          const where = `${when}, device ${name}, book ${i}`;
          if ((local !== undefined) !== alive) disagreements.push(`${where}: presence`);
          else if (alive && !skipNote(id) && (local?.notes ?? null) !== row.notes) disagreements.push(`${where}: note`);
        }
      }
    }

    for (let round = 0; round < 3; round++) {
      for (const device of devices) {
        cloud.wait(6);
        await device.sync();
      }
    }
    // One known gap, on clocks that are right too: a note written after the book was
    // deleted elsewhere is refused, and if the book is then restored, that device
    // alone keeps the note, until its next edit or a forced resync. The restore is
    // dated just after the deletion, so before the note.
    await check("after ordinary syncs", (id) => deleted.has(id) && restored.has(id));
    for (const device of [...devices, ...devices]) await device.resync();
    await check("after forced resyncs");
    return { cameBack: [...cameBack], disagreements, errors: [...cloud.refusals] };
  } finally {
    for (const device of devices) device.close();
  }
}

afterEach(restoreGlobals);

describe("two devices, random gestures", () => {
  it("never bring a deleted book back, and end up agreeing with the cloud", async () => {
    const cloud = await createCloud();
    try {
      await fc.assert(
        fc.asyncProperty(arbGame, async (game) => {
          expect(await play(cloud, game)).toEqual({ cameBack: [], disagreements: [], errors: [] });
        }),
        { numRuns: 60 },
      );
    } finally {
      await cloud.close();
    }
  }, 180_000);

  // Control: the same games with the refusals of migration 010 switched off.
  it("do bring one back when the cloud refuses nothing", async () => {
    const cloud = await createCloud({ then: rollback("010_book_arrival.level1.sql") });
    try {
      const result = await fc.check(
        fc.asyncProperty(arbGame, async (game) => (await play(cloud, game)).cameBack.length === 0),
        { seed: 20261223, numRuns: 60, endOnFailure: true },
      );
      expect(result.failed).toBe(true);
      expect(String(result.errorInstance)).toContain("returning false");
    } finally {
      await cloud.close();
    }
  }, 180_000);
});
