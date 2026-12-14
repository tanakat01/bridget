import { mkdir, readFile, writeFile } from "node:fs/promises";
import { evaluate } from "../web/bridget-ai.mjs";
import {
  BOOK_MOVE_LIMIT, BOOK_PLIES, BOOK_SCORE_GAP, OPENING_BOOK_ID, bookPosition, bookPositionKey,
} from "../web/bridget-book.mjs";
import { BROWSER_MODEL_ID, modelOptions } from "../web/bridget-model.mjs";
import { PASS, RULES_ID, applyLegalMove, legalMoves, newGame, positionKey, transformMove } from "../web/bridget-rules.mjs";
import { WASM_SEARCH_LIMITS, createWasmEngine } from "../web/bridget-wasm.mjs";

const REPLY_DEPTH = 3;
const CANDIDATE_LIMIT = 48;
const model = JSON.parse(await readFile(new URL("../web/models/" + BROWSER_MODEL_ID + ".json", import.meta.url), "utf8"));
const evaluation = modelOptions(model);
if (evaluation.routeBias || evaluation.phaseWeights) throw new Error("model cannot be evaluated by the Wasm engine");
const engine = await createWasmEngine(await readFile(new URL("../web/engines/bridget-engine.wasm", import.meta.url)), () => 0);
const book = {
  id: OPENING_BOOK_ID,
  rules: RULES_ID,
  model: BROWSER_MODEL_ID,
  symmetric: true,
  plies: BOOK_PLIES,
  evaluationDepth: REPLY_DEPTH + 1,
  scoreGap: BOOK_SCORE_GAP,
  positions: {},
};

function candidates(game) {
  const principal = engine.chooseMove(game, { ...evaluation, ...WASM_SEARCH_LIMITS.standard }).move;
  const moves = legalMoves(game);
  if (!principal || moves[0] === PASS) return [];
  const unique = new Map();
  for (const move of moves) {
    const child = applyLegalMove(game, move);
    const key = positionKey(child, true);
    if (!unique.has(key) || move === principal) unique.set(key, { move, child });
  }
  const ranked = Array.from(unique.values(), (entry) => ({
    ...entry,
    estimate: entry.child.outcome ? Infinity : -evaluate(entry.child, evaluation.weights, evaluation.tempoWeights),
  }));
  ranked.sort((a, b) => Number(b.move === principal) - Number(a.move === principal)
    || b.estimate - a.estimate || a.move.id - b.move.id);

  const shortlist = game.ply === 0 ? ranked : ranked.slice(0, CANDIDATE_LIMIT);
  const scored = shortlist.map(({ move, child }) => {
    if (child.outcome) return { move, child, score: child.outcome.winner === game.turn ? 20_000 : 0 };
    const reply = engine.chooseMove(child, { ...evaluation, nodes: 0xffff_ffff, depth: REPLY_DEPTH });
    if (!Number.isFinite(reply.score) || (reply.depth !== REPLY_DEPTH && Math.abs(reply.score) !== 20_000)) {
      throw new Error("incomplete book search after " + move.token);
    }
    return { move, child, score: Number((-reply.score).toFixed(3)) };
  });
  scored.sort((a, b) => b.score - a.score || a.move.id - b.move.id);
  if (game.ply === 0) console.log("Best first moves:", scored.slice(0, 8).map(({ move, score }) => [move.token, score]));
  const best = scored[0].score;
  return scored.filter(({ score }) => score > -20_000 && best - score <= BOOK_SCORE_GAP).slice(0, BOOK_MOVE_LIMIT);
}

let positions = [newGame()];
for (let ply = 0; ply < BOOK_PLIES && positions.length; ply++) {
  const next = new Map();
  for (const game of positions) {
    const choices = candidates(game);
    if (!choices.length) continue;
    const { key, symmetry } = bookPosition(game);
    book.positions[key] = choices.map(({ move, score }) => [transformMove(move, symmetry).token, score]);
    if (ply + 1 < BOOK_PLIES) {
      for (const { child } of choices) {
        if (!child.outcome) next.set(bookPositionKey(child), child);
      }
    }
  }
  console.log("Ply %d: %d positions evaluated", ply + 1, positions.length);
  positions = [...next.values()];
}

const folder = new URL("../web/books/", import.meta.url);
await mkdir(folder, { recursive: true });
await writeFile(new URL(OPENING_BOOK_ID + ".json", folder), JSON.stringify(book, null, 2) + "\n");
