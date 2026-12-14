import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { WIN } from "../web/bridget-ai.mjs";
import { OPENING_BOOK_ID, readBookPosition } from "../web/bridget-book.mjs";
import { BROWSER_MODEL_ID, modelOptions } from "../web/bridget-model.mjs";
import { makeRecord, replay } from "../web/bridget-records.mjs";
import { BLACK, canonicalPosition, inverseSymmetry, legalMoves, newGame, parseMove, playMove, transformMove, winningPlacement } from "../web/bridget-rules.mjs";
import { proveWinInTwo, solve, verifyWinInTwo } from "../web/bridget-solver.mjs";
import { createWasmEngine } from "../web/bridget-wasm.mjs";

const engine = await createWasmEngine(await readFile(new URL(process.argv[2], import.meta.url)));
const modelFile = new URL(`../web/models/${BROWSER_MODEL_ID}.json`, import.meta.url);
const evaluation = modelOptions(JSON.parse(await readFile(modelFile, "utf8")));
const book = JSON.parse(await readFile(new URL(`../web/books/${OPENING_BOOK_ID}.json`, import.meta.url), "utf8"));
const baseRecord = makeRecord();

function key(game) {
  return Buffer.from(canonicalPosition(game).key, "latin1").toString("hex");
}

function describe(game) {
  const outcome = game.outcome ? (game.outcome.winner === BLACK ? 1 : -Number(game.outcome.winner !== 0)) : null;
  return { key: key(game), ply: game.ply, turn: game.turn === BLACK ? 1 : -1, outcome };
}

function edge(game, move, symmetry, score = null, pv) {
  return { move: move.token, canonical: transformMove(move, symmetry).token,
    child: describe(playMove(game, move)), score,
    pv: pv?.map((step) => transformMove(step, symmetry).token) };
}

function resolveHints(game, moves, symmetry, hints) {
  const legal = new Set(moves);
  const resolved = new Map();
  for (const wanted of hints) {
    const stored = transformMove(parseMove(wanted.canonical), inverseSymmetry(symmetry));
    for (const move of new Set([stored, parseMove(wanted.move)])) {
      if (legal.has(move) && key(playMove(game, move)) === wanted.key) {
        resolved.set(wanted.key, move);
        break;
      }
    }
  }
  const missing = new Set(hints.filter((hint) => !resolved.has(hint.key)).map((hint) => hint.key));
  for (const move of legal) {
    if (!missing.size) break;
    const child = key(playMove(game, move));
    if (missing.delete(child)) resolved.set(child, move);
  }
  return hints.flatMap((hint) => resolved.has(hint.key) ? [resolved.get(hint.key)] : []);
}

function follow(game, wanted) {
  const symmetry = canonicalPosition(game).symmetry;
  const [move] = resolveHints(game, legalMoves(game), symmetry, [wanted]);
  if (!move) throw new Error("stored child is not a legal successor of " + key(game));
  return edge(game, move, symmetry);
}

function analyze(game, { millis, width, multipv, hints = [] }) {
  const start = performance.now();
  const state = describe(game);
  const moves = legalMoves(game);
  const { symmetry } = canonicalPosition(game);
  if (state.outcome !== null) throw new Error("cannot analyze a finished position");
  const distinct = game.ply === 0 || moves.length <= 64
    ? new Set(moves.map((move) => key(playMove(game, move)))).size : moves.length;
  const preferredMoves = resolveHints(game, moves, symmetry, hints);
  const result = engine.chooseMove(game, { ...evaluation, movetime: millis, width, multiPV: multipv,
    searchToDeadline: true, preferredMoves });
  const elapsed = Math.round(performance.now() - start);
  const lines = result.lines.length ? result.lines : [{ move: result.move, score: result.depth ? result.score : null }];
  const blackScore = (score) => Number.isFinite(score) ? score * state.turn : null;
  const edges = lines.map(({ move, score, pv }) => edge(game, move, symmetry, blackScore(score), pv));

  let lower = -1;
  let upper = 1;
  let proof = null;
  const winning = winningPlacement(game, moves);
  if (winning) {
    lower = upper = state.turn;
    proof = { method: "win-in-one", move: winning.token };
  } else if (result.score === WIN && game.ply >= 8) {
    const tactical = proveWinInTwo(game, { nodes: 50_000, movetime: 400 });
    if (tactical.certificate && verifyWinInTwo(game, tactical.certificate)) {
      lower = upper = state.turn;
      proof = { method: "win-in-two", certificate: tactical.certificate };
    }
  }
  if (!proof && game.ply >= 16 && moves.length <= 35) {
    const exact = solve(game, { nodes: 12_000, movetime: 150 });
    [lower, upper] = state.turn === 1 ? [exact.lower, exact.upper] : [-exact.upper, -exact.lower];
    if (lower !== -1 || upper !== 1) proof = { method: "exhaustive-minimax", nodes: exact.nodes, lower, upper };
  }
  return {
    ...state, distinct, elapsed, lower, upper, proof, edges, best: edges[0],
    priorHints: preferredMoves.length, priorSelected: lines.filter(({ move }) => preferredMoves.includes(move)).length,
    score: result.depth ? blackScore(result.score) : null, depth: result.depth, nodes: result.nodes,
  };
}

function bootstrap(count, historical) {
  let paths = [[]];
  let parents = new Set();
  for (let ply = 0; ply < 6 && paths.length < count; ply++) {
    const next = new Map();
    for (const path of paths) {
      const moves = path.map((step) => step.move);
      const { game } = replay({ ...baseRecord, moves });
      if (game.outcome) continue;
      const state = describe(game);
      parents.add(JSON.stringify(moves));
      const { symmetry } = canonicalPosition(game);
      const hints = game.ply === 0 ? resolveHints(game, legalMoves(game), symmetry, historical) : [];
      const choices = readBookPosition(book, game);
      const searched = engine.chooseMove(game, { ...evaluation, movetime: 150, width: 22,
        multiPV: 6, searchToDeadline: true, preferredMoves: hints });
      const candidates = [...hints, ...choices.map(({ move }) => move), ...searched.lines.map(({ move }) => move), searched.move];
      let branches = 0;
      for (const move of new Set(candidates)) {
        const step = edge(game, move, symmetry);
        if (step.child.outcome !== null || next.has(step.child.key)) continue;
        next.set(step.child.key, [...path, { parent: state, ...step }]);
        if (++branches === 4) break;
      }
    }
    if (!next.size) break;
    paths = [...next.values()];
  }
  // Sample across the whole layer to retain all early first-move families.
  const total = Math.min(paths.length, count);
  const selected = Array.from({ length: total }, (_, i) => paths[Math.floor(i * paths.length / total)]);
  const needed = new Set(selected.flatMap((path) => path.map((_, i) => JSON.stringify(path.slice(0, i).map((step) => step.move)))));
  parents = [...parents].filter((prefix) => needed.has(prefix)).map(JSON.parse);
  return { root: describe(newGame()), paths: selected, parents };
}

for await (const line of createInterface({ input: process.stdin })) {
  try {
    const command = JSON.parse(line);
    let result;
    if (command.bootstrap) result = bootstrap(command.bootstrap, command.hints ?? []);
    else {
      const { game, positions } = replay({ ...baseRecord, moves: command.moves });
      if (command.trace) result = positions.map(key);
      else if (command.wanted) result = follow(game, command.wanted);
      else if (command.millis !== undefined) result = analyze(game, command);
      else result = describe(game);
    }
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.stack }) + "\n");
  }
}
