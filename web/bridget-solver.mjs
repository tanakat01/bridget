import { PASS, RULES_ID, applyLegalMove, legalMoves, parseMove, playMove, positionKey, winningPlacement } from "./bridget-rules.mjs";

function terminalValue(game) {
  if (game.outcome.winner === 0) return 0;
  return game.outcome.winner === game.turn ? 1 : -1;
}

export function solve(game, {
  nodes = 100_000, movetime = Infinity, symmetric = true, clock = () => globalThis.performance?.now() ?? Date.now(),
} = {}) {
  const start = clock();
  const table = new Map();
  let visited = 0;
  let hits = 0;
  let rootMove = null;
  const stopped = () => visited >= nodes || clock() >= start + movetime;
  const rootKey = positionKey(game, symmetric);

  // A move reaches the target exactly when its reply fails to reach 1 - target.
  // Use the same table for proving wins and proving that a player can avoid loss.
  function reaches(state, target, key, root = false) {
    if (stopped()) return null;
    visited++;
    if (state.outcome) return terminalValue(state) >= target;

    let bounds = table.get(key);
    if (!bounds) {
      bounds = { lower: -1, upper: 1 };
      table.set(key, bounds);
    } else if (bounds.lower >= target || bounds.upper < target) {
      hits++;
      return bounds.lower >= target;
    }

    const moves = legalMoves(state);
    const win = winningPlacement(state, moves);
    if (win) {
      if (root) rootMove = win.token;
      bounds.lower = 1;
      bounds.upper = 1;
      return true;
    }

    const other = state.visible[3 - state.turn];
    const ordered = moves.map((move) => ({
      move,
      order: move === PASS ? 0 : (move.mask & other ? 10 : 0)
        + move.columns.filter(({ before }) => before > 0).length,
    }));
    ordered.sort((a, b) => b.order - a.order);
    const childKeys = new Set();
    for (const { move } of ordered) {
      if (stopped()) return null;
      const child = applyLegalMove(state, move);
      const childKey = positionKey(child, symmetric);
      if (childKeys.has(childKey)) continue;
      childKeys.add(childKey);
      const reply = reaches(child, 1 - target, childKey);
      if (reply === null) return null;
      if (!reply) {
        bounds.lower = target;
        if (root) rootMove = move.token;
        return true;
      }
    }
    bounds.upper = target - 1;
    if (root && !rootMove) rootMove = ordered[0].move.token;
    return false;
  }

  if (game.outcome && !stopped()) {
    visited++;
    const value = terminalValue(game);
    return { status: "solved", value, lower: value, upper: value, move: null, nodes: visited, entries: 0, hits, elapsedMs: Math.round(clock() - start) };
  }
  const won = reaches(game, 1, rootKey, true);
  if (won === false) reaches(game, 0, rootKey, true);
  const { lower = -1, upper = 1 } = table.get(rootKey) ?? {};
  const value = lower === upper ? lower : null;
  return {
    status: value === null ? "unknown" : "solved",
    value, lower, upper, move: value === null ? null : rootMove,
    nodes: visited,
    entries: table.size,
    hits,
    elapsedMs: Math.round(clock() - start),
  };
}

export const PROOF_FORMAT = "bridget-win-in-two";
export const PROOF_VERSION = 1;

export function proveWinInTwo(game, {
  nodes = 25_000, movetime = Infinity, clock = () => globalThis.performance?.now() ?? Date.now(),
} = {}) {
  const start = clock();
  let visited = 0;
  const exhausted = () => visited >= nodes || clock() >= start + movetime;
  const result = (status, certificate = null) => ({
    status, nodes: visited, elapsedMs: Math.round(clock() - start), certificate,
  });
  const winner = game.turn;
  const prove = (move, replies) => result("proven", {
    format: PROOF_FORMAT, version: PROOF_VERSION, rules: RULES_ID, winner, move: move.token, replies,
  });
  if (game.outcome) return result("none");
  const moves = legalMoves(game);
  if (exhausted()) return result("unknown");
  const immediate = winningPlacement(game, moves);
  if (immediate) return prove(immediate, []);

  for (const move of moves) {
    if (exhausted()) return result("unknown");
    visited++;
    const next = applyLegalMove(game, move);
    if (next.outcome) {
      if (next.outcome.winner === winner) return prove(move, []);
      continue;
    }

    const responses = legalMoves(next);
    const refutation = winningPlacement(next, responses);
    if (refutation) continue;
    const replies = [];
    for (const response of responses) {
      if (exhausted()) return result("unknown");
      visited++;
      const after = applyLegalMove(next, response);
      if (after.outcome) {
        if (after.outcome.winner !== winner) break;
        replies.push({ response: response.token, win: null });
        continue;
      }
      const finish = winningPlacement(after, legalMoves(after));
      if (!finish) break;
      replies.push({ response: response.token, win: finish.token });
    }
    if (replies.length === responses.length) return prove(move, replies);
  }
  return result("none");
}

export function verifyWinInTwo(game, certificate) {
  if (certificate?.format !== PROOF_FORMAT || certificate.version !== PROOF_VERSION
    || certificate.rules !== RULES_ID || certificate.winner !== game.turn
    || !Array.isArray(certificate.replies)) throw new Error("invalid win certificate");
  const next = playMove(game, parseMove(certificate.move));
  if (next.outcome) {
    if (next.outcome.winner !== game.turn || certificate.replies.length !== 0) {
      throw new Error("certificate does not prove the declared outcome");
    }
    return { winner: game.turn, move: certificate.move, replies: 0 };
  }

  const legal = legalMoves(next);
  const byToken = new Map(certificate.replies.map(({ response, win }) => [response, win]));
  if (legal.length !== certificate.replies.length || legal.length !== byToken.size) {
    throw new Error("certificate must cover every legal reply exactly once");
  }
  for (const move of legal) {
    if (!byToken.has(move.token)) throw new Error("missing reply " + move.token);
    const after = playMove(next, move);
    const win = byToken.get(move.token);
    const finish = win === null ? after : playMove(after, parseMove(win));
    if (finish.outcome?.winner !== game.turn) throw new Error("no win after " + move.token);
  }
  return { winner: game.turn, move: certificate.move, replies: legal.length };
}
