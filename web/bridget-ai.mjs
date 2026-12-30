import {
  BLACK, WHITE, PASS, MAX_PLIES, NEIGHBORS, applyLegalMove, bridges, canEverCover, edgeCounts, legalMoves, opponent,
  positionKey, winningPlacement,
} from "./bridget-rules.mjs";
import { proveWinInTwo } from "./bridget-solver.mjs";

export const WIN = 20_000;
export const ENGINE_VERSION = "0.2.2";
export const FEATURE_NAMES = Object.freeze([
  "connection distance", "edge occupancy", "permanently secure cells", "coverage", "center", "L reserve",
]);
export const TEMPO_FEATURE_NAMES = Object.freeze([
  "side to move", "side to move × game phase", "side to move × own bridge proximity",
  "side to move × opponent bridge proximity",
]);
export const DEFAULT_WEIGHTS = Object.freeze([35, 3, 5, 1, 1, 4]);
const TIMED_MOVE_CACHE_LIMIT = 262_144;
export const SEARCH_LEVELS = Object.freeze({
  fast: Object.freeze({ nodes: 90, movetime: 500, depth: 3, width: 8 }),
  standard: Object.freeze({ nodes: 450, movetime: 1600, depth: 5, width: 14 }),
  deep: Object.freeze({ movetime: 15_000, width: 22, searchToDeadline: true }),
  "very-deep": Object.freeze({ movetime: 55000, width: 22, searchToDeadline: true }),
});

const CELL_CENTER = Array.from({ length: 64 }, (_, cell) => {
  const x = cell % 8;
  const y = cell >> 3;
  return Math.min(x, 7 - x, y, 7 - y);
});
const EDGE = CELL_CENTER.map((center) => center === 0);
const EDGES = [
  Array.from({ length: 8 }, (_, x) => x),
  Array.from({ length: 8 }, (_, y) => y * 8),
];
const OPPOSITE = [
  Array.from({ length: 8 }, (_, x) => 56 + x),
  Array.from({ length: 8 }, (_, y) => 8 * y + 7),
];

function distances(cost, sources) {
  const dist = new Uint16Array(64).fill(65535);
  const queued = new Uint8Array(64);
  const queue = new Uint8Array(64);
  let head = 0;
  let tail = 0;
  for (const source of sources) {
    dist[source] = cost[source];
    queued[source] = 1;
    queue[tail++ & 63] = source;
  }
  while (head < tail) {
    const cell = queue[head++ & 63];
    queued[cell] = 0;
    for (const next of NEIGHBORS[cell]) {
      const value = dist[cell] + cost[next];
      if (value >= dist[next]) continue;
      dist[next] = value;
      if (!queued[next]) {
        queue[tail++ & 63] = next;
        queued[next] = 1;
      }
    }
  }
  return dist;
}

function connectionCellCosts(game, color) {
  const cost = new Uint8Array(64);
  const hasL = game.hands[(color - 1) * 4] > 0;
  for (let cell = 0; cell < 64; cell++) {
    if (game.tops[cell] === color) continue;
    const height = game.heights[cell];
    cost[cell] = height === 0 ? 1 : height === 1 ? 2 : height === 2 && hasL ? 4 : 15;
  }
  return cost;
}

function connectionCost(game, color) {
  const cost = connectionCellCosts(game, color);
  let value = Infinity;
  for (let axis = 0; axis < 2; axis++) {
    const dist = distances(cost, EDGES[axis]);
    for (const cell of OPPOSITE[axis]) value = Math.min(value, dist[cell]);
  }
  return Math.min(value, 30);
}

function routeHeat(game, color) {
  const heat = new Float64Array(64);
  const cost = connectionCellCosts(game, color);
  for (let axis = 0; axis < 2; axis++) {
    const start = distances(cost, EDGES[axis]);
    const end = distances(cost, OPPOSITE[axis]);
    let best = Infinity;
    for (const cell of OPPOSITE[axis]) best = Math.min(best, start[cell]);
    for (let cell = 0; cell < 64; cell++) {
      const detour = start[cell] + end[cell] - cost[cell] - best;
      heat[cell] = Math.max(heat[cell], (4 - detour) / Math.max(3, best));
    }
  }
  return heat;
}

function tempoTerms(turn, placed, blackDistance, whiteDistance) {
  const proximity = (distance) => Math.max(0, 8 - distance) / 8;
  const [own, enemy] = turn === BLACK ? [blackDistance, whiteDistance] : [whiteDistance, blackDistance];
  return [1, placed / 28, proximity(own), proximity(enemy)];
}

export function tempoFeatures(game) {
  const placed = game.hands.reduce((count, reserve) => count - reserve, 28);
  return tempoTerms(game.turn, placed, connectionCost(game, BLACK), connectionCost(game, WHITE));
}

function positionFeatures(game, includeTempo = false) {
  const edge = edgeCounts(game);
  let secure = 0;
  let coverage = 0;
  let center = 0;
  let placed = 28;
  for (const n of game.hands) placed -= n;
  for (let cell = 0; cell < 64; cell++) {
    const top = game.tops[cell];
    if (top === 0) continue;
    const sign = top === BLACK ? 1 : -1;
    coverage += sign;
    center += sign * CELL_CENTER[cell];
    if (!canEverCover(game, cell, opponent(top))) secure += sign;
  }
  const whiteDistance = connectionCost(game, WHITE);
  const blackDistance = connectionCost(game, BLACK);
  const values = [
    whiteDistance - blackDistance,
    (edge[0] - edge[1]) * (1 + placed / 12),
    secure,
    coverage,
    center * (28 - placed) / 28,
    game.hands[0] - game.hands[4],
  ];
  if (includeTempo) values.push(...tempoTerms(game.turn, placed, blackDistance, whiteDistance));
  return values;
}

export function features(game) {
  return positionFeatures(game);
}

export function evaluate(game, weights = DEFAULT_WEIGHTS, tempoWeights) {
  const values = positionFeatures(game, !!tempoWeights);
  let score = 0;
  for (let index = 0; index < FEATURE_NAMES.length; index++) score += values[index] * weights[index];
  if (game.turn !== BLACK) score = -score;
  if (tempoWeights) {
    for (let index = 0; index < tempoWeights.length; index++) score += values[FEATURE_NAMES.length + index] * tempoWeights[index];
  }
  return Math.max(-WIN / 2, Math.min(WIN / 2, score));
}

function phaseWeightsAt(game, phases) {
  let placed = 28;
  for (const count of game.hands) placed -= count;
  if (placed <= 4) return phases[0];
  if (placed >= 22) return phases[2];
  const [from, until, index] = placed <= 12 ? [4, 12, 0] : [12, 22, 1];
  const mix = (placed - from) / (until - from);
  return phases[index].map((weight, column) => weight + mix * (phases[index + 1][column] - weight));
}

function quickScores(game, weights, routeBias) {
  const score = new Float64Array(64);
  const us = game.turn;
  const ownRoute = routeBias ? routeHeat(game, us) : null;
  const enemyRoute = routeBias ? routeHeat(game, opponent(us)) : null;
  for (let cell = 0; cell < 64; cell++) {
    let friends = 0;
    let enemies = 0;
    for (const next of NEIGHBORS[cell]) {
      if (game.tops[next] === us) friends++;
      else if (game.tops[next] !== 0) enemies++;
    }
    const top = game.tops[cell];
    score[cell] = 2 * CELL_CENTER[cell] + 2 * friends + 0.75 * enemies;
    if (EDGE[cell]) score[cell] += 2;
    if (top !== 0) score[cell] += top === us ? -7 : 8;
    if (ownRoute) score[cell] += routeBias * (ownRoute[cell] + 0.8 * enemyRoute[cell]);
  }
  return (move) => {
    let value = move.piece === 0 ? -weights[5] / 2 : 0;
    for (const { cell, after } of move.columns) value += score[cell] + after;
    return value;
  };
}

function rankMoves(game, moves, width, weights, evaluateState, routeBias, preferred) {
  if (moves[0] === PASS) return [{ move: PASS, child: applyLegalMove(game, PASS) }];
  const quick = quickScores(game, weights, routeBias);
  const sorted = moves.map((move) => ({ move, score: quick(move) }));
  sorted.sort((a, b) => b.score - a.score || a.move.id - b.move.id);
  const rough = sorted.slice(0, Math.max(width * 3, 24));
  if (preferred && !rough.some(({ move }) => move === preferred)) {
    rough.push({ move: preferred });
  }

  for (const entry of rough) {
    const child = applyLegalMove(game, entry.move);
    entry.child = child;
    entry.value = child.outcome ? -terminalScore(child) : -evaluateState(child);
  }
  rough.sort((a, b) => Number(b.move === preferred) - Number(a.move === preferred)
    || b.value - a.value || a.move.id - b.move.id);
  return rough.slice(0, width);
}

const winScore = (ply) => WIN - ply;
const decisive = (score) => Math.abs(score) >= winScore(MAX_PLIES);

function terminalScore(game, ply = 0) {
  const { winner } = game.outcome;
  return winner === 0 ? 0 : winner === game.turn ? winScore(ply) : -winScore(ply);
}

function defensesAgainstExistingThreats(game, moves) {
  if (game.ply < 3) return moves;
  const enemy = opponent(game.turn);
  const visible = game.visible[enemy];
  const attacks = new Set();
  for (const reply of legalMoves({ ...game, turn: enemy })) {
    if (reply !== PASS && !attacks.has(reply.mask) && bridges(visible | reply.mask)) attacks.add(reply.mask);
  }
  if (!attacks.size) return moves;
  const defenses = moves.filter((move) => {
    if (move === PASS) return false;
    const remaining = visible & ~move.mask;
    for (const attack of attacks) {
      // Any shared column grew, so that exact placement no longer fits.
      // All required heights in disjoint columns are unchanged.
      if (!(attack & move.mask) && bridges(remaining | attack)) return false;
    }
    return true;
  });
  if (defenses.length > 0 && defenses.length < moves.length
    && defenses.every((move) => applyLegalMove(game, move).outcome?.winner === enemy)) {
    defenses.push(moves.find((move) => !defenses.includes(move)));
  }
  return defenses;
}

export function chooseMove(game, options = {}) {
  const {
    nodes = 450, movetime = Infinity, width = 14, depth = 5, weights = DEFAULT_WEIGHTS,
    phaseWeights, routeBias = 0, searchToDeadline = false, preferredMove, tempoWeights, verificationReserve = 0,
  } = options;
  if (searchToDeadline && (!Number.isFinite(movetime) || movetime < 0)) throw new Error("invalid search deadline");
  if (game.outcome) return { move: null, nodes: 0, depth: 0, score: terminalScore(game) };
  const clock = options.clock ?? (() => globalThis.performance?.now() ?? Date.now());
  const started = clock();
  const fullDeadline = started + movetime;
  let deadline = fullDeadline;
  const moves = legalMoves(game);
  if (moves.length === 1) return { move: moves[0], nodes: 0, depth: 0, score: null };
  const direct = winningPlacement(game, moves);
  if (direct) return { move: direct, nodes: 1, depth: 1, score: WIN };

  const table = new Map();
  let visited = 0;
  const nodeLimit = searchToDeadline ? Infinity : nodes;
  const maxPlies = game.hands.reduce((plies, count) => plies + 2 * count, 0);
  const maxDepth = searchToDeadline ? maxPlies : Math.min(depth, maxPlies);
  const exhausted = () => visited >= nodeLimit || clock() >= deadline;
  const weightsAt = (state) => phaseWeights ? phaseWeightsAt(state, phaseWeights) : weights;
  const evaluateState = (state) => evaluate(state, weightsAt(state), tempoWeights);
  const rank = (state, candidates, max, preferred) => (
    rankMoves(state, candidates, max, weightsAt(state), evaluateState, routeBias, preferred)
  );
  if (options.tactics !== false && nodeLimit >= 1500 && game.ply >= 8 && connectionCost(game, game.turn) <= 4) {
    const tactical = proveWinInTwo(game, {
      nodes: Math.min(2000, Math.floor(nodeLimit * 0.7)),
      movetime: Math.min(450, movetime * 0.4),
      clock,
    });
    visited += tactical.nodes;
    if (tactical.certificate) {
      const move = moves.find((candidate) => candidate.token === tactical.certificate.move);
      return { move, nodes: visited, depth: 3, score: WIN, proven: true };
    }
  }
  const defenses = defensesAgainstExistingThreats(game, moves);
  if (defenses.length === 0) return { move: moves[0], nodes: visited, depth: 2, score: -WIN, proven: true };
  const root = rank(game, defenses, width, defenses.includes(preferredMove) ? preferredMove : undefined);
  let principal = root[0].move;
  let score = null;
  let completedDepth = 0;

  function negamax(state, remaining, ply, alpha, beta) {
    if (exhausted()) return undefined;
    visited++;
    if (state.outcome) return terminalScore(state, ply);
    const options = legalMoves(state);
    if (winningPlacement(state, options)) return winScore(ply + 1);
    if (remaining === 0) return evaluateState(state);

    const key = positionKey(state);
    const old = table.get(key);
    const preferred = old && options.find((move) => move.id === old);
    const candidates = rank(state, options, Math.max(4, Math.ceil(width / 2)), preferred);
    let best = -Infinity;
    let bestMove = candidates[0].move;
    for (const { move, child } of candidates) {
      const reply = negamax(child, remaining - 1, ply + 1, -beta, -alpha);
      if (reply === undefined) return undefined;
      const value = -reply;
      if (value > best) {
        best = value;
        bestMove = move;
      }
      alpha = Math.max(alpha, value);
      if (alpha >= beta) break;
    }
    // A shortlisted defense can miss a reply elsewhere on the board. Search the
    // remaining moves before treating a one-turn loss as forced.
    const immediateLoss = -winScore(ply + 2);
    if (remaining === 1 && best <= immediateLoss && best < beta && candidates.length < options.length) {
      const selected = new Set(candidates.map(({ move }) => move.id));
      for (const move of options) {
        if (selected.has(move.id)) continue;
        const reply = negamax(applyLegalMove(state, move), 0, ply + 1, -beta, -alpha);
        if (reply === undefined) return undefined;
        if (-reply > best) {
          best = -reply;
          bestMove = move;
        }
        alpha = Math.max(alpha, best);
        if (best > immediateLoss || best >= beta) break;
      }
    }
    if (!searchToDeadline || table.size < TIMED_MOVE_CACHE_LIMIT || old !== undefined) table.set(key, bestMove.id);
    return best;
  }

  for (let horizon = 1; horizon <= maxDepth && !exhausted(); horizon++) {
    root.sort((a, b) => Number(b.move === principal) - Number(a.move === principal));
    let best = -Infinity;
    let candidate = principal;
    let completed = true;
    for (const { move, child } of root) {
      const reply = negamax(child, horizon - 1, 1, -Infinity, -best);
      if (reply === undefined) {
        completed = false;
        break;
      }
      if (-reply > best) {
        best = -reply;
        candidate = move;
      }
    }
    if (!completed) {
      if (completedDepth === 0 && best > -Infinity) {
        principal = candidate;
        score = best;
      }
      break;
    }
    principal = candidate;
    score = best;
    completedDepth = horizon;
    if (searchToDeadline && verificationReserve > 0) {
      deadline = decisive(best) ? fullDeadline - verificationReserve : fullDeadline;
    }
    if (!searchToDeadline && best > 0 && decisive(best)) break;
    if (best < 0 && decisive(best) && root.length < defenses.length && horizon < maxDepth && !exhausted()) {
      const searched = new Set(root.map(({ move }) => move));
      root.push(...rank(game, defenses, defenses.length).filter(({ move }) => !searched.has(move)));
    }
  }

  // If every shortlisted move permits mate in one, look for a defense outside the shortlist.
  if (score <= -winScore(2) && completedDepth === 1) {
    for (const move of defenses) {
      if (exhausted()) break;
      visited++;
      const child = applyLegalMove(game, move);
      const value = child.outcome ? -terminalScore(child, 1)
        : winningPlacement(child, legalMoves(child)) ? -winScore(2) : -evaluateState(child);
      if (value > score) {
        principal = move;
        score = child.outcome ? value : null;
      }
      if (value > -winScore(2)) break;
    }
  }
  return { move: principal, nodes: visited, depth: completedDepth, score: decisive(score) ? Math.sign(score) * WIN : score };
}

export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function fitWeights(examples, {
  epochs = 96, rate = 0.22, initial = DEFAULT_WEIGHTS, regularization = 0.2,
} = {}) {
  if (!examples.length) throw new Error("training requires at least one position");
  const scale = FEATURE_NAMES.map((_, index) => {
    const squares = examples.reduce((sum, item) => sum + item.features[index] ** 2, 0);
    return Math.max(1, Math.sqrt(squares / examples.length));
  });
  const training = examples.map(({ features: values, target }) => ({
    values: values.map((value, index) => value / scale[index]), target,
  }));
  const prior = initial.map((weight, index) => weight * scale[index] / 100);
  const coefficients = prior.slice();
  for (let epoch = 0; epoch < epochs; epoch++) {
    const gradient = new Float64Array(coefficients.length);
    for (const { values, target } of training) {
      let logit = 0;
      for (let index = 0; index < coefficients.length; index++) logit += values[index] * coefficients[index];
      const error = target - 1 / (1 + Math.exp(-logit));
      for (let index = 0; index < coefficients.length; index++) gradient[index] += error * values[index];
    }
    for (let index = 0; index < coefficients.length; index++) {
      const penalty = regularization * (coefficients[index] - prior[index]);
      coefficients[index] += rate * (gradient[index] / training.length - penalty);
    }
  }
  return coefficients.map((weight, index) => weight * 100 / scale[index]);
}
