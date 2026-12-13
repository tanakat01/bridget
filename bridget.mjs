#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { BLACK, WHITE, newGame, perft } from "./web/bridget-rules.mjs";
import { DEFAULT_WEIGHTS, ENGINE_VERSION, FEATURE_NAMES, features, fitWeights, seededRandom } from "./web/bridget-ai.mjs";
import { modelOptions } from "./web/bridget-model.mjs";
import { engineWins, randomOpening, replay, runMatch } from "./web/bridget-records.mjs";
import { proveWinInTwo, solve, verifyWinInTwo } from "./web/bridget-solver.mjs";
import { solveDfpn } from "./web/bridget-dfpn.mjs";
import { createProtocol } from "./web/bridget-protocol.mjs";

const usage = "Usage\n"
  + "  node bridget.mjs perft [depth]\n"
  + "  node bridget.mjs gtp\n"
  + "  node bridget.mjs match [--seed N --opening N --nodes N --depth N --width N --out game.json]\n"
  + "                     [--black-model model.json --white-model model.json]\n"
  + "  node bridget.mjs verify game.json\n"
  + "  node bridget.mjs solve [game.json [ply]] [--method minimax|dfpn --nodes N --millis N]\n"
  + "  node bridget.mjs mate game.json [ply] [--nodes N --millis N --out proof.json]\n"
  + "  node bridget.mjs verify-proof game.json proof.json [ply]\n"
  + "  node bridget.mjs train [--games N --seed N --opening N --nodes N --depth N --width N]\n"
  + "                         [--archive directory --out model.json]\n"
  + "  node bridget.mjs bench model.json [--pairs N --seed N --opening N --nodes N --depth N --width N]";

function parseOptions(args, allowed = []) {
  const positional = [];
  const flags = new Map();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (!allowed.includes(name) || flags.has(name)) throw new Error("unknown or duplicate option " + arg);
    const value = args[++index];
    if (value === undefined || value.startsWith("--")) throw new Error("missing value for " + arg);
    flags.set(name, value);
  }
  return { positional, flags };
}

function integer(value, fallback, label, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(label + " must be an integer between " + min + " and " + max);
  }
  return number;
}

function requireArgs(args, min, max = min) {
  if (args.length < min || args.length > max) throw new Error("unexpected number of arguments\n" + usage);
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function outputJson(value, file) {
  const json = JSON.stringify(value, null, 2) + "\n";
  if (file) await writeFile(file, json, { flag: "wx" });
  else process.stdout.write(json);
}

async function trainingRecord(archive, gameSeed, opening, engine) {
  const randomRate = 0.08;
  const play = () => runMatch({ opening, seed: gameSeed, black: engine, white: engine, randomRate });
  if (!archive) return play();

  const file = join(archive, gameSeed + ".json");
  async function readCached() {
    const cached = await readJson(file);
    const settings = cached.settings;
    const sameEngine = (config) => Object.entries(engine).every(([key, value]) => config?.[key] === value);
    if (cached.seed !== gameSeed || settings?.engineVersion !== ENGINE_VERSION || settings.randomRate !== randomRate
      || settings.openingPlies !== opening.length || !opening.every((move, index) => cached.moves?.[index] === move.token)
      || !sameEngine(settings.black) || !sameEngine(settings.white)) {
      throw new Error("archived game uses different training settings: " + file);
    }
    return cached;
  }

  try { return await readCached(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }

  const record = play();
  const temp = join(archive, "." + gameSeed + "-" + randomUUID() + ".tmp");
  await outputJson(record, temp);
  try {
    await link(temp, file);
    return record;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return await readCached();
  } finally {
    await unlink(temp);
  }
}

function engineOptions(flags, defaults) {
  return {
    nodes: integer(flags.get("nodes"), defaults.nodes, "nodes"),
    depth: integer(flags.get("depth"), defaults.depth, "depth", 1, 56),
    width: integer(flags.get("width"), defaults.width, "width", 1, 512),
  };
}

function pairInterval(scores, seed) {
  if (scores.length < 2) return null;
  const random = seededRandom(seed);
  const samples = [];
  for (let sample = 0; sample < 2000; sample++) {
    let sum = 0;
    for (let index = 0; index < scores.length; index++) sum += scores[Math.floor(random() * scores.length)];
    samples.push(sum / scores.length);
  }
  samples.sort((a, b) => a - b);
  return [samples[50], samples[1949]];
}

const common = ["seed", "opening", "nodes", "depth", "width"];

async function main([command, ...args]) {
  switch (command) {
    case "help":
    case "--help":
    case undefined:
      process.stdout.write(usage + "\n");
      break;
    case "perft": {
      requireArgs(args, 0, 1);
      const depth = integer(args[0], 2, "depth", 0, 3);
      console.log(perft(newGame(), depth));
      break;
    }
    case "gtp": {
      requireArgs(args, 0);
      const protocol = createProtocol();
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of input) {
        const { output, quit } = protocol(line);
        if (output) process.stdout.write(output);
        if (quit) {
          input.close();
          break;
        }
      }
      break;
    }
    case "match": {
      const { flags, positional } = parseOptions(args, [...common, "out", "black-model", "white-model"]);
      requireArgs(positional, 0);
      const engine = engineOptions(flags, { nodes: 450, depth: 5, width: 14 });
      const seed = integer(flags.get("seed"), 1, "seed", 0, 0xffffffff);
      const opening = randomOpening(seed, integer(flags.get("opening"), 0, "opening", 0, 6));
      const [black, white] = await Promise.all(["black", "white"].map(async (color) => {
        const model = flags.get(color + "-model");
        return model ? { ...engine, ...modelOptions(await readJson(model)) } : engine;
      }));
      const players = {
        black: flags.has("black-model") ? "BRIDGET Model" : "BRIDGET Reference",
        white: flags.has("white-model") ? "BRIDGET Model" : "BRIDGET Reference",
      };
      await outputJson(runMatch({ opening, seed, black, white, players }), flags.get("out"));
      break;
    }
    case "verify": {
      requireArgs(args, 1);
      const { game } = replay(await readJson(args[0]));
      await outputJson({ legal: true, plies: game.ply, outcome: game.outcome });
      break;
    }
    case "solve": {
      const { flags, positional } = parseOptions(args, ["method", "nodes", "millis"]);
      const method = flags.get("method") ?? "minimax";
      if (method !== "minimax" && method !== "dfpn") throw new Error("expected --method minimax or dfpn");
      const solver = method === "dfpn" ? solveDfpn : solve;
      requireArgs(positional, 0, 2);
      const positions = positional.length ? replay(await readJson(positional[0])).positions : [newGame()];
      const ply = integer(positional[1], positions.length - 1, "ply", 0, positions.length - 1);
      const nodes = integer(flags.get("nodes"), 25_000, "nodes");
      const movetime = integer(flags.get("millis"), 5000, "millis");
      await outputJson({ ply, method, ...solver(positions[ply], { nodes, movetime }) });
      break;
    }
    case "mate": {
      const { flags, positional } = parseOptions(args, ["nodes", "millis", "out"]);
      requireArgs(positional, 1, 2);
      const { positions } = replay(await readJson(positional[0]));
      const ply = integer(positional[1], positions.length - 1, "ply", 0, positions.length - 1);
      const nodes = integer(flags.get("nodes"), 25_000, "nodes");
      const movetime = integer(flags.get("millis"), 5000, "millis");
      const { certificate, ...result } = proveWinInTwo(positions[ply], { nodes, movetime });
      const file = flags.get("out");
      if (certificate && file) await outputJson(certificate, file);
      await outputJson({ ply, ...result, move: certificate?.move, replies: certificate?.replies.length, proofFile: certificate && file });
      break;
    }
    case "verify-proof": {
      requireArgs(args, 2, 3);
      const { positions } = replay(await readJson(args[0]));
      const ply = integer(args[2], positions.length - 1, "ply", 0, positions.length - 1);
      const certificate = await readJson(args[1]);
      await outputJson({ ply, ...verifyWinInTwo(positions[ply], certificate) });
      break;
    }
    case "train": {
      const { flags, positional } = parseOptions(args, [...common, "games", "archive", "out"]);
      requireArgs(positional, 0);
      const games = integer(flags.get("games"), 30, "games");
      const seed = integer(flags.get("seed"), 1, "seed", 0, 0xffffffff);
      const opening = integer(flags.get("opening"), 2, "opening", 0, 6);
      const engine = engineOptions(flags, { nodes: 90, depth: 3, width: 8 });
      const archive = flags.get("archive");
      if (archive) await mkdir(archive, { recursive: true });
      const examples = [];
      for (let index = 0; index < games; index++) {
        const gameSeed = (seed + index) >>> 0;
        const moves = randomOpening(gameSeed, opening);
        const record = await trainingRecord(archive, gameSeed, moves, engine);
        const { game, positions } = replay(record);
        if (!game.outcome) throw new Error("training game " + gameSeed + " is incomplete");
        const target = game.outcome.winner === BLACK ? 1 : game.outcome.winner === WHITE ? 0 : 0.5;
        for (const position of positions.slice(moves.length, -1)) {
          examples.push({ features: features(position), target });
        }
        if (archive && ((index + 1) % 50 === 0 || index + 1 === games)) {
          process.stderr.write("training games " + (index + 1) + "/" + games + "\n");
        }
      }
      await outputJson({
        format: "bridget-linear-weights", version: 1, features: FEATURE_NAMES,
        weights: fitWeights(examples), training: { engineVersion: ENGINE_VERSION, games, seed, opening, engine, positions: examples.length },
      }, flags.get("out"));
      break;
    }
    case "bench": {
      const { flags, positional } = parseOptions(args, [...common, "pairs"]);
      requireArgs(positional, 1);
      const model = modelOptions(await readJson(positional[0]));
      const pairs = integer(flags.get("pairs"), 12, "pairs");
      const seed = integer(flags.get("seed"), 100_000, "seed", 0, 0xffffffff);
      const opening = integer(flags.get("opening"), 2, "opening", 0, 6);
      const engine = engineOptions(flags, { nodes: 90, depth: 3, width: 8 });
      const reference = { ...engine, weights: DEFAULT_WEIGHTS };
      const trained = { ...engine, ...model };
      const counts = { wins: 0, draws: 0, losses: 0 };
      const scores = [];
      for (let index = 0; index < pairs; index++) {
        const gameSeed = (seed + index) >>> 0;
        const moves = randomOpening(gameSeed, opening);
        const black = runMatch({ opening: moves, seed: gameSeed, black: trained, white: reference });
        const white = runMatch({ opening: moves, seed: gameSeed, black: reference, white: trained });
        const results = [engineWins(black, BLACK), engineWins(white, WHITE)];
        for (const score of results) counts[score === 1 ? "wins" : score === 0 ? "losses" : "draws"]++;
        scores.push((results[0] + results[1]) / 2);
      }
      await outputJson({
        engineVersion: ENGINE_VERSION, pairs, seed, opening, engine, ...counts,
        matchScore: scores.reduce((sum, score) => sum + score, 0) / pairs,
        pairedBootstrap95: pairInterval(scores, seed ^ 0x21ace),
      });
      break;
    }
    default:
      throw new Error("unknown command " + command + "\n" + usage);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write("bridget: " + error.message + "\n");
  process.exitCode = 1;
}
