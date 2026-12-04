import type { Stage } from "../types";

export type Basis =
  | "cycle"
  | "prerequis"
  | "dialogue"
  | "respiration"
  | "suite_lecture_en_cours"
  | "autre";

/** The only piles the route accepts; the wish list never leaves the device. */
export const SENDABLE_STAGES = ["tsundoku", "bibliotheque", "revendre"] as const;

/** The only fields of a book that ever leave the device for this feature. */
export interface ShelfBook {
  id: string;
  title: string;
  author: string;
  stage: Stage;
  isReading: boolean;
  createdAt: number;
}

/** `bookId` / `bookIds` are the app's book ids, never the model's short ids. */
export interface ReadingOrderResult {
  next: Array<{ bookId: string; reason: string; basis: Basis }>;
  threads: Array<{ title: string; bookIds: string[]; why: string }>;
  unknown: string[];
}
