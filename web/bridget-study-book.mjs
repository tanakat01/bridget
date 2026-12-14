import { WIN } from "./bridget-ai.mjs";
import { bookPosition, selectBookMove } from "./bridget-book.mjs";
import { BROWSER_MODEL_ID } from "./bridget-model.mjs";
import { MAX_PLIES, PASS, RULES_ID, STOCK, inverseSymmetry, moveFromId, transformMove } from "./bridget-rules.mjs";

export const STUDY_BOOK_ID = "long-book-20261214";
export const STUDY_PIECES = 2 * STOCK.reduce((total, count) => total + count, 0);

export function studyShard(game) {
  return game.hands.reduce((count, reserve) => count - reserve, STUDY_PIECES);
}

export async function loadStudyShard(placed) {
  const response = await fetch(new URL(`./books/${STUDY_BOOK_ID}/${placed}.json`, import.meta.url));
  if (!response.ok) return null;
  const book = await response.json();
  if (book?.id !== STUDY_BOOK_ID || book.rules !== RULES_ID || book.model !== BROWSER_MODEL_ID
    || book.placed !== placed || !book.positions || typeof book.positions !== "object"
    || Array.isArray(book.positions)) return null;
  return book.positions;
}

export function studyBookChoice(positions, game, seed) {
  if (!positions || game.outcome) return null;
  const { key, symmetry } = bookPosition(game);
  const entry = positions[key];
  if (!Array.isArray(entry)) return null;
  const [depth, ...candidates] = entry;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_PLIES) return null;
  const scoreIsValid = (score) => Number.isFinite(score) && Math.abs(score) <= WIN;
  const moves = candidates.flatMap((candidate) => {
    if (!Array.isArray(candidate)) return [];
    const [id, score, rank] = candidate;
    const move = transformMove(moveFromId(id), inverseSymmetry(symmetry));
    return move && move !== PASS && scoreIsValid(score) && scoreIsValid(rank) ? [{ move, score, rank, depth }] : [];
  });
  return selectBookMove(moves, game, seed);
}
