import { BLACK, parseMove } from "./bridget-rules.mjs";
import { solve } from "./bridget-solver.mjs";

export const VERIFICATION_FRACTION = 0.3;

export function isEndgame(game) {
  return !game.outcome && game.hands.reduce((total, count) => total + count, 0) <= 6;
}

export function hasProvenWin(evaluations, turn) {
  const win = turn === BLACK ? 1 : -1;
  return evaluations?.slice(-2).some(entry => entry?.bounds?.[0] === win && entry.bounds[1] === win) ?? false;
}

export function isOutcomeBounds(bounds) {
  return Array.isArray(bounds) && bounds.length === 2
    && bounds.every(value => Number.isInteger(value) && value >= -1 && value <= 1)
    && bounds[0] <= bounds[1];
}

export function blackBounds(bounds, turn) {
  if (!isOutcomeBounds(bounds)) return undefined;
  return turn === BLACK ? bounds : [0 - bounds[1], 0 - bounds[0]];
}

export function withVerification(search, verification) {
  const move = verification.move;
  const score = move === search.move ? search.score : search.lines?.find(line => line.move === move)?.score ?? null;
  return { ...search, move, score, estimate: search.score, verification };
}

export function verifyWithJavaScript(game, search, millis, clock) {
  if (millis <= 0) return search;
  const result = solve(game, { movetime: millis, nodes: 0xffff_ffff, clock });
  const bounds = [result.lower, result.upper];
  // A proven loss applies to every move. Preserve the selective engine's
  // choice of how to delay it.
  const move = result.value !== null && result.value >= 0 ? parseMove(result.move) : search.move;
  const moveBounds = result.value !== null ? bounds : [-1, result.upper];
  return withVerification(search, { move, bounds, moveBounds, nodes: result.nodes });
}
