import { createHash } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { applyLegalMove, legalMoves, newGame, parseMove, positionKey } from "../web/bridget-rules.mjs";
import { solveDfpn } from "../web/bridget-dfpn.mjs";
import { solve } from "../web/bridget-solver.mjs";

const budgets = [
  { method: "minimax", nodes: 250_000, millis: 10_000 },
  { method: "dfpn", nodes: 500_000, millis: 12_000 },
  { method: "minimax", nodes: 1_000_000, millis: 35_000 },
  { method: "dfpn", nodes: 1_250_000, millis: 30_000 },
  { method: "minimax", nodes: 2_000_000, millis: 65_000 },
  { method: "dfpn", nodes: 1_750_000, millis: 55_000 },
  { method: "minimax", nodes: 3_000_000, millis: 110_000 },
  { method: "dfpn", nodes: 2_200_000, millis: 90_000 },
  { method: "minimax", nodes: 3_500_000, millis: 120_000 },
];

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  const temp = path + ".tmp";
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n");
  renameSync(temp, path);
}

function representatives() {
  const initial = newGame();
  const states = new Map();
  for (const move of legalMoves(initial)) {
    const key = positionKey(applyLegalMove(initial, move), true);
    if (!states.has(key)) states.set(key, { token: move.token, equivalents: 0 });
    states.get(key).equivalents++;
  }
  return [...states.values()];
}

function sourceDigest() {
  const hash = createHash("sha256");
  for (const path of ["../web/bridget-rules.mjs", "../web/bridget-solver.mjs", "../web/bridget-dfpn.mjs", "./openings.mjs"]) {
    hash.update(readFileSync(new URL(path, import.meta.url)));
  }
  return hash.digest("hex");
}

function startWorker() {
  const worker = new Worker(new URL(import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 950 } });
  return {
    worker,
    run(task) {
      return new Promise((resolveTask, rejectTask) => {
        function clear() {
          worker.off("message", message);
          worker.off("error", error);
          worker.off("exit", exited);
        }
        function message(response) {
          clear();
          if (response.error) rejectTask(new Error(response.error));
          else resolveTask(response);
        }
        function error(reason) {
          clear();
          rejectTask(reason);
        }
        function exited(code) {
          error(new Error("opening worker exited with code " + code));
        }
        worker.once("message", message);
        worker.once("error", error);
        worker.once("exit", exited);
        worker.postMessage(task);
      });
    },
  };
}

function positiveInteger(text, fallback, max) {
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > max) {
    throw new Error("expected integer from 1 to " + max);
  }
  return Number(text);
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    seconds: { type: "string" }, workers: { type: "string" },
  } });
  if (positionals.length !== 1) throw new Error("Usage: node research/openings.mjs run-dir [--seconds 15600 --workers 4]");
  const seconds = positiveInteger(values.seconds, 15_600, 86_400);
  const concurrency = positiveInteger(values.workers, Math.min(4, availableParallelism()), 16);
  const directory = resolve(positionals[0]);
  const resultsDir = join(directory, "openings");
  const lockPath = join(directory, "lock");
  const statusPath = join(directory, "status.json");
  mkdirSync(resultsDir, { recursive: true });
  const lock = openSync(lockPath, "wx");
  writeFileSync(lock, String(process.pid) + "\n");
  closeSync(lock);

  const started = Date.now();
  const deadline = started + seconds * 1000;
  const workers = [];
  let stop = false;
  process.on("SIGINT", () => { stop = true; });
  process.on("SIGTERM", () => { stop = true; });

  try {
    const manifestPath = join(directory, "manifest.json");
    const openings = representatives();
    const manifest = { format: "bridget-opening-study", version: 1, digest: sourceDigest(), openings, budgets };
    if (existsSync(manifestPath)) {
      if (JSON.stringify(readJson(manifestPath)) !== JSON.stringify(manifest)) {
        throw new Error("existing run uses different search code or parameters");
      }
    } else writeJson(manifestPath, manifest);

    const bounds = openings.map(() => ({ lower: -1, upper: 1, attempts: 0 }));
    const completed = new Set();
    let visited = 0;
    let busy = 0;
    function applyResult(result, fullBudget) {
      const prior = bounds[result.index];
      prior.lower = Math.max(prior.lower, result.lower);
      prior.upper = Math.min(prior.upper, result.upper);
      if (prior.upper < prior.lower) throw new Error("contradictory bounds for " + openings[result.index].token);
      visited += result.nodes;
      prior.attempts++;
      if (fullBudget) completed.add(result.tier + "-" + result.index);
    }
    for (const filename of readdirSync(resultsDir)) {
      const fullBudget = /^\d+-\d+\.json$/.test(filename);
      if (fullBudget || /^partial-\d+-\d+-\d+\.json$/.test(filename)) {
        applyResult(readJson(join(resultsDir, filename)), fullBudget);
      }
    }
    function blackBounds() {
      return {
        lower: Math.max(...bounds.map(({ upper }) => -upper)),
        upper: Math.max(...bounds.map(({ lower }) => -lower)),
      };
    }
    function saveStatus(state) {
      const black = blackBounds();
      const winningOpening = bounds.findIndex(({ upper }) => upper === -1);
      const status = {
        state, pid: process.pid, started: new Date(started), deadline: new Date(deadline), updated: new Date(),
        workers: concurrency, activeWorkers: busy, distinctOpenings: openings.length,
        testedOpenings: bounds.filter(({ attempts }) => attempts > 0).length,
        solvedOpenings: bounds.filter(({ lower, upper }) => lower === upper).length,
        completedAttempts: completed.size, nodes: visited, black,
        winningOpening: winningOpening === -1 ? null : openings[winningOpening].token,
      };
      writeJson(statusPath, status);
    }

    const tasks = budgets.flatMap((budget, tier) => openings.map(({ token }, index) => ({ ...budget, tier, index, token })));
    let cursor = 0;
    saveStatus("running");
    for (let index = 0; index < concurrency; index++) workers.push(startWorker());
    async function runQueue(slot) {
      while (!stop && Date.now() < deadline) {
        const black = blackBounds();
        if (black.lower === black.upper) return;
        const task = tasks[cursor++];
        if (!task) return;
        const key = task.tier + "-" + task.index;
        const current = bounds[task.index];
        if (completed.has(key) || current.lower === current.upper) continue;
        const millis = Math.min(task.millis, deadline - Date.now());
        if (millis <= 0) return;
        busy++;
        const result = await slot.run({ ...task, millis });
        busy--;
        const fullBudget = millis === task.millis || result.lower === result.upper;
        applyResult(result, fullBudget);
        if (fullBudget) {
          writeJson(join(resultsDir, key + ".json"), result);
        } else {
          writeJson(join(resultsDir, "partial-" + started + "-" + key + ".json"), result);
        }
        saveStatus("running");
      }
    }
    try {
      await Promise.all(workers.map(runQueue));
      saveStatus(stop ? "stopped" : Date.now() >= deadline ? "time-limit" : "finished");
    } catch (error) {
      stop = true;
      saveStatus("error");
      throw error;
    }
  } finally {
    await Promise.all(workers.map(({ worker }) => worker.terminate()));
    unlinkSync(lockPath);
  }
}

if (isMainThread) {
  try { await main(); }
  catch (error) { console.error(error); process.exitCode = 1; }
} else {
  parentPort.on("message", (task) => {
    try {
      const game = applyLegalMove(newGame(), parseMove(task.token));
      const search = task.method === "dfpn" ? solveDfpn : solve;
      const result = search(game, { nodes: task.nodes, movetime: task.millis });
      parentPort.postMessage({ ...task, ...result, nodeBudget: task.nodes });
    } catch (error) {
      parentPort.postMessage({ error: error.message });
    }
  });
}
