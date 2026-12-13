import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { TEMPO_FEATURE_NAMES, WIN, seededRandom, tempoFeatures } from "../web/bridget-ai.mjs";
import { modelOptions } from "../web/bridget-model.mjs";
import { makeRecord, randomOpening, replay } from "../web/bridget-records.mjs";
import { BLACK, WHITE, newGame, playMove, positionKey } from "../web/bridget-rules.mjs";
import { createWasmEngine } from "../web/bridget-wasm.mjs";

const ROOT = new URL("../", import.meta.url);
const baselineFile = new URL("web/models/improvement-20261211.json", ROOT);
const baselineModel = JSON.parse(await readFile(baselineFile, "utf8"));
const baseline = modelOptions(baselineModel);
const record = makeRecord();
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function shuffle(values, seed) {
  const random = seededRandom(seed);
  for (let index = values.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [values[index], values[swap]] = [values[swap], values[index]];
  }
  return values;
}

async function samplePositions(archive, count, seed) {
  const files = shuffle((await readdir(archive)).filter((file) => file.endsWith(".json")).sort(), seed);
  const random = seededRandom(seed ^ 0xab02);
  const keys = new Set();
  const samples = [];
  for (const file of files) {
    const saved = JSON.parse(await readFile(join(archive, file), "utf8"));
    const { positions, moves } = replay(saved);
    const start = [2, 5, 9][samples.length % 3];
    const ply = start + Math.floor(random() * 4);
    if (ply + 5 >= positions.length || positions[ply].outcome) continue;
    const key = positionKey(positions[ply], true);
    if (keys.has(key)) continue;
    keys.add(key);
    samples.push({ moves: moves.slice(0, ply + 5).map((move) => move.token), ply });
    if (samples.length === count) return samples;
  }
  throw new Error(`only ${samples.length} usable positions in ${archive}`);
}

function scorePair(engine, game, options, depth) {
  const search = (limit) => engine.chooseMove(game, { ...options, depth: limit });
  const even = search(depth);
  const odd = search(depth + 1);
  if (even.depth !== depth || odd.depth !== depth + 1 || ![even, odd].every((result) =>
    Number.isFinite(result.score) && Math.abs(result.score) < WIN / 2)) return null;
  return odd.score - even.score;
}

function calibrate(engine, items, { depth, nodes, width, candidate, context = false }) {
  const options = { ...baseline, ...candidate, nodes, width };
  return items.map(({ moves, ply }) => {
    const { positions } = replay({ ...record, moves });
    const game = positions[ply];
    const gap = scorePair(engine, game, options, depth);
    if (!context) return { gap };
    // Past searches provide the target. The recorded game approximates the phase and
    // bridge context at the corresponding leaf positions for fitting the interactions.
    const a = tempoFeatures(positions[ply + depth]);
    const b = tempoFeatures(positions[ply + depth + 1]);
    return { gap, context: a.map((value, index) => (value + b[index]) / 2) };
  });
}

function fit(rows) {
  const examples = rows.filter(({ gap }) => gap !== null);
  if (!examples.length) throw new Error("no completed non-decisive depth pairs");
  const sorted = examples.map(({ gap }) => gap / 2).sort((a, b) => a - b);
  const intercept = sorted[Math.floor(sorted.length / 2)];
  const coefficients = [intercept, 0, 0, 0];
  for (let epoch = 0; epoch < 550; epoch++) {
    const gradient = [0, 0, 0, 0];
    for (const { context, gap } of examples) {
      const predict = context.reduce((sum, value, index) => sum + value * coefficients[index], 0);
      const residual = Math.max(-28, Math.min(28, gap / 2 - predict));
      for (let index = 0; index < gradient.length; index++) gradient[index] += residual * context[index];
    }
    for (let index = 0; index < coefficients.length; index++) {
      coefficients[index] += 0.5 * (gradient[index] / examples.length - (index ? 0.027 * coefficients[index] : 0));
    }
  }
  return coefficients.map((weight) => Math.round(weight * 1000) / 1000);
}

function firstMoves(engine, seed, index) {
  if (index % 4 === 0) return randomOpening(seed, 2 + (index % 3));
  const random = seededRandom(seed);
  let game = newGame();
  const moves = [];
  const count = 2 + (index % 5);
  for (let ply = 0; ply < count && !game.outcome; ply++) {
    const result = engine.chooseMove(game, { ...baseline, width: 22, book: true, movetime: 3200 });
    const choices = result.lines.length ? result.lines : [{ move: result.move }];
    const chosen = choices[Math.floor(random() * choices.length)].move;
    moves.push(chosen);
    game = playMove(game, chosen);
  }
  return moves;
}

function match(engine, items, { candidate, referenceModel, referenceEngine, nodes, depth, width, millis, openings }) {
  const budget = { nodes, depth, width, movetime: millis ?? Infinity };
  const reference = { ...referenceModel, ...budget };
  const contender = { ...candidate, ...budget };
  return items.map(({ seed, index }) => {
    const opening = firstMoves(openings, seed, index).reduce((game, move) => playMove(game, move), newGame());
    return [BLACK, WHITE].map((color) => {
      let game = opening;
      while (!game.outcome) {
        const { move } = game.turn === color ? engine.chooseMove(game, contender) : referenceEngine.chooseMove(game, reference);
        game = playMove(game, move);
      }
      return game.outcome.winner === color ? 1 : game.outcome.winner ? 0 : 0.5;
    });
  });
}

function pairedReport(rows) {
  const scores = rows.flat();
  const paired = rows.map(mean);
  const random = seededRandom(29127219);
  const bootstrap = Array.from({ length: 4000 }, () => mean(paired.map(() => paired[Math.floor(random() * paired.length)])))
    .sort((a, b) => a - b);
  return { wins: scores.filter((n) => n === 1).length, losses: scores.filter((n) => n === 0).length,
    draws: scores.filter((n) => n === 0.5).length, score: mean(scores), paired95: [bootstrap[100], bootstrap[3899]] };
}

function reportGaps(...measurements) {
  const indices = measurements[0].flatMap((_, index) => measurements.every((rows) => rows[index].gap !== null) ? [index] : []);
  return { matched: indices.length, models: measurements.map((rows) => {
    const gaps = indices.map((index) => rows[index].gap);
    return { completed: rows.filter(({ gap }) => gap !== null).length,
      signed: mean(gaps), absolute: mean(gaps.map(Math.abs)), rms: Math.sqrt(mean(gaps.map((value) => value ** 2))) };
  }) };
}

async function parallel(jobs, items, params, workers) {
  const results = await Promise.all(Array.from({ length: workers }, (_, slot) => new Promise((resolve, reject) => {
    const assigned = items.flatMap((item, index) => index % workers === slot ? [[index, item]] : []);
    const worker = new Worker(new URL(import.meta.url), { workerData: { jobs, assigned, params } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => { if (code) reject(new Error(`study worker exited with code ${code}`)); });
  })));
  return results.flat().sort((a, b) => a[0] - b[0]).map(([, result]) => result);
}

if (!isMainThread) {
  const { jobs, assigned, params } = workerData;
  const bytes = await readFile(params.enginePath ?? new URL("web/engines/bridget-engine.wasm", ROOT));
  const engine = await createWasmEngine(bytes);
  let ticks = 0;
  if (jobs === "match") {
    const referenceBytes = params.referencePath ? await readFile(params.referencePath) : bytes;
    params.referenceEngine = params.referencePath ? await createWasmEngine(referenceBytes) : engine;
    params.openings = await createWasmEngine(referenceBytes, () => ticks++);
  }
  const analyze = jobs === "match" ? match : calibrate;
  const result = analyze(engine, assigned.map(([, item]) => item), params);
  parentPort.postMessage(assigned.map(([index], offset) => [index, result[offset]]));
} else {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    archive: { type: "string" }, out: { type: "string" }, candidate: { type: "string" },
    workers: { type: "string", default: "4" }, samples: { type: "string", default: "240" },
    pairs: { type: "string", default: "100" }, seed: { type: "string", default: "17201281" },
    nodes: { type: "string", default: "3600" }, depth: { type: "string", default: "6" }, millis: { type: "string" },
    width: { type: "string", default: String(baseline.width) }, skip: { type: "string", default: "0" },
    "interaction-scale": { type: "string", default: "1" },
    "reference-engine": { type: "string" }, "reference-model": { type: "string" },
    engine: { type: "string" },
  } });
  const workers = Number(values.workers);
  const seed = Number(values.seed);
  const width = Number(values.width);
  const enginePath = values.engine && resolve(values.engine);
  if (!Number.isInteger(workers) || workers < 1 || workers > 32 || !Number.isInteger(seed)
    || !Number.isInteger(width) || width < 1 || width > 512) throw new Error("invalid workers, seed, or search width");
  const start = performance.now();
  if (positionals[0] === "fit" && values.archive && values.out) {
    const count = Number(values.samples);
    const scale = Number(values["interaction-scale"]);
    if (!Number.isInteger(count) || count < 24) throw new Error("invalid sample count");
    if (!(scale >= 0 && scale <= 1)) throw new Error("invalid interaction scale");
    const directory = resolve(values.out);
    await mkdir(directory, { recursive: true });
    const samples = await samplePositions(values.archive, count * 2, seed);
    const controls = { depth: 4, nodes: 160000, width, enginePath, context: true };
    const training = await parallel("parity", samples.slice(0, count), controls, workers);
    const weights = fit(training).map((weight, index) => index ? Number((weight * scale).toFixed(3)) : weight);
    const model = { ...baselineModel, tempoFeatures: TEMPO_FEATURE_NAMES,
      search: { ...baselineModel.search, tempoWeights: weights } };
    await writeFile(join(directory, "candidate.json"), JSON.stringify(model, null, 2) + "\n");
    const holdout = samples.slice(count);
    const old = await parallel("parity", holdout, controls, workers);
    const updated = await parallel("parity", holdout, { ...controls, candidate: modelOptions(model) }, workers);
    const report = { seed, training: training.filter(({ gap }) => gap !== null).length, holdout: count, depth: [4, 5], width, scale,
      weights, ...reportGaps(old, updated), elapsed: (performance.now() - start) / 1000 };
    await writeFile(join(directory, "parity.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
  } else if (positionals[0] === "parity" && values.archive && values.candidate) {
    const count = Number(values.samples);
    const skip = Number(values.skip);
    const depth = Number(values.depth);
    const nodes = Number(values.nodes);
    if (![count, depth, nodes].every((n) => Number.isInteger(n) && n > 0) || depth % 2 || depth > 26
      || !Number.isInteger(skip) || skip < 0) {
      throw new Error("invalid sample count or budget; the starting depth must be even");
    }
    const candidate = modelOptions(JSON.parse(await readFile(values.candidate, "utf8")));
    const samples = (await samplePositions(values.archive, skip + count, seed)).slice(skip);
    const controls = { depth, nodes, width, enginePath };
    const old = await parallel("parity", samples, controls, workers);
    const updated = await parallel("parity", samples, { ...controls, candidate }, workers);
    const result = { seed, skip, samples: count, nodes, width, depth: [depth, depth + 1], ...reportGaps(old, updated),
      elapsed: (performance.now() - start) / 1000 };
    console.log(JSON.stringify(result, null, 2));
  } else if (positionals[0] === "match" && values.candidate) {
    const pairs = Number(values.pairs);
    const nodes = Number(values.nodes);
    const depth = Number(values.depth);
    const millis = values.millis === undefined ? undefined : Number(values.millis);
    if (![pairs, nodes, depth].every((n) => Number.isInteger(n) && n > 0)
      || (millis !== undefined && !(millis > 0))) throw new Error("invalid match budget");
    const candidate = modelOptions(JSON.parse(await readFile(values.candidate, "utf8")));
    const referencePath = values["reference-engine"] && resolve(values["reference-engine"]);
    const referenceModel = values["reference-model"]
      ? modelOptions(JSON.parse(await readFile(values["reference-model"], "utf8"))) : baseline;
    const openings = Array.from({ length: pairs }, (_, index) => ({ seed: (seed + index) >>> 0, index }));
    const rows = await parallel("match", openings, { candidate, referenceModel, referencePath, enginePath, nodes, depth, width, millis }, workers);
    const result = { seed, pairs, nodes, width, depth, millis, ...pairedReport(rows), elapsed: (performance.now() - start) / 1000 };
    console.log(JSON.stringify(result, null, 2));
  } else {
    throw new Error("Use fit --archive DIR --out DIR, parity --archive DIR --candidate MODEL, or match --candidate MODEL");
  }
}
