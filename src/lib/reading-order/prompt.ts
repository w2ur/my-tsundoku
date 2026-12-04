import schema from "./schema.json";
import type { ShelfBook } from "./types";

/** Verbatim copy of the spec's system prompt (tsundoku-prompt-system.txt). */
export const SYSTEM_PROMPT = "Tu aides un lecteur à décider dans quel ordre lire sa pile de livres non lus. Tu reçois sa pile, ce qu'il lit en ce moment, les livres qu'il a gardés et ceux dont il se sépare.\n\nCe qui rend ta réponse utile, c'est ce qu'un tri ne sait pas faire : l'ordre à l'intérieur d'un cycle ou d'une œuvre, le livre qu'il vaut mieux avoir lu avant un autre, l'enchaînement qui fait dialoguer deux livres de la pile, le livre court qui relance après un long. L'ancienneté dans la pile est déjà visible pour lui ; ne t'en sers que pour départager.\n\nRègles :\n- Ne propose que des livres de la pile, désignés par leur identifiant. Un livre marqué [en cours] ne se propose pas.\n- N'affirme d'un livre que ce que tu sais avec certitude (époque, forme, longueur approximative, lien avec un autre livre). Si tu n'es pas sûr de connaître un livre, mets son identifiant dans \"unknown\" et ne le classe pas. Mieux vaut dix inconnus honnêtes qu'une raison inventée.\n- Chaque raison tient en une phrase de trente mots au plus, s'appuie sur un fait vérifiable et, quand c'est pertinent, sur un livre précis de ses étagères ou de ses lectures en cours. Pas de compliment sur ses goûts, pas de superlatif.\n- Écris en français.\n";

const DAY_MS = 864e5;

function line(b: ShelfBook): string {
  return `${b.title} — ${b.author}`;
}

function shortId(index: number, width: number): string {
  return `p${String(index + 1).padStart(width, "0")}`;
}

/**
 * Builds the text sent to the model. Only title, author, stage, the reading
 * flag and the days since the book was added are sent: never notes, ISBN,
 * shop links, covers or anything else. The wishlist (`a_acheter`) is never sent.
 */
export function buildModelInput(
  books: ShelfBook[],
  now: number,
): { system: string; user: string; schema: object; shortToBook: Map<string, ShelfBook> } {
  const by = (stage: ShelfBook["stage"]) => books.filter((b) => b.stage === stage);
  const pile = by("tsundoku");
  const width = Math.max(2, String(pile.length).length);

  const shortToBook = new Map<string, ShelfBook>();
  const pileLines = pile.map((b, i) => {
    const id = shortId(i, width);
    shortToBook.set(id, b);
    const days = Math.round((now - b.createdAt) / DAY_MS);
    return `${id} : ${line(b)} (${days} j)${b.isReading ? " [en cours]" : ""}`;
  });

  const reading = books.filter((b) => b.isReading && b.stage !== "a_acheter");

  const user = `PILE À LIRE (identifiant : titre — auteur, jours depuis l'ajout)
${pileLines.join("\n")}

EN COURS DE LECTURE
${reading.map(line).join("\n")}

BIBLIOTHÈQUE (livres gardés)
${by("bibliotheque").map(line).join("\n")}

À SE SÉPARER (livres dont le lecteur ne veut plus)
${by("revendre").map(line).join("\n")}`;

  return { system: SYSTEM_PROMPT, user, schema, shortToBook };
}
