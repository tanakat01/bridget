import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
assert.ok(["time-limit", "weakly-solved"].includes(report.state) && report.verification?.sqlite === "ok");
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

const rows = JSON.parse(execFileSync("sqlite3", ["-batch", "-bail", "-readonly", "-json", "-cmd", "PRAGMA cache_size=-131072",
  join(directory, "book.sqlite"), `SELECT p.key,p.prefix,p.depth,p.turn,e.canonical,e.child,e.score,
    coalesce(c.backed,e.score) AS rank FROM edges e JOIN positions p ON p.key=e.parent
    JOIN positions c ON c.key=e.child WHERE p.analyzed AND p.outcome IS NULL AND p.depth>0 AND e.score IS NOT NULL
    ORDER BY p.key,e.child`], { encoding: "utf8", maxBuffer: 128 * 1024 ** 2 }));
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
for (const row of rows) {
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
  entry.push([move.id, score(row.score, row.turn), score(row.rank, row.turn)]);
}
assert.ok(positions > 0);

const output = new URL(`../web/books/${STUDY_BOOK_ID}/`, import.meta.url);
await mkdir(output, { recursive: true });
const write = (name, data) => writeFile(new URL(name, output), JSON.stringify(data) + "\n");
await Promise.all(shards.map((entries, placed) => write(`${placed}.json`, { ...metadata, placed, positions: entries })));
const manifest = { ...metadata, engineSha256: engine, studySeconds: report.wall_seconds,
  games: report.verification.replayed_games, positions, candidates: rows.length,
  ...(engineHistory && { engineHistory }) };
await write("manifest.json", manifest);
console.log(JSON.stringify(manifest, null, 2));
