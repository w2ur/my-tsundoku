// @vitest-environment node
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildModelInput, SYSTEM_PROMPT } from "./prompt";
import schema from "./schema.json";
import type { ShelfBook } from "./types";

// SHA-256 of the feature's spec files (system prompt text, output schema).
const PROMPT_SHA256 = "bef2b12da1965df1cf13776f398e1d12b3f067beee496b3a42a45f272c7777d3";
const SCHEMA_SHA256 = "320014709bfb61284bfe993943d3c0061f00ed0d92d439c2b53de57ddab31edf";
const sha256 = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const DAY = 864e5;
const NOW = Date.UTC(2026, 11, 2);

function book(over: Partial<ShelfBook> & { id: string }): ShelfBook {
  return {
    title: `Titre ${over.id}`,
    author: `Auteur ${over.id}`,
    stage: "tsundoku",
    isReading: false,
    createdAt: NOW - 10 * DAY,
    ...over,
  };
}

describe("buildModelInput", () => {
  it("sends title, author, stage, reading flag and days waiting only", () => {
    // Fixture carries a note, ISBN, shop link, cover URL and e-mail; none may leak.
    const rich = {
      ...book({ id: "b1", title: "Le Livre", author: "Jeanne Auteure", createdAt: NOW - 42 * DAY }),
      notes: "NOTE-SECRETE",
      isbn: "9782070368228",
      shopUrl: "https://shop.example/achat",
      coverUrl: "https://covers.example/c.jpg",
      email: "lecteur@example.com",
    } as ShelfBook;
    const { user } = buildModelInput([rich], NOW);
    expect(user).toContain("Le Livre — Jeanne Auteure (42 j)");
    for (const leak of ["NOTE-SECRETE", "9782070368228", "shop.example", "covers.example", "lecteur@example.com"]) {
      expect(user).not.toContain(leak);
    }
  });

  it("builds the four sections in order from createdAt", () => {
    const { user } = buildModelInput(
      [
        book({ id: "a", stage: "tsundoku", createdAt: NOW - 3 * DAY }),
        book({ id: "w", stage: "a_acheter" }),
        book({ id: "l", stage: "bibliotheque" }),
        book({ id: "r", stage: "revendre" }),
      ],
      NOW,
    );
    const heads = [
      "PILE À LIRE (identifiant : titre — auteur, jours depuis l'ajout)",
      "EN COURS DE LECTURE",
      "BIBLIOTHÈQUE (livres gardés)",
      "À SE SÉPARER (livres dont le lecteur ne veut plus)",
    ];
    const idx = heads.map((h) => user.indexOf(h));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    expect(user).toContain("p01 : Titre a — Auteur a (3 j)");
    expect(user).toContain("Titre l — Auteur l");
    expect(user).toContain("Titre r — Auteur r");
    expect(user).not.toContain("Titre w");
  });

  it("pads short ids to three digits past 99", () => {
    const books = Array.from({ length: 101 }, (_, i) => book({ id: `id${i}` }));
    const { user, shortToBook } = buildModelInput(books, NOW);
    expect(user).toContain("p001 : Titre id0");
    expect(user).toContain("p101 : Titre id100");
    expect(user).not.toContain("p01 :");
    expect(shortToBook.get("p101")?.id).toBe("id100");
    expect(shortToBook.size).toBe(101);
  });

  it("uses two digits up to 99", () => {
    const books = Array.from({ length: 99 }, (_, i) => book({ id: `id${i}` }));
    const { user } = buildModelInput(books, NOW);
    expect(user).toContain("p01 : Titre id0");
    expect(user).toContain("p99 : Titre id98");
  });

  it("marks a book being read", () => {
    const { user } = buildModelInput([book({ id: "r", isReading: true })], NOW);
    expect(user).toContain("p01 : Titre r — Auteur r (10 j) [en cours]");
    const reading = user.split("EN COURS DE LECTURE\n")[1].split("\n\n")[0];
    expect(reading).toBe("Titre r — Auteur r");
  });

  it("gives short ids to pile books only", () => {
    const { shortToBook } = buildModelInput(
      [book({ id: "a" }), book({ id: "l", stage: "bibliotheque" }), book({ id: "w", stage: "a_acheter" })],
      NOW,
    );
    expect([...shortToBook.keys()]).toEqual(["p01"]);
  });

  it("passes the system prompt through", () => {
    expect(buildModelInput([], NOW).system).toBe(SYSTEM_PROMPT);
    expect(SYSTEM_PROMPT).toContain("Ne propose que des livres de la pile");
  });

  it("the system prompt is the spec's text", () => {
    expect(sha256(SYSTEM_PROMPT)).toBe(PROMPT_SHA256);
  });

  it("the schema is the spec's schema", () => {
    const bytes = readFileSync(join(__dirname, "schema.json"));
    expect(sha256(bytes)).toBe(SCHEMA_SHA256);
    const committed = JSON.parse(bytes.toString("utf8"));
    expect(buildModelInput([], NOW).schema).toEqual(committed);
    expect(buildModelInput([], NOW).schema).toEqual(schema);
  });
});
