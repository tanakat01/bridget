import { PASS, applyLegalMove, legalMoves, positionKey, winningPlacement } from "./bridget-rules.mjs";

const INFINITY_PN = Infinity;
const MAX_FINITE_PN = Number.MAX_SAFE_INTEGER - 1;

function leaf(entry, truth) {
  entry.proof = truth ? 0 : INFINITY_PN;
  entry.disproof = truth ? INFINITY_PN : 0;
}

function penalizedSum(values, key) {
  let sum = 0;
  for (const value of values) {
    const next = value.entry[key];
    if (next === INFINITY_PN) return INFINITY_PN;
    sum = Math.min(MAX_FINITE_PN, sum + next);
  }
  return sum;
}

function selectChildren(children, score) {
  let chosen = children[0];
  let second = INFINITY_PN;
  for (let index = 1; index < children.length; index++) {
    const child = children[index];
    if (child.entry[score] < chosen.entry[score]) {
      second = chosen.entry[score];
      chosen = child;
    } else {
      second = Math.min(second, child.entry[score]);
    }
  }
  return { chosen, second };
}

// Prove a game-theoretic result with depth-first proof-number search.
// The two goals are "root player wins" and "root player avoids a loss".
export function solveDfpn(game, {
  nodes = 100_000, movetime = Infinity, symmetric = true, clock = () => globalThis.performance?.now() ?? Date.now(),
} = {}) {
  const start = clock();
  const deadline = start + movetime;
  const rootColor = game.turn;
  let work = 0;
  let expanded = 0;
  let hits = 0;
  let entries = 0;
  let principal = null;

  function stopped() {
    return work >= nodes || clock() >= deadline;
  }

  function prove(drawAllowed) {
    const table = new Map();
    const root = { proof: 1, disproof: 1 };

    function entryFor(state) {
      const key = positionKey(state, symmetric);
      let entry = table.get(key);
      if (entry) {
        hits++;
      } else {
        entry = { proof: 1, disproof: 1 };
        table.set(key, entry);
      }
      return entry;
    }

    function visit(state, entry, proofThreshold, disproofThreshold) {
      if (stopped() || entry.proof >= proofThreshold || entry.disproof >= disproofThreshold) return;
      if (entry.proof === 0 || entry.disproof === 0) return;
      work++;
      expanded++;

      if (state.outcome) {
        const winner = state.outcome.winner;
        leaf(entry, winner === rootColor || (drawAllowed && winner === 0));
        return;
      }

      const isOr = state.turn === rootColor;
      const moves = legalMoves(state);
      const immediate = winningPlacement(state, moves);
      if (immediate) {
        leaf(entry, isOr);
        if (entry === root && isOr) principal = immediate.token;
        return;
      }

      const children = [];
      const seen = new Set();
      const other = state.visible[3 - state.turn];
      for (const move of moves) {
        if (stopped()) return;
        work++;
        const after = applyLegalMove(state, move);
        const child = entryFor(after);
        if (seen.has(child)) continue;
        seen.add(child);
        if (after.outcome) {
          const winner = after.outcome.winner;
          leaf(child, winner === rootColor || (drawAllowed && winner === 0));
        }
        const decisive = isOr ? child.proof === 0 : child.disproof === 0;
        if (decisive) {
          leaf(entry, isOr);
          if (entry === root && isOr) principal = move.token;
          return;
        }
        const priority = move === PASS ? 0 : (move.mask & other ? 8 : 0)
          + move.columns.filter(({ before }) => before > 0).length;
        children.push({ move, state: after, entry: child, priority });
      }
      children.sort((a, b) => b.priority - a.priority);

      const minimum = isOr ? "proof" : "disproof";
      const sum = isOr ? "disproof" : "proof";
      while (true) {
        const { chosen, second } = selectChildren(children, minimum);
        entry[minimum] = chosen.entry[minimum];
        entry[sum] = penalizedSum(children, sum);
        if (entry === root && isOr && entry.proof === 0) principal = chosen.move.token;
        if (stopped() || entry.proof === 0 || entry.disproof === 0
          || entry.proof >= proofThreshold || entry.disproof >= disproofThreshold) return;

        const boundOnMin = Math.min(isOr ? proofThreshold : disproofThreshold, second + 1);
        const sumThreshold = isOr ? disproofThreshold : proofThreshold;
        const boundOnSum = sumThreshold === INFINITY_PN ? INFINITY_PN
          : sumThreshold - (entry[sum] - chosen.entry[sum]);
        const previousProof = chosen.entry.proof;
        const previousDisproof = chosen.entry.disproof;
        visit(chosen.state, chosen.entry, isOr ? boundOnMin : boundOnSum, isOr ? boundOnSum : boundOnMin);
        if (previousProof === chosen.entry.proof && previousDisproof === chosen.entry.disproof) return;
      }
    }

    visit(game, root, INFINITY_PN, INFINITY_PN);
    entries += table.size + 1;
    if (root.proof === 0) return true;
    if (root.disproof === 0) return false;
    return null;
  }

  const win = prove(false);
  const nonLoss = win === false && !stopped() ? prove(true) : null;
  const lower = win === true ? 1 : nonLoss === true ? 0 : -1;
  const upper = win === false ? (nonLoss === false ? -1 : 0) : 1;
  const value = lower === upper ? lower : null;
  return {
    status: value === null ? "unknown" : "solved",
    value, lower, upper, move: value === null || game.outcome ? null : principal,
    nodes: work, expanded, entries, hits, elapsedMs: Math.round(clock() - start),
  };
}
