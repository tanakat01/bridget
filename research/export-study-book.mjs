import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { WIN } from "../web/bridget-ai.mjs";
import { bookPosition } from "../web/bridget-book.mjs";
import { BROWSER_MODEL_ID } from "../web/bridget-model.mjs";
import { makeRecord, replay } from "../web/bridget-records.mjs";
import { BLACK, MAX_PLIES, PASS, RULES_ID, inverseSymmetry, parseMove, playMove, transformMove } from "../web/bridget-rules.mjs";
import { STUDY_BOOK_ID, STUDY_PIECES, studyShard } from "../web/bridget-study-book.mjs";
import { createWasmEngine } from "../web/bridget-wasm.mjs";

if (process.argv.length !== 3) throw new Error("Usage: node research/export-study-book.mjs run-directory");
const directory = resolve(process.argv[2]);
const report = JSON.parse(await readFile(join(directory, "report.json"), "utf8"));
assert.ok(["checkpoint", "time-limit", "weakly-solved"].includes(report.state) && report.verification?.sqlite === "ok");
const engineBytes = await readFile(join(directory, "engine.wasm"));
await createWasmEngine(engineBytes);
const engine = createHash("sha256").update(engineBytes).digest("hex");
const modelPath = `web/models/${BROWSER_MODEL_ID}.json`;
const studyModel = await readFile(join(directory, "source", modelPath));
const bundledModel = await readFile(new URL(`../${modelPath}`, import.meta.url));
assert.deepEqual(studyModel, bundledModel, "study and bundled evaluation models differ");
const history = await readFile(join(directory, "engine-history.json"), "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
const engineHistory = history && JSON.parse(history);
if (engineHistory) assert.equal(engineHistory.at(-1).newEngineSha256, engine);
const schedulerHistory = JSON.parse(await readFile(join(directory, "scheduler-history.json"), "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return "[]";
}));
if (schedulerHistory.length) {
  const runner = await readFile(join(directory, "source/research/long-book.py"));
  assert.equal(schedulerHistory.at(-1).runnerSha256, createHash("sha256").update(runner).digest("hex"));
}

const sqlite = spawn("sqlite3", ["-batch", "-bail", "-readonly", "-noheader", "-cmd", "PRAGMA cache_size=-131072",
  join(directory, "book.sqlite"), `WITH candidates AS (
    SELECT p.key,p.prefix,p.depth,p.turn,e.canonical,e.child,e.score,coalesce(c.backed,e.score) AS rank,
      max(c.lower, CASE WHEN e.child=json_extract(p.proof,'$.witnessChild')
                       THEN json_extract(p.proof,'$.moveBounds[0]') ELSE -1 END) AS lower,
      min(c.upper, CASE WHEN e.child=json_extract(p.proof,'$.witnessChild')
                       THEN json_extract(p.proof,'$.moveBounds[1]') ELSE 1 END) AS upper
    FROM edges e JOIN positions p ON p.key=e.parent JOIN positions c ON c.key=e.child
    WHERE p.analyzed AND p.outcome IS NULL AND p.depth>0 AND e.move!='pass'
  ) SELECT json_object('key',key,'prefix',prefix,'depth',depth,'turn',turn,
      'canonical',canonical,'child',child,'score',score,'rank',rank,'lower',lower,'upper',upper)
    FROM candidates WHERE rank IS NOT NULL OR lower>-1 OR upper<1
    ORDER BY key,child`], { stdio: ["ignore", "pipe", "inherit"] });
const closed = once(sqlite, "close");
const metadata = { id: STUDY_BOOK_ID, rules: RULES_ID, model: BROWSER_MODEL_ID };
const shards = Array.from({ length: STUDY_PIECES + 1 }, () => ({}));
const packedKey = (key) => {
  assert.match(key, /^(?:0[0-9a-f]){73}$/);
  return key.replace(/0([0-9a-f])/g, "$1");
};
const score = (value, turn) => {
  assert.ok(Number.isFinite(value) && Math.abs(value) <= WIN);
  return Math.round(1000 * turn * value) / 1000;
};

let parent;
let game;
let symmetry;
let entry;
let positions = 0;
let candidates = 0;
let backedOnly = 0;
let bounded = 0;
try {
  for await (const line of createInterface({ input: sqlite.stdout, crlfDelay: Infinity })) {
    const row = JSON.parse(line);
    if (row.key !== parent) {
      parent = row.key;
      game = replay({ ...makeRecord(), moves: JSON.parse(row.prefix) }).game;
      const canonical = bookPosition(game);
      symmetry = inverseSymmetry(canonical.symmetry);
      assert.equal(canonical.key, packedKey(row.key));
      assert.equal(row.turn, game.turn === BLACK ? 1 : -1);
      assert.ok(!game.outcome && Number.isInteger(row.depth) && row.depth >= 1 && row.depth <= MAX_PLIES);
      entry = shards[studyShard(game)][canonical.key] = [row.depth];
      positions++;
    }
    const move = parseMove(row.canonical);
    assert.ok(move && move !== PASS);
    const local = transformMove(move, symmetry);
    assert.equal(bookPosition(playMove(game, local)).key, packedKey(row.child));
    const searchScore = row.score === null ? null : score(row.score, row.turn);
    const estimate = row.rank === null ? null : score(row.rank, row.turn);
    const bounds = row.turn === 1 ? [row.lower, row.upper] : [-row.upper, -row.lower];
    assert.ok([-1, 0, 1].includes(bounds[0]) && [-1, 0, 1].includes(bounds[1]) && bounds[0] <= bounds[1]);
    const tightened = bounds[0] !== -1 || bounds[1] !== 1;
    entry.push([move.id, searchScore, estimate, ...(tightened ? [bounds] : [])]);
    if (tightened) bounded++;
    candidates++;
    if (searchScore === null && estimate !== null) backedOnly++;
  }
  const [code] = await closed;
  assert.equal(code, 0, "could not read study database");
} finally {
  sqlite.kill();
}
assert.ok(positions > 0);

const output = new URL(`../web/books/${STUDY_BOOK_ID}/`, import.meta.url);
await mkdir(output, { recursive: true });
const write = (name, data) => writeFile(new URL(name, output), JSON.stringify(data) + "\n");
await Promise.all(shards.map((entries, placed) => write(`${placed}.json`, { ...metadata, placed, positions: entries })));
const manifest = { ...metadata, engineSha256: engine, studySeconds: report.wall_seconds,
  games: report.verification.replayed_games, positions, candidates, backedOnly, bounded,
  ...(engineHistory && { engineHistory }),
  ...(schedulerHistory.length && { schedulerHistory }),
  ...(report.state === "checkpoint"
    ? { snapshotAt: new Date(report.updated * 1000).toISOString() }
    : { finishedAt: new Date(report.updated * 1000).toISOString() }),
  pvProbes: report.pvProbes, followUpProbes: report.followUpProbes };
await write("manifest.json", manifest);
console.log(JSON.stringify(manifest, null, 2));
