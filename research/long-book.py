"""Build a BRIDGET opening book with timed self-play and minimax backups."""

import argparse
import asyncio
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import sqlite3
import time


ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "research/long-book-worker.mjs"
WASM = ROOT / "web/engines/bridget-engine.wasm"
WIN = 20_000

SCHEMA = """
CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS positions (
    key TEXT PRIMARY KEY, ply INTEGER NOT NULL, turn INTEGER NOT NULL,
    outcome INTEGER, prefix TEXT NOT NULL, distinct_moves INTEGER,
    analyzed INTEGER NOT NULL DEFAULT 0, score REAL, depth INTEGER, nodes INTEGER,
    elapsed_ms INTEGER, proof TEXT, prior_hints INTEGER NOT NULL DEFAULT 0,
    prior_selected INTEGER NOT NULL DEFAULT 0, local_lower INTEGER NOT NULL DEFAULT -1,
    local_upper INTEGER NOT NULL DEFAULT 1, lower INTEGER NOT NULL DEFAULT -1,
    upper INTEGER NOT NULL DEFAULT 1, backed REAL, losses INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS edges (
    parent TEXT REFERENCES positions(key), child TEXT REFERENCES positions(key),
    move TEXT NOT NULL, canonical TEXT, pv TEXT, score REAL, played INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (parent, child)
);
CREATE INDEX IF NOT EXISTS parents_of ON edges(child);
CREATE INDEX IF NOT EXISTS losses_at ON positions(ply, losses);
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    moves TEXT NOT NULL, path TEXT, branch_parent TEXT, branch_child TEXT,
    regret REAL, outcome INTEGER, attempts INTEGER NOT NULL DEFAULT 0, error TEXT,
    UNIQUE(branch_parent, branch_child)
);
CREATE INDEX IF NOT EXISTS jobs_by_status ON jobs(status, id);
"""


def compact(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False)


def atomic_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


class Engine:
    def __init__(self, wasm, cpu=None):
        self.wasm = wasm
        self.cpu = cpu
        self.process = None

    async def close(self):
        if self.process and self.process.returncode is None:
            self.process.terminate()
            await self.process.wait()
        self.process = None

    async def call(self, command):
        for attempt in range(2):
            if not self.process or self.process.returncode is not None:
                pin = ["taskset", "-c", str(self.cpu)] if self.cpu is not None else []
                self.process = await asyncio.create_subprocess_exec(
                    *pin, "node", str(WORKER), self.wasm.as_uri(), cwd=ROOT,
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    limit=2 ** 20,
                )
            try:
                self.process.stdin.write((compact(command) + "\n").encode())
                await self.process.stdin.drain()
                line = await self.process.stdout.readline()
                if line:
                    result = json.loads(line)
                    if "error" in result:
                        raise RuntimeError(result["error"])
                    return result
            except (BrokenPipeError, ConnectionResetError):
                pass
            await self.close()
        raise RuntimeError("Wasm worker exited twice")


class Study:
    def __init__(self, args):
        self.args = args
        self.folder = args.directory.resolve()
        self.db = sqlite3.connect(self.folder / "book.sqlite")
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(SCHEMA)
        self.state = "running"
        self.active = 0
        self.locks = {}
        self.stop = asyncio.Event()
        self.work = asyncio.Event()
        self.wasm = self.folder / "engine.wasm"
        self.previous = (sqlite3.connect(args.previous_book.resolve().as_uri() + "?mode=ro", uri=True)
                         if args.previous_book else None)

    def meta(self, name):
        row = self.db.execute("SELECT value FROM metadata WHERE name=?", (name,)).fetchone()
        return json.loads(row[0]) if row else None

    def initialize(self):
        if not self.wasm.exists():
            self.wasm.write_bytes(WASM.read_bytes())
        files = [Path(__file__), WORKER, self.wasm, *sorted((ROOT / "web").glob("*.mjs")),
                 *sorted((ROOT / "web/models").glob("*.json")), *sorted((ROOT / "web/books").glob("*.json"))]
        digest = hashlib.sha256(b"".join(hashlib.sha256(path.read_bytes()).digest() for path in files)).hexdigest()
        previous_digest = None
        if self.previous is not None:
            with self.args.previous_book.open("rb") as stream:
                previous_digest = hashlib.file_digest(stream, "sha256").hexdigest()
        config = {"millis": self.args.millis, "width": self.args.width, "multipv": self.args.multipv,
                  "seed_count": self.args.workers, "digest": digest, "previous_book_sha256": previous_digest}
        now = time.time()
        with self.db:
            if self.meta("config") is None:
                self.db.executemany("INSERT INTO metadata VALUES (?, ?)", [
                    ("config", compact(config)), ("started", compact(now)), ("deadline", compact(now + self.args.seconds)),
                ])
            elif self.meta("config") != config:
                raise RuntimeError("this database was started with different code, model, engine or search parameters")
            self.db.execute("UPDATE jobs SET status='pending' WHERE status='active'")

    def position(self, state, prefix):
        outcome = state["outcome"]
        self.db.execute("""INSERT INTO positions
           (key, ply, turn, outcome, prefix, backed, local_lower, local_upper, lower, upper)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET ply=excluded.ply, prefix=excluded.prefix
           WHERE excluded.ply < positions.ply""",
            (state["key"], state["ply"], state["turn"], outcome, compact(prefix),
             None if outcome is None else outcome * WIN,
             -1 if outcome is None else outcome, 1 if outcome is None else outcome,
             -1 if outcome is None else outcome, 1 if outcome is None else outcome))

    def edge(self, parent, prefix, choice):
        child = choice["child"]
        self.position(child, prefix + [choice["move"]])
        self.db.execute("""INSERT INTO edges(parent, child, move, canonical, pv, score) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(parent, child) DO UPDATE SET score=coalesce(excluded.score, edges.score),
             canonical=coalesce(excluded.canonical, edges.canonical), pv=coalesce(excluded.pv, edges.pv)""",
            (parent, child["key"], choice["move"], choice.get("canonical"),
             compact(choice["pv"]) if choice.get("pv") else None, choice["score"]))

    def historical_hints(self, key):
        if self.previous is None or key is None:
            return []
        rows = self.previous.execute("""SELECT e.move, e.child FROM edges e
            JOIN positions p ON p.key=e.parent JOIN positions c ON c.key=e.child
            WHERE e.parent=? ORDER BY coalesce(c.backed, e.score) IS NULL,
            p.turn * coalesce(c.backed, e.score) DESC, e.played DESC, e.child LIMIT ?""",
            (key, min(self.args.multipv, self.args.width // 2)))
        return [{"move": move, "key": child} for move, child in rows]

    def propagate(self, keys):
        pending = set(keys)
        while pending:
            key = pending.pop()
            row = self.db.execute("SELECT * FROM positions WHERE key=?", (key,)).fetchone()
            children = self.db.execute("""SELECT coalesce(p.backed,e.score), p.lower, p.upper
                FROM edges e JOIN positions p ON p.key=e.child WHERE e.parent=?""", (key,)).fetchall()
            select = max if row["turn"] == 1 else min
            complete = bool(row["distinct_moves"] and len(children) >= row["distinct_moves"])
            child_lower = [child[1] for child in children]
            child_upper = [child[2] for child in children]
            if not complete:
                child_lower.append(-1)
                child_upper.append(1)
            lower = max(row["local_lower"], select(child_lower, default=-1))
            upper = min(row["local_upper"], select(child_upper, default=1))
            if lower > upper:
                raise RuntimeError(f"contradictory proof bounds at {key}")
            values = [child[0] for child in children if child[0] is not None]
            value = select(values, default=row["score"])
            if value != row["backed"] or lower != row["lower"] or upper != row["upper"]:
                self.db.execute("UPDATE positions SET backed=?, lower=?, upper=? WHERE key=?", (value, lower, upper, key))
                pending.update(parent[0] for parent in self.db.execute("SELECT parent FROM edges WHERE child=?", (key,)))

    def root(self):
        return self.db.execute("SELECT * FROM positions WHERE ply=0").fetchone()

    def best_edge(self, key, turn):
        return self.db.execute("""WITH candidates AS (
            SELECT e.move,e.child,e.canonical,c.prefix,c.turn,c.analyzed,c.lower,c.upper,
                   coalesce(c.backed,e.score) AS value, p.proof, p.turn AS mover
            FROM edges e JOIN positions c ON c.key=e.child JOIN positions p ON p.key=e.parent WHERE e.parent=?
        ), bounds AS (
            SELECT *,
                max(CASE WHEN mover=1 THEN lower ELSE -upper END,
                    CASE WHEN child=json_extract(proof,'$.witnessChild') THEN
                        CASE WHEN mover=1 THEN json_extract(proof,'$.moveBounds[0]')
                             ELSE -json_extract(proof,'$.moveBounds[1]') END ELSE -1 END) AS safe,
                min(CASE WHEN mover=1 THEN upper ELSE -lower END,
                    CASE WHEN child=json_extract(proof,'$.witnessChild') THEN
                        CASE WHEN mover=1 THEN json_extract(proof,'$.moveBounds[1]')
                             ELSE -json_extract(proof,'$.moveBounds[0]') END ELSE 1 END) AS upside
            FROM candidates
        )
        SELECT * FROM bounds ORDER BY CASE WHEN safe=1 THEN 0 WHEN upside=-1 THEN 3 WHEN safe=0 THEN 1 ELSE 2 END,
                                    value IS NULL, ? * value DESC, child LIMIT 1""", (key, turn)).fetchone()

    def pv_job(self):
        if self.db.execute("SELECT 1 FROM jobs WHERE status='active' AND kind='pv'").fetchone():
            return None
        position = self.root()
        if position is None or not position["analyzed"]:
            return None
        key = position["key"]
        while position["analyzed"] and position["lower"] < position["upper"]:
            position = self.best_edge(key, position["turn"])
            if position is None or (position["value"] is None and position["safe"] < 0):
                return None
            key = position["child"]
        if position["analyzed"] or position["lower"] == position["upper"]:
            return None
        lock = self.locks.get(key)
        if lock is not None and lock.locked():
            return None
        job = self.db.execute("SELECT * FROM jobs WHERE kind='pv' AND branch_child=?", (key,)).fetchone()
        if job:
            return job if job["status"] == "pending" else None
        # A probe analyzes one position. Keep it independent of the branch's self-play job.
        cursor = self.db.execute("INSERT INTO jobs(kind,moves,branch_child) VALUES ('pv',?,?)",
                                 (position["prefix"], key))
        return self.db.execute("SELECT * FROM jobs WHERE id=?", (cursor.lastrowid,)).fetchone()

    async def seed(self):
        if self.root():
            return
        engine = Engine(self.wasm)
        try:
            old_root = self.previous.execute("SELECT key FROM positions WHERE ply=0").fetchone() if self.previous else None
            seeds = await engine.call({"bootstrap": max(1, self.args.workers - 1),
                                       "hints": self.historical_hints(old_root[0] if old_root else None)})
        finally:
            await engine.close()
        root = seeds["root"]
        with self.db:
            self.position(root, [])
            self.db.execute("INSERT INTO jobs(kind, moves, path) VALUES ('game', '[]', ?)", (compact([root["key"]]),))
            for path in seeds["paths"]:
                prefix = []
                keys = [root["key"]]
                for step in path:
                    self.position(step["parent"], prefix)
                    self.edge(step["parent"]["key"], prefix, step)
                    prefix.append(step["move"])
                    keys.append(step["child"]["key"])
                if prefix:
                    self.db.execute("INSERT OR IGNORE INTO jobs(kind,moves,path,branch_parent,branch_child) VALUES ('game',?,?,?,?)",
                                    (compact(prefix), compact(keys), keys[-2], keys[-1]))
            for prefix in seeds["parents"]:
                if prefix:
                    self.db.execute("INSERT INTO jobs(kind, moves) VALUES ('probe', ?)", (compact(prefix),))

    def dequeue(self):
        with self.db:
            job = self.pv_job()
            if not job:
                job = self.db.execute("""SELECT * FROM jobs WHERE status='pending' AND kind!='pv'
                    ORDER BY CASE WHEN id=1 THEN 0 WHEN kind='probe' THEN 1 ELSE 2 END, id LIMIT 1""").fetchone()
            if not job:
                candidate = self.db.execute("""SELECT p.prefix, p.key, e.child,
                   max(0, p.turn * (p.backed - coalesce(c.backed,e.score))) AS gap
                   FROM positions p JOIN edges e ON p.key=e.parent JOIN positions c ON c.key=e.child
                   WHERE p.losses>0 AND p.analyzed AND e.played=0
                     AND p.backed IS NOT NULL AND coalesce(c.backed,e.score) IS NOT NULL
                     AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.branch_parent=p.key AND j.branch_child=e.child)
                   ORDER BY gap + 4.0*p.ply, gap, p.ply, -p.losses, p.key, e.child LIMIT 1""").fetchone()
                if not candidate:
                    return None
                cursor = self.db.execute("INSERT INTO jobs(kind,moves,branch_parent,branch_child,regret) VALUES ('game',?,?,?,?)", tuple(candidate))
                job = self.db.execute("SELECT * FROM jobs WHERE id=?", (cursor.lastrowid,)).fetchone()
            self.db.execute("UPDATE jobs SET status='active', attempts=attempts+1 WHERE id=?", (job["id"],))
        return job

    async def analyze(self, engine, key, moves):
        lock = self.locks.setdefault(key, asyncio.Lock())
        async with lock:
            row = self.db.execute("SELECT analyzed FROM positions WHERE key=?", (key,)).fetchone()
            if row and row["analyzed"]:
                return None
            details = await engine.call({"moves": moves, "millis": self.args.millis, "width": self.args.width,
                                         "multipv": self.args.multipv, "hints": self.historical_hints(key)})
            if details["key"] != key:
                raise RuntimeError("analysis returned a different position")
            if details["proof"]:
                details["proof"]["prefix"] = moves
            with self.db:
                self.position(details, moves)
                for choice in details["edges"]:
                    self.edge(key, moves, choice)
                self.db.execute("""UPDATE positions SET distinct_moves=?, analyzed=1, score=?, depth=?, nodes=?,
                    elapsed_ms=?, proof=?, local_lower=?, local_upper=?, prior_hints=?, prior_selected=? WHERE key=?""",
                    (details["distinct"], details["score"], details["depth"], details["nodes"], details["elapsed"],
                     compact(details["proof"]), details["lower"], details["upper"],
                     details["priorHints"], details["priorSelected"], key))
                self.propagate([key])
            self.work.set()
            root = self.root()
            if root["lower"] == root["upper"]:
                self.state = "weakly-solved"
                self.stop.set()
            return details

    async def game(self, engine, job):
        moves = json.loads(job["moves"])
        path = json.loads(job["path"]) if job["path"] is not None else None
        if path is None:
            path = await engine.call({"moves": moves, "trace": True})
            forced = self.db.execute("SELECT move,canonical FROM edges WHERE parent=? AND child=?",
                                     (job["branch_parent"], job["branch_child"])).fetchone()
            if path[-1] != job["branch_parent"] or forced is None:
                raise RuntimeError("missing branch parent or move")
            choice = await engine.call({"moves": moves, "wanted": {"move": forced[0], "canonical": forced[1],
                                                                    "key": job["branch_child"]}})
            moves.append(choice["move"])
            path.append(choice["child"]["key"])
            self.save_game(job["id"], moves, path)
        while not self.stop.is_set():
            key = path[-1]
            position = self.db.execute("SELECT * FROM positions WHERE key=?", (key,)).fetchone()
            if position["outcome"] is not None:
                self.finish_game(job["id"], path, position["outcome"])
                return
            details = await self.analyze(engine, key, moves)
            if self.stop.is_set():
                return
            best = self.best_edge(key, position["turn"])
            if best is None:
                raise RuntimeError("analyzed position has no candidate")
            if details and details["best"]["child"]["key"] == best["child"]:
                choice = details["best"]
            else:
                choice = await engine.call({"moves": moves, "wanted": {"move": best["move"],
                    "canonical": best["canonical"], "key": best["child"]}})
            moves.append(choice["move"])
            path.append(choice["child"]["key"])
            self.save_game(job["id"], moves, path)

    def save_game(self, job, moves, path):
        with self.db:
            self.db.execute("UPDATE jobs SET moves=?, path=? WHERE id=?", (compact(moves), compact(path), job))

    def finish_game(self, job, path, outcome):
        with self.db:
            self.db.execute("UPDATE jobs SET status='complete', outcome=? WHERE id=?", (outcome, job))
            self.db.executemany("UPDATE edges SET played=played+1 WHERE parent=? AND child=?", zip(path, path[1:]))
            if outcome:
                self.db.executemany("UPDATE positions SET losses=losses+1 WHERE key=? AND turn=?", ((key, -outcome) for key in path[:-1]))
        self.work.set()

    async def run_worker(self, cpu):
        engine = Engine(self.wasm, cpu)
        try:
            while not self.stop.is_set():
                self.work.clear()
                job = self.dequeue()
                if not job:
                    if not self.active:
                        self.state = "frontier-exhausted"
                        self.stop.set()
                        break
                    await self.work.wait()
                    continue
                self.active += 1
                try:
                    if job["kind"] in ("probe", "pv"):
                        moves = json.loads(job["moves"])
                        state = await engine.call({"moves": moves})
                        if job["kind"] == "pv" and state["key"] != job["branch_child"]:
                            raise RuntimeError("PV probe reached a different position")
                        await self.analyze(engine, state["key"], moves)
                        with self.db:
                            self.db.execute("UPDATE jobs SET status='complete' WHERE id=?", (job["id"],))
                    else:
                        await self.game(engine, job)
                except Exception as error:
                    print(f"job {job['id']}: {error}", flush=True)
                    with self.db:
                        status = "failed" if job["attempts"] >= 2 else "pending"
                        self.db.execute("UPDATE jobs SET status=?, error=? WHERE id=?", (status, str(error), job["id"]))
                finally:
                    self.active -= 1
                    self.work.set()
        finally:
            await engine.close()

    def status(self):
        root = self.root()
        counts = self.db.execute("""SELECT count(*) AS positions, sum(analyzed) AS searched,
            sum(nodes) AS nodes, sum(elapsed_ms) AS search_ms, max(depth) AS max_depth,
            sum(outcome IS NOT NULL) AS terminal, sum(lower=upper) AS proven_positions,
            sum(prior_hints) AS prior_hints, sum(prior_selected) AS prior_selected
            FROM positions""").fetchone()
        status = {"state": self.state, "started": self.meta("started"), "deadline": self.meta("deadline"),
                  "updated": time.time(), "pid": os.getpid(), "workers": self.args.workers,
                  "active": self.active, "multipv": self.args.multipv, **dict(counts),
                  "previous_book": str(self.args.previous_book) if self.previous is not None else None,
                  "edges": self.db.execute("SELECT count(*) FROM edges").fetchone()[0],
                  "games": {row[0]: row[1] for row in self.db.execute("SELECT status,count(*) FROM jobs WHERE kind='game' GROUP BY status")},
                  "root": {name: root[name] for name in ("key", "score", "backed", "depth", "lower", "upper")} if root else None}
        atomic_json(self.folder / "status.json", status)
        return status

    def export(self):
        directory = self.folder
        with (directory / "games.jsonl.tmp").open("w", encoding="utf-8") as stream:
            for row in self.db.execute("SELECT * FROM jobs WHERE kind='game' AND status='complete' ORDER BY id"):
                stream.write(compact({"format": "bridget-game", "version": 1, "rules": "gpcc-2026", "id": row["id"],
                    "moves": json.loads(row["moves"]), "positions": json.loads(row["path"]), "winner": row["outcome"],
                    "seed_regret": row["regret"]}) + "\n")
        (directory / "games.jsonl.tmp").replace(directory / "games.jsonl")

    async def run(self):
        self.initialize()
        loop = asyncio.get_running_loop()
        for signum in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(signum, self.stop.set)
        deadline = self.meta("deadline")
        if time.time() >= deadline:
            self.state = "time-limit"
            self.status()
            self.export()
            return
        try:
            await asyncio.wait_for(self.seed(), max(0, deadline - time.time()))
        except TimeoutError:
            self.state = "time-limit"
            self.status()
            return
        self.status()
        cpus = sorted(os.sched_getaffinity(0))
        workers = [asyncio.create_task(self.run_worker(cpus[index])) for index in range(self.args.workers)]
        try:
            while not self.stop.is_set():
                left = deadline - time.time()
                if left <= 0:
                    self.state = "time-limit"
                    self.stop.set()
                    break
                try:
                    await asyncio.wait_for(self.stop.wait(), min(left, 60))
                except TimeoutError:
                    pass
                status = self.status()
                print(compact({key: status[key] for key in ("updated", "active", "searched", "games", "root")}), flush=True)
        finally:
            if self.state == "running":
                self.state = "interrupted"
            self.stop.set()
            for worker in workers:
                worker.cancel()
            await asyncio.gather(*workers, return_exceptions=True)
            with self.db:
                self.db.execute("UPDATE jobs SET status='pending' WHERE status='active'")
            self.export()
            self.status()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--seconds", type=int, default=36_000)
    parser.add_argument("--millis", type=int, default=55_000)
    parser.add_argument("--width", type=int, default=22)
    parser.add_argument("--workers", type=int, default=28)
    parser.add_argument("--multipv", type=int, default=6)
    parser.add_argument("--previous-book", type=Path)
    args = parser.parse_args()
    if not (0 < args.workers <= len(os.sched_getaffinity(0)) and 1 <= args.width <= 64
            and 1 <= args.multipv <= min(16, args.width) and args.millis > 0 and args.seconds > 0):
        parser.error("invalid worker count, search width or time limit")
    args.directory.mkdir(parents=True, exist_ok=True)
    if args.previous_book and args.previous_book.resolve() == (args.directory / "book.sqlite").resolve():
        parser.error("previous book must be separate from the output")
    with (args.directory / "run.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        asyncio.run(Study(args).run())


if __name__ == "__main__":
    main()
