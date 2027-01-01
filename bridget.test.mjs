import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  BLACK, WHITE, CELL_BITS, PASS, RULES_ID, applyLegalMove, bridges, canEverCover, canPlace, edgeCounts,
  legalMoves, newGame, parseMove, perft, playMove, positionKey, transformMove, winningPath, winningPlacement,
} from "./web/bridget-rules.mjs";
import { SEARCH_LEVELS, TEMPO_FEATURE_NAMES, WIN, chooseMove, evaluate, features, fitWeights, tempoFeatures } from "./web/bridget-ai.mjs";
import { analysisPath, createAnalysisTree } from "./web/bridget-analysis-tree.mjs";
import { analysisCandidates } from "./web/bridget-analysis-view.mjs";
import { BOOK_PLIES, BOOK_SCORE_GAP, OPENING_BOOK_ID, bookPosition, bookPositionKey, openingBookChoice, readBookPosition } from "./web/bridget-book.mjs";
import { BROWSER_MODEL_ID, modelOptions } from "./web/bridget-model.mjs";
import { makeRecord, recordEvaluation, recordedEvaluations, replay, runMatch } from "./web/bridget-records.mjs";
import { proveWinInTwo, solve, verifyWinInTwo } from "./web/bridget-solver.mjs";
import { solveDfpn } from "./web/bridget-dfpn.mjs";
import { createProtocol } from "./web/bridget-protocol.mjs";
import { STUDY_BOOK_ID, STUDY_PIECES, studyBookChoice, studyContinuations, studyShard } from "./web/bridget-study-book.mjs";
import { WASM_SEARCH_LIMITS, createWasmEngine } from "./web/bridget-wasm.mjs";
import { hasProvenWin, isEndgame } from "./web/bridget-verification.mjs";

async function gameFile(filename) {
  return JSON.parse(await readFile(new URL("./web/games/" + filename + ".json", import.meta.url), "utf8"));
}

test("initial placements and two-ply enumeration match the independent count", () => {
  const game = newGame();
  const first = legalMoves(game);
  assert.equal(first.length, 1345);
  assert.equal(new Set(first.map((move) => positionKey(applyLegalMove(game, move), true))).size, 174);
  assert.equal(perft(game, 2), 1_591_832);
  assert.equal(game.heights.reduce((sum, height) => sum + height, 0), 0);
});

test("the bundled opening book branches across legal, closely scored placements", async () => {
  const book = JSON.parse(await readFile(new URL("./web/books/" + OPENING_BOOK_ID + ".json", import.meta.url), "utf8"));
  const visited = new Set();
  function inspect(game) {
    const key = bookPositionKey(game);
    const entries = book.positions[key];
    if (!entries || visited.has(key)) return;
    assert.ok(game.ply < BOOK_PLIES);
    visited.add(key);
    const moves = readBookPosition(book, game);
    assert.equal(moves.length, entries.length);
    const best = Math.max(...moves.map(({ score }) => score));
    const children = moves.map(({ move, score }) => {
      assert.ok(best - score <= BOOK_SCORE_GAP);
      return playMove(game, move);
    });
    assert.equal(new Set(children.map((child) => positionKey(child, true))).size, entries.length);
    for (const child of children) inspect(child);
  }
  const initial = newGame();
  inspect(initial);
  assert.equal(visited.size, Object.keys(book.positions).length);

  const lines = new Set();
  for (let seed = 0; seed < 128; seed++) {
    let game = initial;
    const tokens = [];
    for (let ply = 0; ply < BOOK_PLIES; ply++) {
      const choice = openingBookChoice(book, game, seed);
      assert.ok(choice);
      const { move, score, depth } = choice;
      assert.deepEqual(openingBookChoice(book, game, seed), choice);
      assert.ok(readBookPosition(book, game).some((entry) => entry.move === move && entry.score === score));
      assert.equal(depth, book.evaluationDepth);
      game = playMove(game, move);
      tokens.push(move.token);
    }
    assert.equal(openingBookChoice(book, game, seed), null);
    lines.add(tokens.join(" "));
  }
  assert.ok(lines.size >= 4);
  const tokens = [...lines][0].split(" ");
  const follow = (symmetry) => tokens.slice(0, 2).reduce((game, token) =>
    playMove(game, transformMove(parseMove(token), symmetry)), initial);
  const base = follow(0);
  for (let symmetry = 0; symmetry < 8; symmetry++) {
    const rotated = follow(symmetry);
    assert.equal(bookPositionKey(rotated), bookPositionKey(base));
    const original = openingBookChoice(book, base, 0);
    const transformed = openingBookChoice(book, rotated, 0);
    assert.equal(transformed.score, original.score);
    assert.equal(positionKey(playMove(rotated, transformed.move), true), positionKey(playMove(base, original.move), true));
  }
  const key = bookPositionKey(initial);
  assert.equal(openingBookChoice(book, initial, undefined), null);
  assert.equal(openingBookChoice(null, initial, 0), null);
  assert.equal(openingBookChoice({ positions: { [key]: [["pass", 0]] } }, initial, 0), null);
});

test("the long-search book retains search scores and maps deep entries to any board orientation", async () => {
  const load = async (file) => JSON.parse(await readFile(new URL(`./web/books/${STUDY_BOOK_ID}/${file}.json`, import.meta.url)));
  const manifest = await load("manifest");
  const shards = await Promise.all(Array.from({ length: STUDY_PIECES + 1 }, (_, index) => load(index)));
  const entries = shards.flatMap((shard) => Object.values(shard.positions));
  assert.equal(entries.length, manifest.positions);
  assert.equal(entries.reduce((count, entry) => count + entry.length - 1, 0), manifest.candidates);
  assert.equal(entries.reduce((count, [, ...lines]) => count + lines.filter(([, score, rank]) => score === null && rank !== null).length, 0),
    manifest.backedOnly ?? 0);
  assert.equal(entries.reduce((count, [, ...lines]) => count + lines.filter(([, , , bounds]) => bounds).length, 0),
    manifest.bounded ?? 0);
  assert.ok(manifest.positions > 20_000);

  const initial = newGame();
  const choice = studyBookChoice(shards[0].positions, initial);
  assert.equal(choice.depth, 9);
  const candidates = studyContinuations(shards[0].positions, initial);
  const initialKey = bookPositionKey(initial);
  assert.equal(candidates.length, shards[0].positions[initialKey].length - 1);
  assert.equal(candidates[0].move, choice.move);
  assert.equal(candidates[0].score, choice.score);
  assert.equal(candidates.find(({ move }) => move.token === "O@c3.1,c3.2,d3.1,d3.2").score, 34.97);
  assert.ok(candidates.every(({ rank }, i) => i === 0 || rank <= candidates[i - 1].rank));
  assert.ok(candidates.every(({ position }) => position.ply === 1));

  const backedOnly = { [initialKey]: [9, [candidates[0].move.id, null, 90]] };
  assert.equal(studyContinuations(backedOnly, initial)[0].rank, 90);
  assert.equal(studyBookChoice(backedOnly, initial).score, null);
  const proofOnly = { [initialKey]: [9, [candidates[0].move.id, WIN, WIN], [candidates[1].move.id, null, null, [0, 0]]] };
  assert.equal(studyContinuations(proofOnly, initial)[0].score, null);
  assert.deepEqual(studyBookChoice(proofOnly, initial).bounds, [0, 0]);

  const prefix = ["O@c3.1,c3.2,d3.1,d3.2", "T@e3.1,e4.1,e4.2,e5.1", "L@e4.3,f4.1,f4.2,f4.3",
    "L@c3.3,c4.1,c4.2,c4.3", "T@b2.1,c2.1,c2.2,d2.1", "L@c1.1,c1.2,c1.3,c2.3"].map(parseMove);
  const position = prefix.reduce(playMove, initial);
  const rotated = prefix.map((move) => transformMove(move, 5)).reduce(playMove, initial);
  const shard = shards[studyShard(position)].positions;
  const base = studyBookChoice(shard, position, 91);
  const alternate = studyBookChoice(shard, rotated, 91);
  assert.ok(base && alternate);
  assert.equal(base.score, alternate.score);
  assert.equal(base.depth, alternate.depth);
  assert.equal(positionKey(playMove(position, base.move), true), positionKey(playMove(rotated, alternate.move), true));
  const continuations = (game) => studyContinuations(shard, game).map(({ position, rank }) => [bookPositionKey(position), rank]);
  assert.deepEqual(continuations(position), continuations(rotated));

  const uncovered = legalMoves(position).map((move) => playMove(position, move)).find((child) =>
    !Object.hasOwn(shards[studyShard(child)].positions, bookPositionKey(child)) && !child.outcome);
  assert.ok(uncovered);
  const unlisted = shards[studyShard(uncovered)].positions;
  assert.equal(studyBookChoice(unlisted, uncovered), null);
  assert.deepEqual(studyContinuations(unlisted, uncovered), []);
});

test("Deep uses the study book even when a saved game lacks the book ID", async (context) => {
  const { moves, positions } = replay(await gameFile("paper"));
  const prefix = moves.slice(0, BOOK_PLIES + 1).map(({ token }) => token);
  const game = positions[prefix.length];
  const move = legalMoves(game)[0];
  const { key, symmetry } = bookPosition(game);
  const placed = studyShard(game);
  const book = {
    id: STUDY_BOOK_ID, model: BROWSER_MODEL_ID, rules: RULES_ID, placed,
    positions: { [key]: [9, [transformMove(move, symmetry).id, 40, 40]] },
  };
  const url = new URL(`./web/books/${STUDY_BOOK_ID}/${placed}.json`, import.meta.url);
  context.mock.method(globalThis, "fetch", async (requested) => {
    assert.equal(requested.href, url.href);
    return new Response(JSON.stringify(book));
  });

  const messages = [];
  const previousSelf = globalThis.self;
  globalThis.self = { postMessage: message => messages.push(message) };
  context.after(() => {
    if (previousSelf === undefined) delete globalThis.self;
    else globalThis.self = previousSelf;
  });
  await import("./web/bridget-worker.mjs");
  const requests = [
    { level: "deep", studyBook: STUDY_BOOK_ID },
    { level: "deep" },
    { level: "very-deep", studyBook: STUDY_BOOK_ID },
  ];
  for (const request of requests) {
    await self.onmessage({ data: { ...request, id: 1, moves: prefix } });
    assert.deepEqual(messages.pop(), {
      id: 1, token: move.token, score: 40, depth: 9, bounds: undefined, backend: "opening-book", book: STUDY_BOOK_ID,
    });
  }
});

test("game annotations use Black's perspective and preserve unscored moves", async () => {
  const record = await gameFile("paper");
  const book = recordEvaluation({ score: 19, depth: 4, backend: "opening-book" }, BLACK);
  const search = recordEvaluation({ score: WIN, depth: 1, backend: "rust-wasm" }, WHITE);
  const even = recordEvaluation({ score: 0, depth: 2, backend: "javascript" }, BLACK);
  assert.deepEqual(book, { score: 19, depth: 4, source: "opening-book" });
  assert.deepEqual(search, { score: -WIN, depth: 1, source: "search" });
  assert.equal(even.score, 0);
  assert.equal(recordEvaluation({ score: null, depth: 0, backend: "rust-wasm" }, WHITE), null);
  assert.equal(recordEvaluation({ score: 48, depth: 0, backend: "javascript" }, BLACK), null);
  assert.equal(recordEvaluation(undefined, BLACK), null);
  assert.deepEqual(recordEvaluation({ depth: 0, bounds: [1, 1] }, WHITE),
    { score: null, depth: 0, source: "search", bounds: [-1, -1] });
  assert.equal(hasProvenWin([{ bounds: [1, 1] }, null], BLACK), true);
  assert.equal(hasProvenWin([{ bounds: [1, 1] }, null], WHITE), false);
  assert.equal(hasProvenWin([{ bounds: [1, 1] }, null, { bounds: [0, 1] }], BLACK), false);
  assert.ok(recordedEvaluations(record).every((entry) => entry === null));

  const entries = Array(record.moves.length).fill(null);
  entries[0] = book;
  entries[1] = search;
  entries[2] = { score: "20", source: "search", depth: 4 };
  entries[3] = even;
  const loaded = JSON.parse(JSON.stringify({ ...record, evaluations: entries }));
  assert.deepEqual(recordedEvaluations(loaded).slice(0, 5), [book, search, null, even, null]);
  assert.deepEqual(replay(loaded).moves, replay(record).moves);
  assert.ok(recordedEvaluations({ ...loaded, evaluations: [book] }).every((entry) => entry === null));
});

test("a piece can cover an opponent when every cube is supported", () => {
  const game = newGame();
  const first = parseMove("O@b2.1,a2.1,b1.1,a1.1");
  assert.equal(first.token, "O@a1.1,b1.1,a2.1,b2.1");
  const next = playMove(game, first);
  const cover = parseMove("L@a2.2,b2.2,c2.1,c2.2");
  assert.throws(() => playMove(game, cover), /unsupported/);
  assert.throws(() => playMove(next, first), /occupied/);
  const covered = playMove(next, cover);
  assert.equal(covered.tops[8], WHITE);
  assert.equal(covered.heights[8], 2);
  assert.equal(next.tops[8], BLACK);
  assert.equal(parseMove("O@a1.2,b1.2,a2.2,b2.2"), undefined);
  assert.equal(parseMove("O@a9.1,b9.1,a2.1,b2.1"), undefined);
  assert.throws(() => playMove(game, PASS), /pass is legal only/);
});

test("permanent-cell test never excludes a cover available now", () => {
  for (const seed of [8, 19, 140, 178]) {
    const { positions } = replay(runMatch({ seed, randomRate: 1 }));
    for (const game of positions) {
      for (const move of legalMoves(game)) {
        if (move === PASS) continue;
        for (const { cell, before } of move.columns) {
          if (before > 0) assert.ok(canEverCover(game, cell, game.turn));
        }
      }
    }
  }
  const almostFilled = newGame();
  almostFilled.heights.fill(3);
  almostFilled.heights[27] = 1;
  assert.equal(canEverCover(almostFilled, 27, WHITE), false);
});

test("north-south and west-east bridges require edge adjacency", () => {
  const mask = (cells) => cells.reduce((bits, cell) => bits | CELL_BITS[cell], 0n);
  assert.equal(bridges(mask([0, 1, 2, 3, 4, 5, 6, 7])), true);
  assert.equal(bridges(mask([7, 15, 23, 31, 39, 47, 55, 63])), true);
  assert.equal(bridges(mask([0, 9, 18, 27, 36, 45, 54, 63])), false);
  assert.equal(bridges(mask([7, 8, 17, 26, 35, 44, 53, 62])), false);
});

test("stalemate counts each border square once and allows a draw", () => {
  const tie = replay(runMatch({ seed: 19, randomRate: 1 })).game;
  assert.deepEqual(tie.outcome, { winner: 0, reason: "stalemate", edge: [12, 12] });
  const different = replay(runMatch({ seed: 8, randomRate: 1 })).game;
  assert.deepEqual(different.outcome, { winner: WHITE, reason: "stalemate", edge: [9, 15] });
  assert.equal(different.tops.filter((color) => color === BLACK).length, 31);
  assert.equal(different.tops.filter((color) => color === WHITE).length, 29);
  assert.equal(canPlace(different, BLACK), false);
  assert.equal(canPlace(different, WHITE), false);
});

test("forced pass consumes no piece and the next turn can regain a legal move", () => {
  const real = replay(runMatch({ seed: 140, randomRate: 1 }));
  const index = real.moves.indexOf(PASS);
  assert.ok(index >= 0);
  assert.deepEqual(legalMoves(real.positions[index]), [PASS]);
  assert.deepEqual(real.positions[index].hands, real.positions[index + 1].hands);
  assert.notEqual(real.positions[index].turn, real.positions[index + 1].turn);
  const { key, symmetry } = bookPosition(real.positions[index + 1]);
  const recorded = transformMove(real.moves[index + 1], symmetry);
  assert.deepEqual(studyContinuations({ [key]: [1, [recorded.id, 10, 10]] }, real.positions[index]),
    [{ move: PASS, position: real.positions[index + 1] }]);
  assert.deepEqual(studyContinuations({}, real.positions[index]), []);

  // A constructed position isolates the effect of an opponent adding support.
  const game = newGame();
  game.heights.set("3333133003333333332333333331333330313332033330333323300333332203".split("").map(Number));
  for (const [cell, height] of game.heights.entries()) {
    if (height === 0) continue;
    const color = 1 + ((cell + (cell >> 3)) % 2);
    game.tops[cell] = color;
    game.visible[color] |= CELL_BITS[cell];
  }
  game.hands.set([0, 0, 1, 0], 0);
  assert.deepEqual(legalMoves(game), [PASS]);
  const after = playMove(playMove(game, PASS), parseMove("L@g7.1,g8.1,g8.2,g8.3"));
  assert.equal(after.turn, BLACK);
  assert.ok(legalMoves(after).some(({ token }) => token === "T@f7.1,f7.2,f7.3,g7.2"));
});

test("bundled self-play replays and never accepts moves past the result", async () => {
  const record = await gameFile("sample");
  const { game } = replay(record);
  assert.equal(game.ply, 27);
  assert.equal(game.outcome.winner, BLACK);
  assert.ok(winningPath(game, BLACK).length >= 8);
  assert.deepEqual(edgeCounts(game), [12, 11]);
  assert.throws(() => replay({ ...record, moves: [...record.moves, "pass"] }), /already over/);
  assert.throws(() => replay({ ...record, result: { ...record.result, winner: "white" } }), /disagrees/);
  assert.throws(() => replay({ ...makeRecord(), moves: ["pass"] }), /move 1/);
});

test("analysis keeps book-only moves and combines both scores for a shared candidate", () => {
  const [first, shared, extra] = legalMoves(newGame()).slice(0, 3).map(({ token }) => token);
  const lines = [{ token: first, score: 12, pv: [first] }, { token: shared, score: 8, pv: [shared] }];
  const book = [{ token: shared, score: 75, rank: 80 }, { token: extra, score: null, rank: 60 }];
  assert.deepEqual(analysisCandidates(undefined, book), [
    { token: shared, pv: [], book: book[0] },
    { token: extra, pv: [], book: book[1] },
  ]);
  assert.deepEqual(analysisCandidates(lines, book), [
    lines[0],
    { ...lines[1], book: book[0] },
    { token: extra, pv: [], book: book[1] },
  ]);
});

test("analysis keeps the original line and alternate moves when navigating and reloading", async () => {
  const { moves, positions } = replay(await gameFile("sample"));
  const tree = createAnalysisTree();
  const origin = tree.addLine(moves, 3);
  assert.equal(positionKey(origin.position), positionKey(positions[3]));
  const alternative = legalMoves(origin.position).find((move) => move !== moves[3]);
  const fork = tree.play(alternative);
  assert.equal(fork.parent, origin);
  assert.equal(origin.children.get(moves[3].token).position.ply, 4);
  tree.select(origin);
  assert.equal(origin.next, fork);
  tree.select(fork);
  const saved = createAnalysisTree(JSON.parse(JSON.stringify(tree.snapshot())));
  assert.deepEqual(analysisPath(saved.current).map(({ move }) => move.token),
    [...moves.slice(0, 3), alternative].map(({ token }) => token));
  assert.equal(saved.current.parent.children.size, 2);
  assert.equal(positionKey(saved.current.position), positionKey(fork.position));
});

test("published 16-ply diagram and forced two-turn win reproduce", async () => {
  const { game, positions } = replay(await gameFile("paper"));
  assert.deepEqual(positions.slice(1).map((position) => legalMoves(position).length),
    [1159, 1124, 966, 922, 899, 836, 819, 685, 634, 615, 494, 457, 433, 315, 355, 285]);
  const symbols = [...game.heights].map((height, cell) => (
    "・■◆★□◇☆"[height ? height + (game.tops[cell] === WHITE ? 3 : 0) : 0]
  )).join("");
  assert.deepEqual(symbols.match(/.{8}/gu), [
    "■■■◆・・・・", "◇☆◇☆☆★・・", "◇★◆◆■◆□・", "◇・★☆◇□□・",
    "・・★・☆・・・", "□☆☆◇・・・・", "・・◆・・・・・", "・・■・・・・・",
  ]);

  const { status, certificate } = proveWinInTwo(game, { nodes: 5000 });
  assert.equal(status, "proven");
  assert.deepEqual(verifyWinInTwo(game, certificate), {
    winner: BLACK, move: "L@e1.1,f1.1,f1.2,f1.3", replies: 328,
  });
  assert.throws(() => verifyWinInTwo(game, { ...certificate, replies: certificate.replies.slice(1) }), /every legal reply/);
  assert.throws(() => verifyWinInTwo(game, { ...certificate, replies: [
    { ...certificate.replies[0], win: "pass" }, ...certificate.replies.slice(1),
  ] }), /pass is legal only/);
});

function exhaustive(game) {
  if (game.outcome) return game.outcome.winner === 0 ? 0 : game.outcome.winner === game.turn ? 1 : -1;
  let best = -1;
  for (const move of legalMoves(game)) {
    const other = exhaustive(applyLegalMove(game, move));
    if (other === -1) return 1;
    if (other === 0) best = 0;
  }
  return best;
}

test("exact solver agrees with exhaustive late positions and reports budget exhaustion", () => {
  for (const seed of [8, 19, 140, 178]) {
    const { positions } = replay(runMatch({ seed, randomRate: 1 }));
    for (const game of positions.slice(-4)) {
      const expected = exhaustive(game);
      const result = solve(game, { nodes: 100_000 });
      assert.equal(result.status, "solved");
      assert.equal(result.value, expected);
      if (result.move) playMove(game, parseMove(result.move));
      const dfpn = solveDfpn(game, { nodes: 100_000 });
      assert.equal(dfpn.status, "solved");
      assert.equal(dfpn.value, expected);
      if (dfpn.move) playMove(game, parseMove(dfpn.move));
    }
  }
  const result = solve(newGame(), { nodes: 1 });
  assert.equal(result.status, "unknown");
  assert.equal(result.value, null);
  assert.equal(result.nodes, 1);
  const dfpn = solveDfpn(newGame(), { nodes: 1 });
  assert.equal(dfpn.status, "unknown");
  assert.equal(dfpn.nodes, 1);
});

test("baseline search observes its node budget and training produces finite weights", () => {
  const game = newGame();
  const first = chooseMove(game, { nodes: 30, movetime: Infinity });
  assert.ok(first.nodes <= 30);
  const after = playMove(game, first.move);
  const weights = fitWeights([{ features: features(game), target: 0.5 }, { features: features(after), target: 1 }]);
  assert.ok(weights.every(Number.isFinite));
  assert.notDeepEqual(weights, fitWeights([{ features: features(game), target: 0.5 }]));
});

test("root defense considers moves outside the shortlist when the opponent can bridge", () => {
  const { positions } = replay(runMatch({ seed: 9, randomRate: 1 }));
  const game = positions[11];
  const tempting = playMove(game, parseMove("S@d4.1,e4.1,e4.2,f4.2"));
  assert.ok(winningPlacement(tempting, legalMoves(tempting)));

  const { move } = chooseMove(game, { nodes: 30, depth: 3, width: 8 });
  const defended = playMove(game, move);
  assert.equal(winningPlacement(defended, legalMoves(defended)), undefined);
});

test("compiled Wasm matches the browser rules and respects the search budget", async () => {
  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const engine = await createWasmEngine(bytes, () => 0);
  assert.equal(engine.perft(newGame(), 2), 1_591_832);

  const paper = replay(await gameFile("paper"));
  const played = replay(runMatch({ seed: 140, randomRate: 1 }));
  const passIndex = played.moves.indexOf(PASS);
  assert.equal(engine.chooseMove(played.positions[passIndex]).move, PASS);
  assert.equal(engine.chooseMove(played.game).move, null);

  const model = JSON.parse(await readFile(new URL("./web/models/improvement-20261211.json", import.meta.url), "utf8"));
  const options = { ...model.search, nodes: 90, depth: 3 };
  for (const game of [newGame(), paper.positions[7], paper.positions[12], played.positions[18]]) {
    const actual = engine.chooseMove(game, options);
    assert.doesNotThrow(() => playMove(game, actual.move));
    assert.ok(actual.nodes <= options.nodes);
    assert.ok(actual.depth <= options.depth);
    const shallow = { ...options, depth: 1 };
    const expected = chooseMove(game, shallow);
    const wasm = engine.chooseMove(game, shallow);
    assert.equal(wasm.move, expected.move);
    assert.equal(wasm.score, expected.score);
  }
  assert.equal(engine.chooseMove(paper.game, { ...options, nodes: 2500, depth: 7 }).move.token, "L@e1.1,f1.1,f1.2,f1.3");

  const defense = replay(runMatch({ seed: 5, randomRate: 1 })).positions[5];
  for (const search of [chooseMove, engine.chooseMove]) {
    const result = search(defense, { width: 1, depth: 1, nodes: 450 });
    const next = playMove(defense, result.move);
    assert.equal(winningPlacement(next, legalMoves(next)), undefined);
    assert.equal(result.depth, 1);
    assert.equal(result.score, null);
  }
});

test("the tempo model evaluates the mover's bridge context inside both search engines", async () => {
  const model = JSON.parse(await readFile(new URL(`./web/models/${BROWSER_MODEL_ID}.json`, import.meta.url), "utf8"));
  const options = { ...modelOptions(model), nodes: 600, depth: 2 };
  const { weights, tempoWeights } = options;
  assert.throws(() => modelOptions({ ...model, tempoFeatures: [...TEMPO_FEATURE_NAMES].reverse() }), /unsupported/);

  const game = playMove(newGame(), parseMove("T@a1.1,b1.1,c1.1,b2.1"));
  const flipped = { ...game, turn: BLACK };
  const terms = tempoFeatures(game);
  assert.equal(terms[0], 1);
  assert.equal(terms[1], 1 / 28);
  assert.notEqual(terms[2], terms[3]);
  assert.deepEqual(tempoFeatures(flipped), [terms[0], terms[1], terms[3], terms[2]]);
  for (const position of [game, flipped]) {
    const adjustment = tempoFeatures(position).reduce((sum, value, index) => sum + value * tempoWeights[index], 0);
    assert.ok(Math.abs(evaluate(position, weights, tempoWeights) - evaluate(position, weights) - adjustment) < 1e-9);
  }

  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const engine = await createWasmEngine(bytes, () => 0);
  const paper = replay(await gameFile("paper"));
  for (const position of [newGame(), game, paper.positions[7]]) {
    const js = chooseMove(position, options);
    const wasm = engine.chooseMove(position, options);
    assert.equal(wasm.depth, options.depth);
    assert.equal(wasm.depth, js.depth);
    assert.equal(wasm.move, js.move);
    assert.ok(Math.abs(wasm.score - js.score) < 1e-9);
    assert.notEqual(wasm.score, engine.chooseMove(position, { ...options, tempoWeights: undefined }).score);
  }

  const immediate = replay(runMatch({ seed: 19, randomRate: 1 })).positions.find((position) =>
    !position.outcome && winningPlacement(position, legalMoves(position)));
  assert.ok(immediate);
  assert.equal(chooseMove(immediate, options).score, WIN);
  assert.equal(engine.chooseMove(immediate, options).score, WIN);
});

test("deep and very deep use their deadlines as the search budget on both backends", async () => {
  let ticks = 0;
  const clock = () => ticks++;
  const engine = await createWasmEngine(await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url)), clock);
  const game = newGame();
  for (const [level, millis] of [["deep", 15_000], ["very-deep", 55_000]]) {
    const preset = SEARCH_LEVELS[level];
    assert.equal(preset.movetime, millis);
    const options = { ...preset, movetime: 700, nodes: 1, depth: 1, clock, tempoWeights: [52, -1, -2, 1] };
    for (const select of [chooseMove, engine.chooseMove]) {
      ticks = 0;
      const result = select(game, options);
      assert.ok(ticks >= options.movetime);
      assert.ok(result.nodes > options.nodes && result.depth > options.depth);
      assert.doesNotThrow(() => playMove(game, result.move));
    }
  }
});

test("Wasm MultiPV returns legal continuations at one completed depth", async () => {
  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const wasm = await createWasmEngine(bytes, () => 0);
  const initial = newGame();
  const result = wasm.chooseMove(initial, { multiPV: 6, depth: 3, width: 18, nodes: 30000 });
  assert.equal(result.depth, 3);
  assert.equal(result.lines.length, 6);
  assert.equal(result.lines[0].move, result.move);
  assert.equal(result.lines[0].score, result.score);
  const children = new Set();
  for (const [index, line] of result.lines.entries()) {
    assert.ok(Number.isFinite(line.score));
    assert.ok(!index || line.score <= result.lines[index - 1].score);
    assert.equal(line.pv[0], line.move);
    assert.ok(line.pv.length >= result.depth);
    line.pv.reduce(playMove, initial);
    children.add(positionKey(playMove(initial, line.move), true));
  }
  assert.equal(children.size, 6);
  const preserved = wasm.chooseMove(initial, { multiPV: 6, depth: 4, width: 18, nodes: result.nodes + 1 });
  assert.equal(preserved.depth, result.depth);
  assert.deepEqual(preserved.lines, result.lines);
  const hint = legalMoves(initial)[0];
  const hinted = wasm.chooseMove(initial, { multiPV: 1, width: 1, depth: 1, nodes: 30, preferredMoves: [hint] });
  assert.equal(hinted.move, hint);
});

test("Wasm reports the root move in progress and publishes complete MultiPV iterations", async () => {
  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  let clock = 0;
  const engine = await createWasmEngine(bytes, () => (clock += 150));
  const initial = newGame();
  const legal = new Set(legalMoves(initial).map(({ token }) => token));
  const events = [];
  const result = engine.chooseMove(initial, { multiPV: 5, depth: 3, width: 18, nodes: 30000,
    onProgress: (event) => events.push(event) });
  const roots = events.filter(({ type }) => type === "root");
  assert.ok(roots.some(({ score, last }) => score === null && Number.isFinite(last?.score)));
  assert.ok(roots.some(({ depth, token, previous }) => previous?.token === token && previous.depth < depth));
  assert.ok(roots.every(({ token, index, total }) => legal.has(token) && index >= 1 && index <= total));
  const iterations = events.filter(({ type }) => type === "depth");
  assert.equal(iterations.length, result.depth);
  for (const [index, iteration] of iterations.entries()) {
    assert.equal(iteration.depth, index + 1);
    assert.equal(iteration.lines.length, 5);
    for (const { token, pv } of iteration.lines) {
      assert.equal(pv[0], token);
      pv.map(parseMove).reduce(playMove, initial);
    }
  }
  assert.deepEqual(iterations.at(-1).lines.map(({ token, score }) => [token, score]),
    result.lines.map(({ move, score }) => [move.token, score]));
});

test("both engines prefer four plies to a faster forced loss", async () => {
  const game = replay(runMatch({ seed: 8, randomRate: 1 })).positions[24];
  // The sign is the outcome. Each turn moves the magnitude one step closer to zero.
  function outcomeWithDistance(position) {
    if (position.outcome) {
      const { winner } = position.outcome;
      return winner === 0 ? 0 : winner === position.turn ? WIN : -WIN;
    }
    return Math.max(...legalMoves(position).map((move) => moveValue(position, move)));
  }
  function moveValue(position, move) {
    const opponentValue = outcomeWithDistance(playMove(position, move));
    return -opponentValue + Math.sign(opponentValue);
  }

  const values = new Map(legalMoves(game).map((move) => [move, moveValue(game, move)]));
  assert.deepEqual([...new Set(values.values())].sort((a, b) => a - b), [-WIN + 2, -WIN + 3, -WIN + 4]);
  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const engine = await createWasmEngine(bytes, () => 0);
  const options = { width: 22, nodes: 30000, depth: 12, clock: () => 0 };
  for (const search of [chooseMove, engine.chooseMove]) {
    const result = search(game, options);
    assert.equal(result.score, -WIN);
    assert.equal(values.get(result.move), -WIN + 4);
  }
  const { lines } = engine.chooseMove(game, { ...options, multiPV: 6 });
  assert.deepEqual(lines.map(({ move }) => values.get(move)),
    [-WIN + 4, -WIN + 4, -WIN + 4, -WIN + 3, -WIN + 3, -WIN + 3]);
});

test("timed verification finds the omitted drawing defence and keeps the selective estimate", async () => {
  const moves = [
    "O@d2.1,d2.2,e2.1,e2.2", "T@c1.1,c2.1,c2.2,c3.1", "T@c1.2,d1.1,d1.2,d1.3",
    "T@d5.1,c6.1,d6.1,e6.1", "T@c5.1,c5.2,c5.3,c6.2", "L@d2.3,d3.1,d3.2,d3.3",
    "T@d6.2,d7.1,d7.2,d7.3", "T@e5.1,f5.1,f5.2,g5.1", "T@e4.1,e4.2,e4.3,e5.2",
    "S@a3.1,b3.1,b4.1,c4.1", "O@a1.1,b1.1,a2.1,b2.1", "S@a4.1,a5.1,b5.1,b6.1",
    "S@e1.1,f1.1,f2.1,g2.1", "L@e1.2,f1.2,g1.1,g1.2", "L@e3.1,f3.1,f3.2,f3.3",
    "T@a6.1,a7.1,b7.1,a8.1", "S@a8.2,a8.3,b8.1,b8.2", "L@c7.1,c8.1,d8.1,e8.1",
    "L@d8.2,e8.2,f8.1,f8.2", "O@h1.1,h1.2,h2.1,h2.2", "S@f7.1,g7.1,g8.1,h8.1",
    "S@h6.1,h7.1,h7.2,h8.2", "L@h2.3,h3.1,h3.2,h3.3",
  ];
  const { game } = replay({ ...makeRecord(), moves });
  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const engine = await createWasmEngine(bytes, () => 0);
  const evaluation = modelOptions(JSON.parse(await readFile(new URL(`./web/models/${BROWSER_MODEL_ID}.json`, import.meta.url))));
  const options = { ...evaluation, width: 22, movetime: 55000, searchToDeadline: true, verifyDecisive: true };
  const result = engine.chooseMove(game, options);
  assert.equal(result.move.token, "S@h5.1,h5.2,h6.2,h6.3");
  assert.equal(result.estimate, WIN);
  assert.deepEqual(result.verification.bounds, [0, 0]);
  assert.deepEqual(result.verification.moveBounds, [0, 0]);
  const { preferred, claim, nodes } = result.verification;
  assert.deepEqual(engine.verifyOutcome(game, parseMove(preferred), claim, { nodes }).bounds, [0, 0]);
  assert.deepEqual(engine.verifyOutcome(game, parseMove(preferred), claim, { nodes: 0 }).bounds, [-1, 1]);
  const next = playMove(game, result.move);
  const drawingReplies = legalMoves(next).filter(move => solve(playMove(next, move)).value === 0);
  assert.deepEqual(drawingReplies.map(({ token }) => token), ["L@h4.1,h4.2,h4.3,h5.3"]);
  const saved = recordEvaluation({ ...result, bounds: result.verification.moveBounds }, WHITE);
  assert.equal(saved.score, -WIN);
  assert.deepEqual(saved.bounds, [0, 0]);
});

test("endgame verification finds a win when the entire shortlist only draws or loses", async () => {
  const moves = [
    "O@d2.1,d2.2,e2.1,e2.2", "T@c1.1,c2.1,c2.2,c3.1", "S@c1.2,d1.1,d1.2,e1.1",
    "L@a1.1,b1.1,b2.1,b3.1", "T@d5.1,d6.1,d6.2,d7.1", "L@d6.3,e6.1,e6.2,e6.3",
    "T@a2.1,a2.2,a2.3,b2.2", "T@b5.1,a6.1,b6.1,c6.1", "S@c5.1,c5.2,c6.2,c6.3",
    "T@c7.1,c7.2,c7.3,d7.2", "T@b6.2,b7.1,b7.2,b7.3", "S@d4.1,d4.2,d5.2,d5.3",
    "L@c4.1,c4.2,c4.3,d4.3", "T@d3.1,e3.1,f3.1,e4.1", "L@e3.2,e4.2,e5.1,e5.2",
    "L@e4.3,f4.1,f4.2,f4.3", "S@f3.2,g3.1,g3.2,h3.1", "S@f6.1,g6.1,e7.1,f7.1",
    "T@g6.2,g7.1,g7.2,g7.3", "S@g4.1,h4.1,f5.1,g5.1", "S@h4.2,h4.3,h5.1,h5.2",
    "S@h2.1,h2.2,h3.2,h3.3", "O@f1.1,g1.1,f2.1,g2.1", "L@f1.2,g1.2,h1.1,h1.2",
  ];
  const { game } = replay({ ...makeRecord(), moves });
  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const engine = await createWasmEngine(bytes, () => 0);
  const { width, ...evaluation } = modelOptions(JSON.parse(await readFile(new URL(`./web/models/${BROWSER_MODEL_ID}.json`, import.meta.url))));
  assert.equal(isEndgame(game), true);
  const timed = { ...evaluation, ...SEARCH_LEVELS["very-deep"], verifyDecisive: true };
  const shortlist = engine.chooseMove(game, timed);
  assert.equal(shortlist.score, 0);
  assert.equal(shortlist.move.token, "L@a8.1,a8.2,b8.1,c8.1");
  assert.equal(solve(playMove(game, shortlist.move)).value, 0);
  for (const [level, preset] of Object.entries(SEARCH_LEVELS)) {
    const result = engine.chooseMove(game, {
      ...evaluation, ...preset, ...WASM_SEARCH_LIMITS[level],
      width: level === "standard" ? width : preset.width, verifyAllMoves: true,
    });
    assert.deepEqual(result.verification.moveBounds, [1, 1], level);
    assert.equal(solve(playMove(game, result.move)).value, -1, level);
    if (level === "very-deep") assert.equal(result.estimate, 0);
  }
});

test("the Rust search retains the only defense to a one-move bridge inside the tree", async () => {
  const prefix = [
    "O@c3.1,c3.2,d3.1,d3.2", "S@f3.1,f4.1,g4.1,g5.1", "S@f2.1,f2.2,f3.2,f3.3",
    "L@c3.3,c4.1,c4.2,c4.3", "T@e2.1,e3.1,e3.2,e4.1", "S@d5.1,d6.1,e6.1,e7.1",
    "S@f4.2,f5.1,f5.2,f6.1", "T@f7.1,e8.1,f8.1,g8.1", "L@e5.1,e5.2,e6.2,e7.2",
    "L@d7.1,d7.2,d7.3,e7.3", "S@f7.2,f7.3,g7.1,g7.2", "T@a5.1,b5.1,c5.1,b6.1",
    "L@d8.1,d8.2,e8.2,f8.2", "S@f6.2,g6.1,g6.2,h6.1", "T@c6.1,c6.2,c6.3,d6.2",
    "T@a6.1,a7.1,b7.1,a8.1", "L@b4.1,b4.2,b5.2,b6.2", "T@a2.1,a3.1,b3.1,a4.1",
  ];
  const { game } = replay({ ...makeRecord(), moves: prefix });
  const trap = playMove(game, parseMove("L@a7.2,b7.2,c7.1,c7.2"));
  const defenses = legalMoves(trap).filter((move) => {
    const next = playMove(trap, move);
    return !winningPlacement(next, legalMoves(next));
  });
  assert.deepEqual(defenses.map(({ token }) => token), ["L@b7.3,b8.1,b8.2,b8.3"]);

  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const engine = await createWasmEngine(bytes, () => 0);
  const model = JSON.parse(await readFile(new URL(`./web/models/${BROWSER_MODEL_ID}.json`, import.meta.url)));
  const options = { ...modelOptions(model), width: 22, nodes: 25_000, depth: 6 };
  assert.equal(engine.chooseMove(game, options).move.token, "L@a1.1,a1.2,a2.2,a3.2");
  assert.equal(engine.chooseMove(trap, { ...options, multiPV: 6 }).lines[0].move, defenses[0]);
});

test("timed Wasm deepens past a provisional win score from the shortlist", async () => {
  const game = replay(await gameFile("paper")).positions[12];
  const model = JSON.parse(await readFile(new URL("./web/models/improvement-20261211.json", import.meta.url), "utf8"));
  const bytes = await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url));
  const options = { ...SEARCH_LEVELS["very-deep"], weights: model.search.weights };
  const bounded = await createWasmEngine(bytes, () => 0);
  const early = bounded.chooseMove(game, { ...options, searchToDeadline: false, nodes: 30000, depth: 16 });
  assert.equal(Math.abs(early.score), WIN);
  let ticks = 0;
  const timed = await createWasmEngine(bytes, () => ticks++);
  const result = timed.chooseMove(game, { ...options, movetime: 35_000 });
  assert.ok(ticks >= 35_000);
  assert.ok(result.nodes > early.nodes);
});

test("text protocol rejects illegal and out-of-turn moves and consumes a generated move", () => {
  const handle = createProtocol();
  assert.equal(handle("1 new_game gpcc-2026").output, "=1\n\n");
  assert.match(handle("2 play W pass").output, /^\?2 out of turn/);
  assert.match(handle("3 play B pass").output, /^\?3 pass is legal only/);
  const reply = handle("4 genmove B nodes 20");
  const token = /^=4 (\S+)\n\n$/.exec(reply.output)?.[1];
  assert.ok(parseMove(token));
  assert.match(handle("5 genmove B").output, /^\?5 out of turn/);
  assert.deepEqual(handle("6 quit"), { output: "=6\n\n", quit: true });
});
