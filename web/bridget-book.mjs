import { seededRandom } from "./bridget-ai.mjs";
import { BROWSER_MODEL_ID, LEGACY_BROWSER_MODEL_ID } from "./bridget-model.mjs";
import { PASS, RULES_ID, canonicalPosition, inverseSymmetry, parseMove, playMove, positionKey, transformMove } from "./bridget-rules.mjs";

export const OPENING_BOOK_ID = "opening-tempo-v2";
export const LEGACY_OPENING_BOOK_ID = "opening-v1";
const BOOK_MODELS = Object.freeze({
  [OPENING_BOOK_ID]: BROWSER_MODEL_ID,
  "opening-tempo-v1": BROWSER_MODEL_ID,
  [LEGACY_OPENING_BOOK_ID]: LEGACY_BROWSER_MODEL_ID,
});
export const BOOK_PLIES = 4;
export const BOOK_SCORE_GAP = 6;
export const BOOK_MOVE_LIMIT = 4;

export function bookPosition(game, symmetric = true) {
  // Each turn, reserve and cell code fits in one hex digit.
  const { key, symmetry } = symmetric ? canonicalPosition(game) : { key: positionKey(game), symmetry: 0 };
  return { key: Array.from(key, (char) => char.charCodeAt(0).toString(16)).join(""), symmetry };
}

export function bookPositionKey(game) {
  return bookPosition(game).key;
}

export function readBookPosition(book, game) {
  if (!book || game.outcome || game.ply >= BOOK_PLIES) return [];
  const { key, symmetry } = bookPosition(game, book.symmetric === true);
  const entries = book.positions?.[key];
  if (!Array.isArray(entries) || !entries.length || entries.length > BOOK_MOVE_LIMIT) return [];
  if (entries.some((entry) => !Array.isArray(entry) || typeof entry[0] !== "string" || !Number.isFinite(entry[1]))) return [];
  return entries.map(([token, score]) => ({ move: transformMove(parseMove(token), inverseSymmetry(symmetry)), score }))
    .filter(({ move }) => move && move !== PASS);
}

export function openingBookChoice(book, game, seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) return null;
  const entries = readBookPosition(book, game).map((entry) => ({
    ...entry, rank: entry.score, depth: book.evaluationDepth,
  }));
  return selectBookMove(entries, game, seed);
}

export function selectBookMove(entries, game, seed) {
  if (!entries.length) return null;
  const best = Math.max(...entries.map(({ rank }) => rank));
  const eligible = entries.filter(({ rank }) => best - rank <= BOOK_SCORE_GAP);
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    return legalChoice(eligible.find(({ rank }) => rank === best), game);
  }
  const weights = eligible.map(({ rank }) => 2 ** ((rank - best) * 2 / BOOK_SCORE_GAP));
  // Derive each roll from the recorded seed and ply so retries and reloads agree.
  const random = seededRandom(seed ^ Math.imul(game.ply + 1, 0x9e3779b9));
  let roll = random() * weights.reduce((sum, weight) => sum + weight, 0);
  let index = 0;
  while (index < weights.length - 1 && roll >= weights[index]) roll -= weights[index++];
  return legalChoice(eligible[index], game);
}

function legalChoice({ move, score, rank, depth, bounds }, game) {
  try {
    playMove(game, move);
    return { move, score, rank, depth, ...(bounds && { bounds }) };
  } catch {
    return null;
  }
}

export async function loadOpeningBook(id = OPENING_BOOK_ID) {
  if (!Object.hasOwn(BOOK_MODELS, id)) return null;
  const response = await fetch(new URL("./books/" + id + ".json", import.meta.url));
  if (!response.ok) return null;
  const book = await response.json();
  if (book?.id !== id || book.rules !== RULES_ID || book.model !== BOOK_MODELS[id]
    || (book.symmetric === true) !== (id === OPENING_BOOK_ID)
    || book.plies !== BOOK_PLIES || book.scoreGap !== BOOK_SCORE_GAP || !book.positions
    || typeof book.positions !== "object" || Array.isArray(book.positions)) return null;
  return book;
}
