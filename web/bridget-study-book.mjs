import { WIN } from "./bridget-ai.mjs";
import { bookPosition, selectBookMove } from "./bridget-book.mjs";
import { BROWSER_MODEL_ID } from "./bridget-model.mjs";
import { MAX_PLIES, PASS, RULES_ID, STOCK, canPlace, inverseSymmetry, moveFromId, playMove, transformMove } from "./bridget-rules.mjs";
import { isOutcomeBounds } from "./bridget-verification.mjs";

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

function readStudyPosition(positions, game) {
  if (!positions || game.outcome) return [];
  const { key, symmetry } = bookPosition(game);
  const entry = positions[key];
  if (!Array.isArray(entry)) return [];
  const [depth, ...candidates] = entry;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_PLIES) return [];
  const scoreIsValid = (score) => Number.isFinite(score) && Math.abs(score) <= WIN;
  return candidates.flatMap((candidate) => {
    if (!Array.isArray(candidate)) return [];
    const [id, score, rank, bounds] = candidate;
    const move = transformMove(moveFromId(id), inverseSymmetry(symmetry));
    const verified = isOutcomeBounds(bounds) && (bounds[0] !== -1 || bounds[1] !== 1);
    return move && move !== PASS && (score === null || scoreIsValid(score))
      && (scoreIsValid(rank) || (rank === null && verified))
      ? [{ move, score, rank, depth, ...(verified && { bounds }) }] : [];
  });
}

function priority({ bounds }) {
  if (bounds?.[0] === 1) return 3;
  if (bounds?.[0] === 0) return 2;
  if (bounds?.[1] === -1) return 0;
  return 1;
}

export function studyBookChoice(positions, game, seed) {
  const entries = readStudyPosition(positions, game);
  const preferred = Math.max(...entries.map(priority));
  return selectBookMove(entries.filter(entry => priority(entry) === preferred)
    .map(entry => ({ ...entry, rank: entry.rank ?? entry.score ?? 0 })), game, seed);
}

export function studyContinuations(positions, game) {
  if (!positions || game.outcome) return [];
  if (!canPlace(game)) {
    // Shards store scored placements. A forced pass can lead to a recorded position in the same shard.
    const position = playMove(game, PASS);
    return readStudyPosition(positions, position).length ? [{ move: PASS, position }] : [];
  }
  return readStudyPosition(positions, game).sort((a, b) => priority(b) - priority(a) || b.rank - a.rank).flatMap((entry) => {
    try {
      return [{ ...entry, position: playMove(game, entry.move) }];
    } catch {
      return [];
    }
  });
}
