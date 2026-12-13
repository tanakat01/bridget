import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { BLACK, WHITE } from "../web/bridget-rules.mjs";
import { DEFAULT_WEIGHTS, ENGINE_VERSION, FEATURE_NAMES, features, fitWeights, seededRandom } from "../web/bridget-ai.mjs";
import { engineWins, randomOpening, replay, runMatch } from "../web/bridget-records.mjs";

const reference = Object.freeze({ width: 14, routeBias: 0 });

function writeJson(path, value) {
  const temp = path + ".tmp";
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n");
  renameSync(temp, path);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function numeric(text, fallback, max) {
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < 1 || value > max) throw new Error("expected an integer from 1 to " + max);
  return value;
}

function learn(directory) {
  const files = readdirSync(directory).filter((name) => /^\d+\.json$/.test(name))
    .sort((a, b) => Number.parseInt(a) - Number.parseInt(b)).slice(0, 800);
  if (!files.length) throw new Error("no training game files");
  const buckets = [[], [], []];
  for (const file of files) {
    const record = readJson(join(directory, file));
    const { game, positions } = replay(record);
    if (!game.outcome) throw new Error("incomplete training record " + file);
    const target = game.outcome.winner === BLACK ? 1 : game.outcome.winner === WHITE ? 0 : 0.5;
    for (const position of positions.slice(record.settings?.openingPlies ?? 0, -1)) {
      const placed = 28 - position.hands.reduce((total, count) => total + count, 0);
      buckets[placed <= 8 ? 0 : placed <= 17 ? 1 : 2].push({ features: features(position), target });
    }
  }
  const mix = (weights, fraction) => weights.map((weight, index) => (
    DEFAULT_WEIGHTS[index] + fraction * (weight - DEFAULT_WEIGHTS[index])
  ));
  const all = buckets.flat();
  const learned = fitWeights(all, { regularization: 0.3 });
  return {
    games: files, positions: buckets.map((bucket) => bucket.length),
    weights: mix(learned, 0.75),
    phaseWeights: buckets.map((bucket) => mix(bucket.length ? fitWeights(bucket, { regularization: 0.4 }) : learned, 0.75)),
  };
}

function initialCandidates(learned) {
  return [
    { width: 14, routeBias: 5 }, { width: 20, routeBias: 8 },
    { width: 9, routeBias: 7 }, { width: 24, routeBias: 0 },
    { width: 14, routeBias: 0, weights: learned.weights },
    { width: 14, routeBias: 0, phaseWeights: learned.phaseWeights },
    { width: 14, routeBias: 6, phaseWeights: learned.phaseWeights },
  ];
}

function candidatesFor(round, incumbent, learned) {
  if (round === 0) return initialCandidates(learned);
  const random = seededRandom(9081349 + round);
  const scale = Math.max(0.8, 2.2 / Math.sqrt(round));
  const variants = [
    { ...incumbent, width: Math.max(6, incumbent.width - 4) },
    { ...incumbent, width: Math.min(30, incumbent.width + 4) },
    { ...incumbent, routeBias: Math.max(0, incumbent.routeBias - 3) },
    { ...incumbent, routeBias: Math.min(20, incumbent.routeBias + 3) },
  ];
  while (variants.length < 8) {
    const intensity = [3, 1.1, 2, 0.8, 1, 1.8];
    const adjust = (weights) => weights.map((weight, index) => (
      Math.max(index === 0 ? 10 : -8, weight + (random() * 2 - 1) * intensity[index] * scale)
    ));
    if (variants.length % 2 === 0) {
      variants.push({ ...incumbent, phaseWeights: (incumbent.phaseWeights ?? learned.phaseWeights).map(adjust) });
    } else {
      const { phaseWeights, ...global } = incumbent;
      variants.push({ ...global, weights: adjust(incumbent.weights ?? learned.weights) });
    }
  }
  const existing = new Set([JSON.stringify(incumbent)]);
  return variants.filter((candidate) => {
    const key = JSON.stringify(candidate);
    if (existing.has(key)) return false;
    existing.add(key);
    return true;
  });
}

function summary(pairs, seed) {
  const counts = { wins: 0, draws: 0, losses: 0 };
  for (const pair of pairs) {
    for (const score of pair.scores) counts[score === 1 ? "wins" : score === 0 ? "losses" : "draws"]++;
  }
  const means = pairs.map(({ scores }) => (scores[0] + scores[1]) / 2);
  const random = seededRandom(seed ^ 0x34b31);
  const samples = [];
  if (means.length >= 2) {
    for (let trial = 0; trial < 2000; trial++) {
      let total = 0;
      for (let index = 0; index < means.length; index++) total += means[Math.floor(random() * means.length)];
      samples.push(total / means.length);
    }
    samples.sort((a, b) => a - b);
  }
  return {
    pairs: pairs.length, ...counts,
    score: means.length ? means.reduce((a, b) => a + b, 0) / means.length : null,
    interval95: samples.length ? [samples[50], samples[1949]] : null,
  };
}

function evaluatePair(seed, candidate, incumbent, budget) {
  const opening = randomOpening(seed, seed % 2 === 0 ? 2 : 4);
  const rival = { ...budget, ...incumbent };
  const challenger = { ...budget, ...candidate };
  const black = () => runMatch({ seed, opening, black: challenger, white: rival });
  const white = () => runMatch({ seed, opening, black: rival, white: challenger });
  if (seed % 2) {
    const playedWhite = white();
    return [engineWins(black(), BLACK), engineWins(playedWhite, WHITE)];
  }
  return [engineWins(black(), BLACK), engineWins(white(), WHITE)];
}

function workerRequest(worker, task) {
  return new Promise((resolveTask, rejectTask) => {
    function cleanup() {
      worker.off("message", message);
      worker.off("error", failure);
      worker.off("exit", exited);
    }
    function message(response) {
      cleanup();
      if (response.error) rejectTask(new Error(response.error));
      else resolveTask(response.rows);
    }
    function failure(error) { cleanup(); rejectTask(error); }
    function exited(code) { failure(new Error("worker exited: " + code)); }
    worker.once("message", message);
    worker.once("error", failure);
    worker.once("exit", exited);
    worker.postMessage(task);
  });
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    seconds: { type: "string" }, workers: { type: "string" }, smoke: { type: "boolean" },
  } });
  if (positionals.length !== 2) throw new Error("Usage: node research/improve.mjs output-dir training-games [--seconds 36000 --workers 6]");
  const output = resolve(positionals[0]);
  const training = resolve(positionals[1]);
  const seconds = numeric(values.seconds, 36_000, 86_400);
  const count = numeric(values.workers, 6, 16);
  const started = Date.now();
  const deadline = started + seconds * 1000;
  const selectionDeadline = deadline - Math.min(1_800_000, seconds * 230);
  const profile = values.smoke ? {
    screenPairs: 2, selectPairs: 3, holdoutNodes: 3, holdoutTime: 3,
    screen: { nodes: 22, depth: 2 }, select: { nodes: 30, depth: 3 }, timed: { nodes: Infinity, movetime: 10, depth: 4 },
  } : {
    screenPairs: 24, selectPairs: 80, holdoutNodes: 240, holdoutTime: 160,
    screen: { nodes: 180, depth: 4 }, select: { nodes: 450, depth: 5 }, timed: { nodes: Infinity, movetime: 140, depth: 6 },
  };
  mkdirSync(output, { recursive: true });
  const lock = openSync(join(output, "campaign.lock"), "wx");
  writeFileSync(lock, String(process.pid) + "\n");
  closeSync(lock);
  const workers = [];
  let stop = false;
  process.once("SIGINT", () => { stop = true; });
  process.once("SIGTERM", () => { stop = true; });
  const status = {
    state: "training", pid: process.pid, workers: count, started: new Date(started), deadline: new Date(deadline),
    completedPairs: 0, completedRounds: 0, promotions: 0, incumbent: reference,
  };
  const saveStatus = () => writeJson(join(output, "status.json"), { ...status, updated: new Date() });
  try {
    openSyncForManifest(join(output, "campaign.json"), {
      format: "bridget-improvement-campaign", version: 1, engineVersion: ENGINE_VERSION,
      features: FEATURE_NAMES, reference, profile: { ...profile, timed: { ...profile.timed, nodes: "unlimited" } },
      training, started: status.started, deadline: status.deadline,
    });
    saveStatus();
    const learned = learn(training);
    writeJson(join(output, "learned.json"), learned);
    for (let index = 0; index < count; index++) workers.push(new Worker(new URL(import.meta.url)));

    async function stage(name, candidates, incumbent, seed, pairs, budget, until) {
      const rows = candidates.map(() => []);
      const tasks = [];
      for (let first = 0; first < pairs; first += 4) {
        for (const [index, candidate] of candidates.entries()) {
          tasks.push({ index, candidate, incumbent, budget, until, first, seed, size: Math.min(4, pairs - first) });
        }
      }
      const filename = join(output, name + ".json");
      let cursor = 0;
      const stageResults = () => candidates.map((candidate, index) => ({
        candidate, ...summary(rows[index], seed), results: rows[index].slice().sort((a, b) => a.seed - b.seed),
      }));
      status.state = name;
      saveStatus();
      await Promise.all(workers.map(async (worker) => {
        while (!stop && Date.now() < until && cursor < tasks.length) {
          const task = tasks[cursor++];
          const result = await workerRequest(worker, task);
          rows[task.index].push(...result);
          status.completedPairs += result.length;
          writeJson(filename, { incumbent, seed, pairs, results: candidates.map((candidate, index) => ({ candidate, rows: rows[index] })) });
          saveStatus();
        }
      }));
      const results = stageResults();
      writeJson(filename, { incumbent, seed, pairs, results });
      return results;
    }

    let incumbent = reference;
    let bestComplete;
    for (let round = 0; !stop && Date.now() < selectionDeadline; round++) {
      const candidates = candidatesFor(round, incumbent, learned);
      const seed = 50_000_000 + 10_000 * round;
      const screen = await stage("round-" + round + "-screen", candidates, incumbent, seed,
        profile.screenPairs, profile.screen, selectionDeadline);
      const top = screen.filter((test) => test.pairs === profile.screenPairs).sort((a, b) => b.score - a.score).slice(0, 2);
      if (!top.length || stop || Date.now() >= selectionDeadline) break;
      const selected = await stage("round-" + round + "-select", top.map(({ candidate }) => candidate), incumbent,
        seed + 1000, profile.selectPairs, profile.select, selectionDeadline);
      const best = selected.filter((test) => test.pairs === profile.selectPairs).sort((a, b) => b.score - a.score)[0];
      if (!best) break;
      bestComplete = best.candidate;
      status.completedRounds++;
      if (best.score > 0.54) {
        incumbent = best.candidate;
        status.incumbent = incumbent;
        status.promotions++;
      }
      writeJson(join(output, "selected.json"), { round, incumbent, best });
    }
    const finalist = status.promotions ? incumbent : bestComplete;
    if (finalist && !stop) {
      const model = { format: "bridget-search-model", version: 1, features: FEATURE_NAMES, search: finalist };
      writeJson(join(output, "candidate.json"), model);
      const fixed = await stage("holdout-nodes", [finalist], reference, 3_546_000_000,
        profile.holdoutNodes, profile.select, Math.min(deadline, Date.now() + (deadline - Date.now()) * 0.55));
      const timed = await stage("holdout-time", [finalist], reference, 3_547_000_000,
        profile.holdoutTime, profile.timed, deadline);
      const passed = fixed[0].pairs === profile.holdoutNodes && timed[0].pairs === profile.holdoutTime
        && fixed[0].interval95?.[0] > 0.5 && timed[0].interval95?.[0] > 0.5;
      writeJson(join(output, "recommendation.json"), { candidate: finalist, adopt: passed, fixed: fixed[0], timed: timed[0] });
      if (passed) writeJson(join(output, "model.json"), model);
    }
    status.state = stop ? "stopped" : "finished";
    saveStatus();
  } catch (error) {
    status.state = "error";
    status.error = error.message;
    saveStatus();
    throw error;
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    unlinkSync(join(output, "campaign.lock"));
  }
}

function openSyncForManifest(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
}

if (isMainThread) {
  try { await main(); }
  catch (error) { console.error(error); process.exitCode = 1; }
} else {
  parentPort.on("message", (task) => {
    try {
      const rows = [];
      for (let index = 0; index < task.size && Date.now() < task.until; index++) {
        const seed = task.seed + task.first + index;
        rows.push({ seed, scores: evaluatePair(seed, task.candidate, task.incumbent, task.budget) });
      }
      parentPort.postMessage({ rows });
    } catch (error) {
      parentPort.postMessage({ error: error.message });
    }
  });
}
