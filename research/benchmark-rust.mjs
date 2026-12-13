import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { WIN } from "../web/bridget-ai.mjs";
import { BROWSER_MODEL_ID, LEGACY_BROWSER_MODEL_ID, modelOptions } from "../web/bridget-model.mjs";
import { replay, runMatch } from "../web/bridget-records.mjs";
import { newGame } from "../web/bridget-rules.mjs";
import { WASM_SEARCH_LIMITS, createWasmEngine } from "../web/bridget-wasm.mjs";

const { values } = parseArgs({ options: {
  engine: { type: "string" }, baseline: { type: "string" }, rounds: { type: "string", default: "7" },
  only: { type: "string" }, depth: { type: "string", default: "7" }, nodes: { type: "string", default: "250000" },
  width: { type: "string", default: "22" }, millis: { type: "string" },
} });
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error("rounds must be a positive integer");

const selective = values.only === "selective";
const modelId = values.baseline && !selective ? LEGACY_BROWSER_MODEL_ID : BROWSER_MODEL_ID;
const model = JSON.parse(await readFile(new URL(`../web/models/${modelId}.json`, import.meta.url), "utf8"));
const options = { ...modelOptions(model), ...WASM_SEARCH_LIMITS.standard };
const paper = JSON.parse(await readFile(new URL("../web/games/paper.json", import.meta.url), "utf8"));
const positions = [newGame(), ...replay(paper).positions.filter(({ ply }) => [7, 12, 16].includes(ply))];
for (const seed of [8, 19, 140, 178, 815, 1234]) {
  const { positions: game } = replay(runMatch({ seed, randomRate: 1 }));
  positions.push(...game.filter(({ ply, outcome }) => !outcome && [2, 5, 8, 12, 16, 22, 26].includes(ply)));
}
const perftTwoPositions = positions.filter((_, index) => index % 4 === 0);

const workloads = {
  perft1(engine) {
    let nodes = 0;
    for (let repeat = 0; repeat < 300; repeat++) {
      for (const game of positions) nodes += engine.perft(game, 1);
    }
    return nodes;
  },
  perft2(engine) {
    return perftTwoPositions.map((game) => engine.perft(game, 2));
  },
  search(engine) {
    return positions.map((game) => {
      const { move, nodes, depth, score } = engine.chooseMove(game, options);
      return [move.id, nodes, depth, score];
    });
  },
};
const names = values.only ? [values.only] : Object.keys(workloads);
if (!selective && names.some((name) => !Object.hasOwn(workloads, name))) throw new Error("unknown workload");

const paths = { engine: values.engine ?? new URL("../web/engines/bridget-engine.wasm", import.meta.url) };
if (values.baseline) paths.baseline = values.baseline;
const engines = [];
for (const [name, path] of Object.entries(paths)) {
  const engine = await createWasmEngine(await readFile(path), values.millis ? undefined : () => 0);
  engines.push({ name, engine });
}

function compareSearch() {
  if (!values.baseline) throw new Error("selective benchmark requires --baseline WASM");
  const depth = Number(values.depth);
  const nodes = Number(values.nodes);
  const width = Number(values.width);
  const movetime = values.millis === undefined ? Infinity : Number(values.millis);
  const timed = Number.isFinite(movetime);
  if (![depth, nodes, width].every((n) => Number.isInteger(n) && n > 0)
    || depth > 28 || width > 512 || !(movetime > 0)) throw new Error("invalid search budget");
  const search = { ...options, depth, nodes, width, movetime, searchToDeadline: timed, statistics: true };
  const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);
  const timings = { engine: [], baseline: [] };
  const measurements = {};
  for (const { engine } of engines) engine.chooseMove(positions[0], { ...search, searchToDeadline: false, movetime: Infinity, depth: 3 });
  for (let round = 0; round < rounds; round++) {
    const order = round % 2 === 0 ? engines : engines.slice().reverse();
    for (const { name, engine } of order) {
      const cpu = process.cpuUsage();
      const start = performance.now();
      const results = positions.map((game) => engine.chooseMove(game, search));
      const { user, system } = process.cpuUsage(cpu);
      timings[name].push({ wallMs: performance.now() - start, cpuMs: (user + system) / 1000 });
      measurements[name] = results;
    }
  }
  const comparable = positions.flatMap((_, index) => (
    Object.values(measurements).every((rows) => rows[index].depth > 0 && Number.isFinite(rows[index].score)
      && Math.abs(rows[index].score) < WIN / 2)
      ? [index] : []
  ));
  const finished = timed ? [] : comparable.filter((index) =>
    Object.values(measurements).every((rows) => rows[index].depth === depth));
  const summaries = Object.fromEntries(Object.entries(measurements).map(([name, rows]) => {
    const statNames = Object.keys(rows.find((row) => row.statistics)?.statistics ?? {});
    return [name, { completed: rows.filter((row) => row.depth === depth).length,
      averageDepth: sum(comparable.map((index) => rows[index].depth)) / comparable.length,
      nodesAtSameDepth: sum(finished.map((index) => rows[index].nodes)),
      nodes: sum(rows.map((row) => row.nodes)),
      statistics: Object.fromEntries(statNames.map((key) => [key, sum(rows.map((row) => row.statistics?.[key] ?? 0))])),
    }];
  }));
  return { model: modelId, positions: positions.length, comparable: comparable.length, finished: finished.length,
    deeper: comparable.filter((index) => measurements.engine[index].depth > measurements.baseline[index].depth).length,
    shallower: comparable.filter((index) => measurements.engine[index].depth < measurements.baseline[index].depth).length,
    depth: timed ? undefined : depth, nodes: timed ? undefined : nodes, width, millis: timed ? movetime : undefined, summaries, timings };
}

function comparePerformance() {
  const results = {};
  for (const name of names) {
    const run = workloads[name];
    const reference = run(engines[0].engine);
    for (const { engine } of engines) assert.deepEqual(run(engine), reference);
    const timings = Object.fromEntries(engines.map(({ name: key }) => [key, []]));
    for (let round = 0; round < rounds; round++) {
      const order = round % 2 === 0 ? engines : engines.slice().reverse();
      for (const { name: key, engine } of order) {
        const start = performance.now();
        const result = run(engine);
        timings[key].push(performance.now() - start);
        assert.deepEqual(result, reference);
      }
    }
    const medianMs = Object.fromEntries(Object.entries(timings).map(([key, times]) => {
      const sorted = times.slice().sort((a, b) => a - b);
      const median = (sorted[Math.floor((rounds - 1) / 2)] + sorted[Math.floor(rounds / 2)]) / 2;
      return [key, median];
    }));
    const nodes = name === "search" ? reference.reduce((sum, item) => sum + item[1], 0)
      : name === "perft2" ? reference.reduce((sum, count) => sum + count, 0) : reference;
    results[name] = { nodes, medianMs, speedup: paths.baseline ? medianMs.baseline / medianMs.engine : undefined, timings };
  }
  return { positions: positions.length, perftTwoPositions: perftTwoPositions.length, options, rounds, results };
}

console.log(JSON.stringify(selective ? compareSearch() : comparePerformance(), null, 2));
