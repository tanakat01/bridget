import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { chooseMove, SEARCH_LEVELS, seededRandom } from "../web/bridget-ai.mjs";
import { BROWSER_MODEL_ID, modelOptions } from "../web/bridget-model.mjs";
import { randomOpening } from "../web/bridget-records.mjs";
import { BLACK, WHITE, newGame, playMove } from "../web/bridget-rules.mjs";
import { createWasmEngine, WASM_SEARCH_LIMITS } from "../web/bridget-wasm.mjs";

function integer(text, fallback, min, max) {
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) throw new Error("invalid number " + text);
  return Number(text);
}

function summarize(rows, seed) {
  const scores = rows.flatMap((row) => row.scores);
  const points = scores.reduce((sum, score) => sum + score, 0);
  const paired = rows.map(({ scores: [a, b] }) => (a + b) / 2);
  const random = seededRandom(seed ^ 0x8bc3);
  const bootstrap = Array.from({ length: 2000 }, () => {
    let sum = 0;
    for (const _ of paired) sum += paired[Math.floor(random() * paired.length)];
    return sum / paired.length;
  }).sort((a, b) => a - b);
  const timings = {};
  for (const kind of ["wasm", "javascript"]) {
    const combined = rows.flatMap((row) => row[kind]);
    timings[kind] = {
      averageMoveMs: combined.reduce((sum, item) => sum + item.ms, 0) / combined.length,
      averageDepth: combined.reduce((sum, item) => sum + item.depth, 0) / combined.length,
      averageNodes: combined.reduce((sum, item) => sum + item.nodes, 0) / combined.length,
    };
  }
  return {
    wins: scores.filter((score) => score === 1).length,
    draws: scores.filter((score) => score === 0.5).length,
    losses: scores.filter((score) => score === 0).length,
    score: points / scores.length,
    paired95: [bootstrap[50], bootstrap[1949]],
    timings,
  };
}

async function benchmark({ pairs, seed, millis, slot, workers }) {
  const engine = await createWasmEngine(await readFile(new URL("../web/engines/bridget-engine.wasm", import.meta.url)));
  const model = modelOptions(JSON.parse(await readFile(new URL("../web/models/" + BROWSER_MODEL_ID + ".json", import.meta.url), "utf8")));
  const baseline = { ...SEARCH_LEVELS.standard, ...model, movetime: millis };
  const expanded = { ...baseline, ...WASM_SEARCH_LIMITS.standard };
  const rows = [];
  for (let index = slot; index < pairs; index += workers) {
    const row = { scores: [], wasm: [], javascript: [] };
    const opening = randomOpening((seed + index) >>> 0, index % 2 === 0 ? 2 : 4);
    for (const color of index % 2 === 0 ? [BLACK, WHITE] : [WHITE, BLACK]) {
      let game = newGame();
      for (const move of opening) game = playMove(game, move);
      while (!game.outcome) {
        const useWasm = game.turn === color;
        const start = performance.now();
        const result = useWasm ? engine.chooseMove(game, expanded) : chooseMove(game, baseline);
        row[useWasm ? "wasm" : "javascript"].push({
          ms: performance.now() - start, depth: result.depth, nodes: result.nodes,
        });
        game = playMove(game, result.move);
      }
      row.scores.push(game.outcome.winner === 0 ? 0.5 : game.outcome.winner === color ? 1 : 0);
    }
    rows.push(row);
  }
  return rows;
}

if (isMainThread) {
  const { values } = parseArgs({ options: {
    pairs: { type: "string" }, seed: { type: "string" }, millis: { type: "string" }, workers: { type: "string" },
  } });
  const pairs = integer(values.pairs, 64, 2, 10_000);
  const seed = integer(values.seed, 10_640_000, 0, 0xffff_ffff);
  const millis = integer(values.millis, 140, 1, 10_000);
  const workers = Math.min(pairs, integer(values.workers, Math.min(6, availableParallelism()), 1, 16));
  const start = performance.now();
  const results = await Promise.all(Array.from({ length: workers }, (_, slot) => (
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { pairs, seed, millis, slot, workers } });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => { if (code !== 0) reject(new Error("benchmark worker exited " + code)); });
    })
  )));
  console.log(JSON.stringify({ pairs, seed, millis, workers, elapsedSeconds: (performance.now() - start) / 1000,
    javascript: { nodes: SEARCH_LEVELS.standard.nodes, depth: SEARCH_LEVELS.standard.depth },
    wasm: WASM_SEARCH_LIMITS.standard, ...summarize(results.flat(), seed) }, null, 2));
} else {
  parentPort.postMessage(await benchmark(workerData));
}
