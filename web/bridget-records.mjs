import {
  BLACK, MAX_PLIES, RULES_ID, applyLegalMove, colorName, legalMoves, newGame,
  parseMove, playMove,
} from "./bridget-rules.mjs";
import { ENGINE_VERSION, WIN, chooseMove, seededRandom } from "./bridget-ai.mjs";
import { blackBounds, isOutcomeBounds } from "./bridget-verification.mjs";

export const RECORD_FORMAT = "bridget-game";
export const RECORD_VERSION = 1;

export function makeRecord({ players = { black: "Black", white: "White" }, seed, settings } = {}) {
  return { format: RECORD_FORMAT, version: RECORD_VERSION, rules: RULES_ID, players, seed, settings, moves: [] };
}

export function recordResult(game) {
  if (!game.outcome) return undefined;
  return {
    winner: colorName(game.outcome.winner),
    reason: game.outcome.reason,
    edge: { black: game.outcome.edge[0], white: game.outcome.edge[1] },
  };
}

function validEvaluation(entry) {
  const bounds = isOutcomeBounds(entry?.bounds) ? entry.bounds : null;
  return ((Number.isFinite(entry?.score) && Math.abs(entry.score) <= WIN)
    || (entry?.score === null && bounds && (bounds[0] !== -1 || bounds[1] !== 1)))
    && (entry.source === "search" || entry.source === "opening-book")
    && Number.isInteger(entry.depth) && entry.depth <= MAX_PLIES
    && (entry.depth > 0 || (entry.depth === 0 && bounds && bounds[0] === bounds[1]));
}

export function recordEvaluation(analysis, turn) {
  if (!analysis) return null;
  const bounds = blackBounds(analysis.bounds, turn);
  const entry = {
    score: Number.isFinite(analysis.score) ? (turn === BLACK ? analysis.score : -analysis.score) : null,
    source: analysis.backend === "opening-book" ? "opening-book" : "search",
    depth: analysis.depth,
    ...(bounds && (bounds[0] !== -1 || bounds[1] !== 1) && { bounds }),
  };
  return validEvaluation(entry) ? entry : null;
}

export function recordedEvaluations(record) {
  const entries = record.evaluations;
  if (!Array.isArray(entries) || entries.length !== record.moves.length) return record.moves.map(() => null);
  // Evaluation is optional metadata. An old or malformed entry leaves a gap in the graph.
  return record.moves.map((_, index) => validEvaluation(entries[index]) ? entries[index] : null);
}

export function replay(record) {
  if (record?.format !== RECORD_FORMAT || record.version !== RECORD_VERSION || record.rules !== RULES_ID) {
    throw new Error("unsupported BRIDGET record format, version or rules");
  }
  if (!Array.isArray(record.moves) || record.moves.length > MAX_PLIES) throw new Error("invalid move list");
  const positions = [newGame()];
  const moves = [];
  for (const [index, token] of record.moves.entries()) {
    try {
      const move = parseMove(token);
      positions.push(playMove(positions.at(-1), move));
      moves.push(move);
    } catch (error) {
      throw new Error("move " + (index + 1) + ": " + error.message);
    }
  }

  const game = positions.at(-1);
  const result = recordResult(game);
  if (record.result !== undefined && (
    !result || record.result?.winner !== result.winner || record.result?.reason !== result.reason
    || record.result?.edge?.black !== result.edge.black || record.result?.edge?.white !== result.edge.white
  )) throw new Error("recorded result disagrees with the position");

  return { game, moves, positions };
}

export function randomOpening(seed, length = 2) {
  const random = seededRandom(seed);
  let game = newGame();
  const opening = [];
  for (let ply = 0; ply < length && !game.outcome; ply++) {
    const moves = legalMoves(game);
    const move = moves[Math.floor(random() * moves.length)];
    opening.push(move);
    game = applyLegalMove(game, move);
  }
  return opening;
}

export function runMatch({
  players = { black: "Search", white: "Search" }, black = {}, white = {},
  opening = [], seed = 1, randomRate = 0, onMove,
} = {}) {
  const settings = { engineVersion: ENGINE_VERSION, black, white, randomRate, openingPlies: opening.length };
  const record = makeRecord({ players, seed, settings });
  const random = seededRandom(seed);
  let game = newGame();
  function submit(move) {
    game = playMove(game, move);
    record.moves.push(move.token);
    onMove?.(game, move);
  }
  for (const move of opening) submit(move);
  while (!game.outcome) {
    let move;
    if (randomRate > 0 && random() < randomRate) {
      const moves = legalMoves(game);
      move = moves[Math.floor(random() * moves.length)];
    } else {
      move = chooseMove(game, game.turn === BLACK ? black : white).move;
    }
    submit(move);
  }
  return { ...record, result: recordResult(game) };
}

export function engineWins(record, playingAs) {
  return record.result.winner === "draw" ? 0.5
    : record.result.winner === colorName(playingAs) ? 1 : 0;
}
