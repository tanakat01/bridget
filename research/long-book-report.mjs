import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { replay } from "../web/bridget-records.mjs";
import { BLACK, canonicalPosition, inverseSymmetry, legalMoves, parseMove, playMove, positionKey, transformMove } from "../web/bridget-rules.mjs";
import { solve, verifyWinInTwo } from "../web/bridget-solver.mjs";
import { blackBounds } from "../web/bridget-verification.mjs";
import { createWasmEngine } from "../web/bridget-wasm.mjs";

if (process.argv.length !== 3) throw new Error("Usage: node research/long-book-report.mjs run-directory");
const directory = resolve(process.argv[2]);
const reportPath = join(directory, "report.json");
const database = join(directory, "book.sqlite");
const sql = (query) => JSON.parse(execFileSync("sqlite3", ["-batch", "-readonly", "-json", database, query], {
  encoding: "utf8", maxBuffer: 64 * 1024 ** 2,
}) || "[]");

const status = JSON.parse(await readFile(join(directory, "status.json"), "utf8"));
assert.ok(status.state !== "running", "the study is still running");
assert.equal(sql("PRAGMA integrity_check")[0].integrity_check, "ok");
assert.deepEqual(sql("PRAGMA foreign_key_check"), []);
const keyOf = (game) => Buffer.from(positionKey(game, true), "latin1").toString("hex");

const histogram = { black: 0, white: 0, draws: 0 };
const seen = new Set();
let plies = 0;
const games = (await readFile(join(directory, "games.jsonl"), "utf8")).split("\n").filter(Boolean);
for (const line of games) {
  const record = JSON.parse(line);
  const verification = replay(record);
  assert.ok(verification.game.outcome, "unfinished game " + record.id);
  const result = verification.game.outcome.winner;
  assert.equal(record.winner, result === BLACK ? 1 : result ? -1 : 0, "wrong outcome in game " + record.id);
  const keys = verification.positions.map(keyOf);
  assert.deepEqual(record.positions, keys, "position keys differ in game " + record.id);
  const moves = verification.moves.map(({ token }) => token);
  assert.deepEqual(record.moves, moves, "noncanonical token in game " + record.id);
  seen.add(JSON.stringify(keys));
  histogram[result === BLACK ? "black" : result ? "white" : "draws"]++;
  plies += moves.length;
}
assert.equal(games.length, status.games.complete ?? 0);
const [timing] = sql(`SELECT count(*) AS searches, sum(nodes) AS nodes, round(avg(elapsed_ms)) AS mean_millis,
  sum(elapsed_ms >= 54000) AS near_deadline, round(avg(depth), 2) AS mean_depth, max(depth) AS max_depth
  FROM positions WHERE analyzed`);
const [branches] = sql(`SELECT count(*) AS assigned, sum(status='complete') AS finished,
  round(avg(regret), 2) AS mean_gap, round(min(regret), 2) AS min_gap,
  round(max(regret), 2) AS max_gap FROM jobs WHERE regret IS NOT NULL`);
const [book] = sql(`SELECT count(*) AS positions_with_candidates, sum(ply<=16) AS opening_positions_with_candidates
  FROM positions WHERE EXISTS (SELECT 1 FROM edges WHERE parent=positions.key)`);
const firstMoves = sql(`SELECT e.move, round(e.score, 2) AS searched, round(c.backed, 2) AS continuation,
  c.lower, c.upper, e.played FROM edges e JOIN positions p ON e.parent=p.key JOIN positions c ON e.child=c.key
  WHERE p.ply=0 ORDER BY coalesce(c.backed, e.score) DESC, e.move`);
const [pvBook] = sql("PRAGMA table_info(edges)").some(({ name }) => name === "pv")
  ? sql("SELECT count(pv) AS lines FROM edges") : [];
const pvSample = pvBook ? sql(`SELECT p.prefix, e.child, e.pv FROM edges e JOIN positions p ON e.parent=p.key
  WHERE e.pv IS NOT NULL ORDER BY p.ply, e.parent, e.child LIMIT 256`) : [];
for (const { prefix, child, pv } of pvSample) {
  const { game } = replay({ format: "bridget-game", version: 1, rules: "gpcc-2026", moves: JSON.parse(prefix) });
  const inverse = inverseSymmetry(canonicalPosition(game).symmetry);
  const moves = JSON.parse(pv).map((token) => transformMove(parseMove(token), inverse));
  assert.equal(keyOf(playMove(game, moves[0])), child);
  moves.reduce(playMove, game);
}

const proofEngine = status.state === "weakly-solved"
  && sql(`SELECT 1 AS found FROM positions WHERE json_extract(proof,'$.method')='exhaustive-wasm' LIMIT 1`).length
  ? await createWasmEngine(await readFile(join(directory, "engine.wasm")), () => 0)
  : null;

function verifyRootProof() {
  const seen = new Set();
  function verify(key, bound, target) {
    const lower = bound === "lower";
    if (target === (lower ? -1 : 1) || seen.has(`${key}/${bound}/${target}`)) return;
    const [entry] = sql(`SELECT prefix, proof, lower, upper, local_lower, local_upper FROM positions WHERE key='${key}'`);
    const sufficient = (value) => lower ? value >= target : value <= target;
    assert.ok(entry && sufficient(entry[bound]));
    const proof = JSON.parse(entry.proof);
    const { game } = replay({ format: "bridget-game", version: 1, rules: "gpcc-2026", moves: proof?.prefix ?? JSON.parse(entry.prefix) });
    assert.equal(keyOf(game), key);
    const turn = game.turn === BLACK ? 1 : -1;
    if (game.outcome) {
      assert.ok(sufficient(game.outcome.winner === BLACK ? 1 : game.outcome.winner ? -1 : 0));
    } else if (sufficient(entry[`local_${bound}`])) {
      if (proof?.method === "win-in-one" || proof?.method === "win-in-two") {
        assert.ok(sufficient(turn));
        if (proof.method === "win-in-one") {
          const move = legalMoves(game).find(({ token }) => token === proof.move);
          assert.ok(move && playMove(game, move).outcome?.winner === game.turn);
        } else {
          assert.ok(verifyWinInTwo(game, proof.certificate));
        }
      } else if (proof?.method === "exhaustive-wasm") {
        const result = proofEngine.verifyOutcome(game, parseMove(proof.preferred), proof.claim, { nodes: proof.nodes });
        assert.ok(sufficient(blackBounds(result.bounds, game.turn)[lower ? 0 : 1]));
      } else {
        assert.equal(proof?.method, "exhaustive-minimax");
        const result = solve(game, { nodes: proof.nodes + 1 });
        const value = turn === 1 ? result[bound] : -(lower ? result.upper : result.lower);
        assert.ok(sufficient(value));
      }
    } else {
      const children = new Set(legalMoves(game).map((move) => keyOf(playMove(game, move))));
      if (lower === (turn === 1)) {
        const [witness] = sql(`SELECT e.child FROM edges e JOIN positions p ON p.key=e.child
          WHERE e.parent='${key}' AND p.${bound}${lower ? ">=" : "<="}${target} ORDER BY p.ply LIMIT 1`);
        assert.ok(witness && children.has(witness.child));
        verify(witness.child, bound, target);
      } else {
        for (const child of children) verify(child, bound, target);
      }
    }
    seen.add(`${key}/${bound}/${target}`);
  }
  assert.equal(status.root.lower, status.root.upper);
  verify(status.root.key, "lower", status.root.lower);
  verify(status.root.key, "upper", status.root.upper);
  return { value: status.root.lower, audited_bounds: seen.size };
}

const report = {
  ...status,
  wall_seconds: Math.round(status.updated - status.started),
  verification: { sqlite: "ok", replayed_games: games.length, distinct_games_up_to_symmetry: seen.size },
  weak_solution: status.state === "weakly-solved" ? verifyRootProof() : null,
  histogram, mean_plies: games.length ? Math.round(plies * 100 / games.length) / 100 : null,
  timing, branches, book: { ...book, pv_lines: pvBook?.lines, audited_pvs: pvBook ? pvSample.length : undefined }, first_moves: firstMoves,
};
await writeFile(reportPath + ".tmp", JSON.stringify(report, null, 2) + "\n");
await rename(reportPath + ".tmp", reportPath);
console.log(JSON.stringify(report, null, 2));
