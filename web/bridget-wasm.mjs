import { DEFAULT_WEIGHTS, WIN } from "./bridget-ai.mjs";
import { moveFromId, playMove } from "./bridget-rules.mjs";
import { VERIFICATION_FRACTION, withVerification } from "./bridget-verification.mjs";

const CELLS = 64;
const INPUT_BYTES = CELLS + 8 + 2;
const MAX_NODES = 0xffff_ffff;
export const MAX_MULTIPV = 16;
const SEARCH_STATISTICS = ["tableCutoffs", "killerCutoffs", "nullCutoffs", "extensions", "reductions", "researches"];

export const WASM_SEARCH_LIMITS = Object.freeze({
  fast: Object.freeze({ nodes: 600, depth: 4 }),
  standard: Object.freeze({ nodes: 3600, depth: 6 }),
  deep: Object.freeze({ nodes: 16000, depth: 9 }),
});

function catalogHash() {
  let hash = 2166136261;
  for (let id = 1, move; (move = moveFromId(id)); id++) {
    for (const byte of [move.piece, ...move.voxels]) hash = Math.imul(hash ^ byte, 16777619);
  }
  return hash >>> 0;
}

export async function createWasmEngine(bytes, now = () => globalThis.performance.now()) {
  let send;
  let pendingRoot;
  let lastResult;
  let rootResults;
  let lastRootAt;
  let time;
  let depthLines;
  const flushRoot = () => {
    if (pendingRoot && time - lastRootAt >= 120) {
      lastRootAt = time;
      send(pendingRoot);
      pendingRoot = undefined;
    }
  };
  const { instance } = await WebAssembly.instantiate(bytes, { env: {
    now_ms() {
      time = now();
      flushRoot();
      return time;
    },
    search_root(depth, id, index, total, nodes, score, upper) {
      const branch = { type: "root", depth, token: moveFromId(id).token, index, total, nodes: nodes >>> 0,
        score: Number.isFinite(score) ? score : null, upper: Boolean(upper) };
      if (branch.score !== null) {
        lastResult = branch;
        rootResults.set(id, branch);
      }
      pendingRoot = { ...branch, previous: rootResults.get(id), last: lastResult };
      flushRoot();
    },
    search_line(depth, nodes, index, total, score, pointer, length) {
      if (index === 0) depthLines = [];
      const pv = Array.from(new Uint16Array(wasm.memory.buffer, pointer, length), (id) => moveFromId(id).token);
      depthLines.push({ token: pv[0], score, pv });
      if (index + 1 === total) send({ type: "depth", depth, nodes: nodes >>> 0, lines: depthLines });
    },
  } });
  const wasm = instance.exports;
  if (wasm.bridget_abi_version() !== 1 || (wasm.bridget_catalog_hash() >>> 0) !== catalogHash()) {
    throw new Error("incompatible BRIDGET Wasm engine");
  }

  function setPosition(game) {
    const input = new Uint8Array(wasm.memory.buffer, wasm.bridget_input_ptr(), INPUT_BYTES);
    for (let cell = 0; cell < CELLS; cell++) input[cell] = (game.heights[cell] << 2) | game.tops[cell];
    input.set(game.hands, CELLS);
    input[CELLS + 8] = game.turn - 1;
    input[CELLS + 9] = game.ply;
  }

  function verifyOutcome(game, preferred, claim, { nodes = MAX_NODES, movetime = Infinity } = {}) {
    if (!wasm.bridget_verify) throw new Error("BRIDGET Wasm engine does not support proof search");
    playMove(game, preferred);
    setPosition(game);
    const id = wasm.bridget_verify(preferred.id, claim, Math.min(nodes, MAX_NODES), movetime);
    const move = moveFromId(id);
    if (!move) throw new Error("Wasm verifier returned no legal move");
    const field = wasm.bridget_proof_field;
    return { move, bounds: [field(0), field(1)], moveBounds: [field(2), field(3)], nodes: field(4) >>> 0 };
  }

  function runWithProgress(search, onProgress) {
    if (!onProgress) return search();
    if (!wasm.bridget_report_progress) throw new Error("BRIDGET Wasm engine does not support search progress");
    send = onProgress;
    lastRootAt = -Infinity;
    rootResults = new Map();
    wasm.bridget_report_progress();
    try {
      return search();
    } finally {
      send = pendingRoot = depthLines = lastResult = rootResults = undefined;
    }
  }

  return {
    chooseMove(game, {
      nodes = 450, movetime = Infinity, width = 14, depth = 5, weights = DEFAULT_WEIGHTS,
      searchToDeadline = false, preferredMove, book = false, multiPV, preferredMoves = [], tempoWeights, statistics = false,
      verifyDecisive = false, verifyAllMoves = false, onProgress,
    } = {}) {
      if (game.outcome) return { move: null, nodes: 0, depth: 0, ...((book || multiPV) && { lines: [] }) };
      const verifyEstimate = searchToDeadline && verifyDecisive && !!wasm.bridget_verify;
      const verifyPosition = verifyAllMoves && !!wasm.bridget_verify;
      const start = (verifyEstimate || verifyPosition) ? now() : 0;
      const searchTime = verifyPosition ? movetime * (1 - VERIFICATION_FRACTION) : movetime;
      setPosition(game);
      const limit = Math.min(nodes, MAX_NODES);
      const preferred = preferredMove?.id ?? -1;
      let search;
      if (multiPV !== undefined) {
        if (!Number.isInteger(multiPV) || multiPV < 1 || multiPV > MAX_MULTIPV) throw new Error("invalid MultiPV count");
        if (!wasm.bridget_multipv) throw new Error("BRIDGET Wasm engine does not support configurable MultiPV");
        const hints = [...new Set([preferredMove, ...preferredMoves].filter(Boolean))].slice(0, MAX_MULTIPV);
        for (const hint of hints) playMove(game, hint);
        new Uint16Array(wasm.memory.buffer, wasm.bridget_hint_ptr(), hints.length).set(hints.map(({ id }) => id));
        search = () => wasm.bridget_multipv(limit, searchTime, width, searchToDeadline ? 0 : depth, multiPV, hints.length,
          ...weights, ...(tempoWeights ?? [0, 0, 0, 0]));
      } else if (tempoWeights) {
        const searchTempo = wasm.bridget_search_with_tempo;
        if (!searchTempo) throw new Error("BRIDGET Wasm engine does not support the tempo evaluation");
        const mode = book ? 2 : searchToDeadline ? 1 : 0;
        search = () => searchTempo(limit, searchTime, width, depth, preferred, mode, ...weights, ...tempoWeights);
      } else if (book || searchToDeadline) {
        const searchTimed = book ? wasm.bridget_search_book : wasm.bridget_search_timed;
        search = () => searchTimed(searchTime, width, preferred, ...weights);
      } else {
        search = () => wasm.bridget_search(limit, searchTime, width, depth, ...weights);
      }
      const id = runWithProgress(() => {
        if (verifyEstimate && !verifyPosition) wasm.bridget_reserve_verification(movetime * VERIFICATION_FRACTION);
        return search();
      }, onProgress);
      const move = moveFromId(id);
      if (!move) throw new Error("Wasm engine returned no legal move");
      playMove(game, move);
      const score = wasm.bridget_score?.();
      const result = { move, nodes: wasm.bridget_nodes() >>> 0, depth: wasm.bridget_depth(), score: Number.isFinite(score) ? score : null };
      if (statistics && wasm.bridget_search_stat) {
        result.statistics = Object.fromEntries(SEARCH_STATISTICS.map((name, index) => [name, wasm.bridget_search_stat(index) >>> 0]));
      }
      if (book || multiPV !== undefined) {
        result.lines = [];
        for (let index = 0, id; (id = wasm.bridget_book_move(index)) >= 0; index++) {
          const raw = wasm.bridget_book_score(index);
          const line = { move: moveFromId(id), score: Number.isFinite(raw) ? raw : null };
          if (wasm.bridget_pv_move) {
            line.pv = [line.move];
            for (let ply = 1, next; (next = wasm.bridget_pv_move(index, ply)) >= 0; ply++) {
              line.pv.push(moveFromId(next));
            }
          }
          result.lines.push(line);
        }
      }
      if (verifyPosition || (verifyEstimate && Math.abs(result.score) === WIN)) {
        const remaining = movetime - (now() - start);
        if (remaining > 0) {
          const claim = result.score === WIN ? 1 : -1;
          onProgress?.({ type: "verification", token: move.token, depth: result.depth, nodes: result.nodes });
          const verification = verifyOutcome(game, move, claim, { movetime: remaining });
          return withVerification(result, { ...verification, preferred: move.token, claim });
        }
      }
      return result;
    },
    verifyOutcome,
    perft(game, depth) {
      setPosition(game);
      return wasm.bridget_perft(depth);
    },
  };
}

export async function loadWasmEngine() {
  const response = await fetch(new URL("./engines/bridget-engine.wasm", import.meta.url));
  if (!response.ok) throw new Error("could not load BRIDGET Wasm engine (" + response.status + ")");
  return createWasmEngine(await response.arrayBuffer());
}
