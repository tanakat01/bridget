import { seededRandom } from "./bridget-ai.mjs";
import { BROWSER_MODEL_ID, LEGACY_BROWSER_MODEL_ID } from "./bridget-model.mjs";
import { PASS, RULES_ID, parseMove, playMove, positionKey } from "./bridget-rules.mjs";

export const OPENING_BOOK_ID = "opening-tempo-v1";
export const LEGACY_OPENING_BOOK_ID = "opening-v1";
const BOOK_MODELS = Object.freeze({
  [OPENING_BOOK_ID]: BROWSER_MODEL_ID,
  [LEGACY_OPENING_BOOK_ID]: LEGACY_BROWSER_MODEL_ID,
});
export const BOOK_PLIES = 4;
export const BOOK_SCORE_GAP = 6;
export const BOOK_MOVE_LIMIT = 4;

export function bookPositionKey(game) {
  // Each turn, reserve and cell code fits in one hex digit.
  return Array.from(positionKey(game), (char) => char.charCodeAt(0).toString(16)).join("");
}

export function openingBookChoice(book, game, seed) {
  if (game.outcome || game.ply >= BOOK_PLIES || !Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) return null;
  const entries = book?.positions?.[bookPositionKey(game)];
  if (!Array.isArray(entries) || !entries.length || entries.length > BOOK_MOVE_LIMIT) return null;
  if (entries.some((entry) => !Array.isArray(entry) || typeof entry[0] !== "string" || !Number.isFinite(entry[1]))) return null;

  const best = Math.max(...entries.map(([, score]) => score));
  const eligible = entries.filter(([, score]) => best - score <= BOOK_SCORE_GAP);
  const weights = eligible.map(([, score]) => 2 ** ((score - best) * 2 / BOOK_SCORE_GAP));
  // Derive each roll from the recorded seed and ply so retries and reloads agree.
  const random = seededRandom(seed ^ Math.imul(game.ply + 1, 0x9e3779b9));
  let roll = random() * weights.reduce((sum, weight) => sum + weight, 0);
  let index = 0;
  while (index < weights.length - 1 && roll >= weights[index]) roll -= weights[index++];
  const [token, score] = eligible[index];
  const move = parseMove(token);
  if (!move || move === PASS) return null;
  try {
    playMove(game, move);
    return { move, score, depth: book.evaluationDepth };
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
    || book.plies !== BOOK_PLIES || book.scoreGap !== BOOK_SCORE_GAP || !book.positions
    || typeof book.positions !== "object" || Array.isArray(book.positions)) return null;
  return book;
}
