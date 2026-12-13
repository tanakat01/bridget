import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  BLACK, WHITE, CELL_BITS, PASS, applyLegalMove, bridges, canEverCover, canPlace, edgeCounts,
  legalMoves, newGame, parseMove, perft, playMove, positionKey, winningPath, winningPlacement,
} from "./web/bridget-rules.mjs";
import { SEARCH_LEVELS, TEMPO_FEATURE_NAMES, WIN, chooseMove, evaluate, features, fitWeights, tempoFeatures } from "./web/bridget-ai.mjs";
import { BOOK_PLIES, BOOK_SCORE_GAP, OPENING_BOOK_ID, bookPositionKey, openingBookChoice } from "./web/bridget-book.mjs";
import { BROWSER_MODEL_ID, modelOptions } from "./web/bridget-model.mjs";
import { makeRecord, recordEvaluation, recordedEvaluations, replay, runMatch } from "./web/bridget-records.mjs";
import { proveWinInTwo, solve, verifyWinInTwo } from "./web/bridget-solver.mjs";
import { solveDfpn } from "./web/bridget-dfpn.mjs";
import { createProtocol } from "./web/bridget-protocol.mjs";
import { createWasmEngine } from "./web/bridget-wasm.mjs";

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
    const best = Math.max(...entries.map(([, score]) => score));
    const children = entries.map(([token, score]) => {
      assert.ok(best - score <= BOOK_SCORE_GAP);
      return playMove(game, parseMove(token));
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
      assert.deepEqual([move.token, score], book.positions[bookPositionKey(game)].find(([token]) => token === move.token));
      assert.equal(depth, book.evaluationDepth);
      game = playMove(game, move);
      tokens.push(move.token);
    }
    assert.equal(openingBookChoice(book, game, seed), null);
    lines.add(tokens.join(" "));
  }
  assert.ok(lines.size >= 4);
  const key = bookPositionKey(initial);
  assert.equal(openingBookChoice(book, initial, undefined), null);
  assert.equal(openingBookChoice(null, initial, 0), null);
  assert.equal(openingBookChoice({ positions: { [key]: [["pass", 0]] } }, initial, 0), null);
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

test("very deep uses the deadline as the search budget on both backends", async () => {
  const veryDeep = SEARCH_LEVELS["very-deep"];
  assert.equal(veryDeep.movetime, 55_000);

  let ticks = 0;
  const clock = () => ticks++;
  const engine = await createWasmEngine(await readFile(new URL("./web/engines/bridget-engine.wasm", import.meta.url)), clock);
  const game = newGame();
  const options = { ...veryDeep, movetime: 700, nodes: 1, depth: 1, clock, tempoWeights: [52, -1, -2, 1] };
  for (const select of [chooseMove, engine.chooseMove]) {
    ticks = 0;
    const result = select(game, options);
    assert.ok(ticks >= options.movetime);
    assert.ok(result.nodes > options.nodes && result.depth > options.depth);
    assert.doesNotThrow(() => playMove(game, result.move));
  }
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
