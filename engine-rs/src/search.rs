use std::{cmp::Ordering, collections::HashSet};

use crate::board::{
    bridges, cells, inverse_symmetry, neighbors, Catalog, MoveId, Outcome, PositionKey, State,
    AXES, CELLS, PASS,
};

const WIN: f64 = 20_000.0;
const TABLE_LIMIT: u32 = 1 << 17;
const MAX_PLIES: usize = 64;
pub(crate) const BOOK_LINES: usize = 4;
pub(crate) const MAX_LINES: usize = 16;

#[derive(Clone, Copy)]
pub(crate) enum Limits {
    Bounded { nodes: u32, depth: u32 },
    Timed,
}

pub(crate) struct Options {
    pub(crate) limits: Limits,
    pub(crate) millis: f64,
    pub(crate) width: usize,
    pub(crate) weights: [f64; 6],
    pub(crate) tempo: Option<[f64; 4]>,
    pub(crate) multipv: usize,
    pub(crate) preferred: Vec<MoveId>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Statistics {
    pub(crate) table_cutoffs: u32,
    pub(crate) killer_cutoffs: u32,
    pub(crate) null_cutoffs: u32,
    pub(crate) extensions: u32,
    pub(crate) reductions: u32,
    pub(crate) researches: u32,
}

#[derive(Clone, Copy)]
pub(crate) struct Variation {
    moves: [MoveId; MAX_PLIES],
    len: usize,
}

impl Variation {
    const EMPTY: Self = Self {
        moves: [PASS; MAX_PLIES],
        len: 0,
    };

    fn prepend(id: MoveId, tail: Self) -> Self {
        let mut result = Self::EMPTY;
        result.moves[0] = id;
        result.moves[1..1 + tail.len].copy_from_slice(&tail.moves[..tail.len]);
        result.len = 1 + tail.len;
        result
    }

    pub(crate) fn moves(&self) -> &[MoveId] {
        &self.moves[..self.len]
    }
}

pub(crate) enum Progress<'a> {
    Root {
        depth: u32,
        id: MoveId,
        index: usize,
        total: usize,
        nodes: u32,
        score: Option<(f64, bool)>,
    },
    Depth {
        depth: u32,
        nodes: u32,
        lines: &'a [(Variation, f64)],
    },
}

#[derive(Default)]
pub(crate) struct Result {
    pub(crate) best: Option<MoveId>,
    pub(crate) nodes: u32,
    pub(crate) depth: u32,
    pub(crate) score: Option<f64>,
    pub(crate) lines: Vec<(Vec<MoveId>, Option<f64>)>,
    pub(crate) statistics: Statistics,
}

fn center(cell: usize) -> usize {
    let (x, y) = (cell % 8, cell / 8);
    x.min(7 - x).min(y).min(7 - y)
}

const CONNECTION_LIMIT: usize = 30;
const BLOCKED_COST: usize = 15;

fn crossing_cost(costs: [u64; 5], sources: u64, targets: u64, limit: usize) -> usize {
    let [free, empty, low, middle, blocked] = costs;
    // Each bucket collects all cells scheduled at that cost. The first visit is final.
    let mut pending = [0; CONNECTION_LIMIT + BLOCKED_COST];
    pending[0] = sources & free;
    pending[1] = sources & empty;
    pending[2] = sources & low;
    pending[4] = sources & middle;
    pending[BLOCKED_COST] = sources & blocked;
    let mut reached = 0;
    for distance in 0..limit {
        let mut frontier = pending[distance] & !reached;
        if frontier == 0 {
            continue;
        }
        // Traverse the whole zero-cost component before scheduling any paid step.
        let mut settled = frontier;
        loop {
            frontier = neighbors(frontier) & free & !(reached | settled);
            if frontier == 0 {
                break;
            }
            settled |= frontier;
        }
        if settled & targets != 0 {
            return distance;
        }
        reached |= settled;
        let adjacent = neighbors(settled) & !reached;
        pending[distance + 1] |= adjacent & empty;
        pending[distance + 2] |= adjacent & low;
        pending[distance + 4] |= adjacent & middle;
        pending[distance + BLOCKED_COST] |= adjacent & blocked;
    }
    limit
}

fn connection_cost(game: &State, color: usize) -> u16 {
    let [empty, height_one, height_two] = game.exact_heights();
    let enemy = game.board.visible[color ^ 1];
    let low = enemy & height_one;
    let middle = if game.board.stock[4 * color] > 0 {
        enemy & height_two
    } else {
        0
    };
    let costs = [
        game.board.visible[color],
        empty,
        low,
        middle,
        enemy & !(low | middle),
    ];
    let (north, south) = AXES[0];
    let (west, east) = AXES[1];
    let vertical = crossing_cost(costs, north, south, CONNECTION_LIMIT);
    crossing_cost(costs, west, east, vertical) as u16
}

fn evaluate(game: &State, catalog: &Catalog, weights: [f64; 6], tempo: Option<[f64; 4]>) -> f64 {
    let remaining: u8 = game.board.stock.iter().sum();
    let placed = f64::from(28 - remaining);
    let [black, white] = game.edges();
    let [black_secure, white_secure] = game.secure_cells(catalog).map(u64::count_ones);
    // A cell contributes one point for every inner square containing it.
    let inner_squares = [
        0x007e_7e7e_7e7e_7e00,
        0x0000_3c3c_3c3c_0000,
        0x0000_0018_1800_0000,
    ];
    let [black_center, white_center] = game.board.visible.map(|visible| {
        inner_squares
            .iter()
            .map(|&inner| (visible & inner).count_ones())
            .sum::<u32>()
    });
    let [black_area, white_area] = game.board.visible.map(u64::count_ones);
    let white_distance = f64::from(connection_cost(game, 1));
    let black_distance = f64::from(connection_cost(game, 0));
    let features = [
        white_distance - black_distance,
        (f64::from(black) - f64::from(white)) * (1.0 + placed / 12.0),
        f64::from(black_secure) - f64::from(white_secure),
        f64::from(black_area) - f64::from(white_area),
        (f64::from(black_center) - f64::from(white_center)) * (28.0 - placed) / 28.0,
        f64::from(game.board.stock[0]) - f64::from(game.board.stock[4]),
    ];
    let score = features
        .into_iter()
        .zip(weights)
        .map(|(value, weight)| value * weight)
        .sum::<f64>();
    let mut score = if game.board.turn == 0 { score } else { -score };
    if let Some([constant, phase, own_proximity, opponent_proximity]) = tempo {
        let distances = [black_distance, white_distance];
        let proximity = |color: usize| (8.0_f64 - distances[color]).max(0.0) / 8.0;
        score += constant;
        score += phase * (placed / 28.0);
        score += own_proximity * proximity(game.board.turn);
        score += opponent_proximity * proximity(game.board.turn ^ 1);
    }
    score.clamp(-WIN / 2.0, WIN / 2.0)
}

fn win_score(plies: usize) -> f64 {
    WIN - plies as f64
}

fn decisive(score: f64) -> bool {
    score.abs() >= win_score(MAX_PLIES)
}

pub(crate) fn display_score(score: f64) -> f64 {
    if decisive(score) {
        WIN.copysign(score)
    } else {
        score
    }
}

fn shift_decisive(score: f64, offset: f64) -> f64 {
    if decisive(score) {
        score + score.signum() * offset
    } else {
        score
    }
}

fn terminal_score(game: &State, ply: usize) -> Option<f64> {
    game.outcome.map(|outcome| match outcome {
        Outcome::Win(winner) if winner == game.board.turn => win_score(ply),
        Outcome::Win(_) => -win_score(ply),
        Outcome::Draw => 0.0,
    })
}

fn quick_scores(game: &State) -> [f64; CELLS] {
    let mine = game.board.visible[game.board.turn];
    let theirs = game.board.visible[game.board.turn ^ 1];
    std::array::from_fn(|cell| {
        let bit = 1 << cell;
        let adjacent = neighbors(bit);
        let centrality = center(cell);
        let friends = (adjacent & mine).count_ones();
        let enemies = (adjacent & theirs).count_ones();
        let mut score =
            2.0 * centrality as f64 + 2.0 * f64::from(friends) + 0.75 * f64::from(enemies);
        if centrality == 0 {
            score += 2.0;
        }
        if mine & bit != 0 {
            score -= 7.0;
        } else if theirs & bit != 0 {
            score += 8.0;
        }
        score
    })
}

fn retain_defenses(game: &State, catalog: &Catalog, moves: &mut Vec<MoveId>) -> bool {
    if game.ply < 3 {
        return false;
    }
    let enemy = game.switch_turn();
    if !enemy.can_span_missing_lines() {
        return false;
    }
    let visible = enemy.board.visible[enemy.board.turn];
    let mut attacks = Vec::new();
    let enemy_moves = enemy.legal_moves(catalog);
    for id in enemy.winning_moves(catalog, &enemy_moves) {
        let mask = catalog.get(id).mask;
        if !attacks.contains(&mask) {
            attacks.push(mask);
        }
    }
    if attacks.is_empty() {
        return false;
    }
    let mut losing_reply = None;
    let mut defended = false;
    moves.retain(|&id| {
        let mask = catalog.get(id).mask;
        let remaining = visible & !mask;
        // A placement that shares a column no longer fits after the column grows.
        // New replies must use a changed column. Away from those columns the foe's
        // legal placements are unchanged and its visible cells can only disappear.
        if id == PASS
            || attacks
                .iter()
                .any(|&attack| mask & attack == 0 && bridges(remaining | attack))
        {
            losing_reply.get_or_insert(id);
            return false;
        }
        let child = game.play(catalog, id);
        if child.can_win_touching(catalog, mask) {
            losing_reply.get_or_insert(id);
            return false;
        }
        defended |= child.outcome != Some(Outcome::Win(enemy.board.turn));
        true
    });
    // Losing on the opponent's turn is better than losing on our own placement.
    if !defended && !moves.is_empty() {
        moves.extend(losing_reply);
    }
    true
}

#[derive(Clone, Copy)]
struct Candidate {
    id: MoveId,
    child: State,
    score: f64,
}

fn descending(a: f64, b: f64) -> Ordering {
    b.partial_cmp(&a).unwrap_or(Ordering::Equal)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Bound {
    Exact,
    Lower,
    Upper,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SearchKind {
    Main,
    Verify,
    NullProbe,
}

#[derive(Clone, Copy)]
struct Horizon {
    depth: u32,
    ply: usize,
    extend: bool,
    kind: SearchKind,
    track: bool,
}

impl Horizon {
    fn child(self, depth: u32) -> Self {
        Self {
            depth,
            ply: self.ply + 1,
            ..self
        }
    }
}

#[derive(Clone, Copy)]
struct Entry {
    key: PositionKey,
    kind: SearchKind,
    extend: bool,
    depth: u32,
    generation: u32,
    best: MoveId,
    score: f64,
    bound: Bound,
}

impl Entry {
    fn cutoff(self, horizon: Horizon, alpha: f64, beta: f64) -> Option<f64> {
        let deep_enough =
            self.depth == horizon.depth || (self.depth > horizon.depth && !decisive(self.score));
        let score = shift_decisive(self.score, -(horizon.ply as f64));
        (deep_enough
            && match self.bound {
                Bound::Exact => true,
                Bound::Lower => score >= beta,
                Bound::Upper => score <= alpha,
            })
        .then_some(score)
    }
}

struct Table {
    slots: Vec<Option<Entry>>,
}

impl Table {
    fn new(nodes: u32) -> Self {
        let size = nodes.clamp(128, TABLE_LIMIT).next_power_of_two() as usize;
        Self {
            slots: vec![None; size],
        }
    }

    fn index(&self, key: PositionKey, kind: SearchKind, extend: bool) -> usize {
        let context = (2 * kind as u64 + u64::from(extend)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        ((key.table_hash() ^ context) as usize) & (self.slots.len() - 1)
    }

    fn get(&self, key: PositionKey, horizon: Horizon) -> Option<Entry> {
        self.slots[self.index(key, horizon.kind, horizon.extend)].filter(|entry| {
            entry.key == key && entry.kind == horizon.kind && entry.extend == horizon.extend
        })
    }

    fn store(&mut self, entry: Entry) {
        let index = self.index(entry.key, entry.kind, entry.extend);
        let replace = self.slots[index].is_none_or(|old| {
            let same = old.key == entry.key && old.kind == entry.kind && old.extend == entry.extend;
            if same {
                entry.depth > old.depth
                    || (entry.depth == old.depth
                        && (entry.bound == Bound::Exact || old.bound != Bound::Exact))
            } else {
                entry.generation > old.generation || entry.depth + 2 >= old.depth
            }
        });
        if replace {
            self.slots[index] = Some(entry);
        }
    }
}

struct Search<'a, F> {
    catalog: &'a Catalog,
    options: Options,
    now: F,
    deadline: f64,
    node_limit: u32,
    nodes: u32,
    table: Table,
    evaluations: Vec<Option<(PositionKey, f64)>>,
    generation: u32,
    killers: [[Option<MoveId>; 2]; MAX_PLIES],
    pv: [Variation; MAX_PLIES],
    statistics: Statistics,
}

impl<F: Fn() -> f64> Search<'_, F> {
    fn exhausted(&self) -> bool {
        self.nodes >= self.node_limit || (self.now)() >= self.deadline
    }

    fn static_score(&mut self, game: &State) -> f64 {
        let index = game.board.table_hash() as usize & (self.evaluations.len() - 1);
        if let Some((key, score)) = self.evaluations[index] {
            if key == game.board {
                return score;
            }
        }
        let score = evaluate(game, self.catalog, self.options.weights, self.options.tempo);
        self.evaluations[index] = Some((game.board, score));
        score
    }

    fn rank(
        &mut self,
        game: &State,
        moves: &[MoveId],
        width: usize,
        preferred: &[MoveId],
        symmetry: usize,
    ) -> Vec<Candidate> {
        if moves == [PASS] {
            return vec![Candidate {
                id: PASS,
                child: game.play(self.catalog, PASS),
                score: 0.0,
            }];
        }
        let square = quick_scores(game);
        let mut scores: Vec<_> = moves
            .iter()
            .map(|&id| {
                let placement = self.catalog.get(id);
                let mut value = if placement.piece == 0 {
                    -self.options.weights[5] / 2.0
                } else {
                    0.0
                };
                for cell in cells(placement.mask) {
                    let bit = 1 << cell;
                    let after = if placement.added[2] & bit != 0 {
                        3.0
                    } else if placement.added[1] & bit != 0 {
                        2.0
                    } else {
                        1.0
                    };
                    value += square[cell] + after;
                }
                (id, value)
            })
            .collect();
        let tie_key = |id| self.catalog.transform_move(id, symmetry);
        let rough = (width * 3).max(24);
        if scores.len() > rough {
            scores.select_nth_unstable_by(rough, |a, b| {
                descending(a.1, b.1).then_with(|| tie_key(a.0).cmp(&tie_key(b.0)))
            });
            scores.truncate(rough);
        }
        for &id in preferred {
            if moves.contains(&id) && !scores.iter().any(|&(candidate, _)| candidate == id) {
                scores.push((id, 0.0));
            }
        }
        let mut candidates: Vec<_> = scores
            .into_iter()
            .map(|(id, _)| {
                let child = game.play(self.catalog, id);
                let score = -terminal_score(&child, 1).unwrap_or_else(|| self.static_score(&child));
                Candidate { id, child, score }
            })
            .collect();
        let priority = |id| {
            preferred
                .iter()
                .position(|&hint| id == hint)
                .unwrap_or(usize::MAX)
        };
        let compare = |a: &Candidate, b: &Candidate| {
            priority(a.id)
                .cmp(&priority(b.id))
                .then(descending(a.score, b.score))
                .then_with(|| tie_key(a.id).cmp(&tie_key(b.id)))
        };
        if candidates.len() > width {
            candidates.select_nth_unstable_by(width, compare);
            candidates.truncate(width);
        }
        candidates.sort_unstable_by(compare);
        candidates
    }

    fn win_in_two(&mut self, game: &State, moves: &[MoveId]) -> Option<MoveId> {
        let deadline = (self.now)() + (self.options.millis * 0.4).min(450.0);
        let budget = (f64::from(self.node_limit) * 0.7).min(2000.0) as u32;
        let timed_out = |nodes| nodes >= budget || (self.now)() >= deadline;
        let mover = game.board.turn;
        'placement: for &id in moves {
            if timed_out(self.nodes) {
                break;
            }
            self.nodes += 1;
            let child = game.play(self.catalog, id);
            if let Some(outcome) = child.outcome {
                if outcome == Outcome::Win(mover) {
                    return Some(id);
                }
                continue;
            }
            let replies = child.legal_moves(self.catalog);
            if child.winning_move(self.catalog, &replies).is_some() {
                continue;
            }
            for reply in replies {
                if timed_out(self.nodes) {
                    break 'placement;
                }
                self.nodes += 1;
                let after = child.play(self.catalog, reply);
                if let Some(outcome) = after.outcome {
                    if outcome != Outcome::Win(mover) {
                        continue 'placement;
                    }
                } else if !after.can_win(self.catalog) {
                    continue 'placement;
                }
            }
            return Some(id);
        }
        None
    }

    fn save(&mut self, key: PositionKey, horizon: Horizon, best: MoveId, score: f64, bound: Bound) {
        self.table.store(Entry {
            key,
            kind: horizon.kind,
            extend: horizon.extend,
            depth: horizon.depth,
            generation: self.generation,
            best,
            // Store the distance from this position. A transposition can be reached
            // at a different ply from the root, for example after a forced pass.
            score: shift_decisive(score, horizon.ply as f64),
            bound,
        });
    }

    fn quiet(&self, game: &State, id: MoveId) -> bool {
        id != PASS && self.catalog.get(id).mask & game.board.visible[game.board.turn ^ 1] == 0
    }

    fn remember_killer(&mut self, ply: usize, id: MoveId) {
        let killers = &mut self.killers[ply];
        if killers[0] != Some(id) {
            *killers = [Some(id), killers[0]];
        }
    }

    fn verified_null_cutoff(
        &mut self,
        game: &State,
        horizon: Horizon,
        beta: f64,
        move_count: usize,
    ) -> Option<bool> {
        if move_count < 24 || beta.abs() >= WIN / 2.0 {
            return Some(false);
        }
        let [black, white] = [
            game.board.stock[..4].iter().sum::<u8>(),
            game.board.stock[4..].iter().sum(),
        ];
        if black.min(white) < 5 || self.static_score(game) < beta + 45.0 {
            return Some(false);
        }
        // This is a synthetic position. The board and stocks stay the same even when
        // a real pass here would be illegal. A legal move must confirm the cutoff.
        let opponent = game.switch_turn();
        if !opponent.can_place(self.catalog, opponent.board.turn) {
            return Some(false);
        }
        let probe = Horizon {
            kind: SearchKind::NullProbe,
            track: false,
            ..horizon.child(horizon.depth - 3)
        };
        let floor = beta.next_down();
        if -self.negamax(&opponent, probe, -beta, -floor)? < beta {
            return Some(false);
        }
        let verify = Horizon {
            depth: horizon.depth - 2,
            kind: SearchKind::Verify,
            track: false,
            ..horizon
        };
        let confirmed = self.negamax(game, verify, floor, beta)? >= beta;
        if confirmed {
            self.statistics.null_cutoffs += 1;
        }
        Some(confirmed)
    }

    fn negamax(
        &mut self,
        game: &State,
        horizon: Horizon,
        mut alpha: f64,
        beta: f64,
    ) -> Option<f64> {
        if self.exhausted() {
            return None;
        }
        self.nodes += 1;
        if horizon.track {
            self.pv[horizon.ply] = Variation::EMPTY;
        }
        if let Some(score) = terminal_score(game, horizon.ply) {
            return Some(score);
        }
        if horizon.depth == 0 {
            if game.can_span_missing_lines() {
                if let Some(id) = game.winning_move(self.catalog, &game.legal_moves(self.catalog)) {
                    if horizon.track {
                        self.pv[horizon.ply] = Variation::prepend(id, Variation::EMPTY);
                    }
                    return Some(win_score(horizon.ply + 1));
                }
            }
            return Some(self.static_score(game));
        }
        let (key, symmetry) = game.board.canonical();
        let entry = self.table.get(key, horizon);
        if !horizon.track {
            if let Some(score) = entry.and_then(|entry| entry.cutoff(horizon, alpha, beta)) {
                self.statistics.table_cutoffs += 1;
                return Some(score);
            }
        }
        let mut moves = game.legal_moves(self.catalog);
        if let Some(id) = game.winning_move(self.catalog, &moves) {
            if horizon.track {
                self.pv[horizon.ply] = Variation::prepend(id, Variation::EMPTY);
            }
            return Some(win_score(horizon.ply + 1));
        }
        // Keep every reply that actually stops an existing one-move bridge attack.
        let defending = retain_defenses(game, self.catalog, &mut moves);
        if moves.is_empty() {
            return Some(-win_score(horizon.ply + 2));
        }
        let narrow = beta <= alpha.next_up();
        let selective = horizon.kind == SearchKind::Main;
        if selective
            && !defending
            && narrow
            && horizon.depth >= 5
            && self.verified_null_cutoff(game, horizon, beta, moves.len())?
        {
            return Some(beta);
        }

        let mut child = horizon.child(horizon.depth - 1);
        if horizon.extend && horizon.depth <= 2 && moves.len() <= 2 {
            child.depth += 1;
            child.extend = false;
            self.statistics.extensions += 1;
        }

        let local = |id| self.catalog.transform_move(id, inverse_symmetry(symmetry));
        let preferred = entry.map(|entry| local(entry.best));
        let killers = if selective {
            self.killers[horizon.ply].map(|id| id.map(local))
        } else {
            [None; 2]
        };
        let width = if defending {
            moves.len()
        } else {
            self.options.width.div_ceil(2).max(4)
        };
        let mut candidates = self.rank(game, &moves, width, &[], symmetry);
        let priority = |id| {
            if Some(id) == preferred {
                3
            } else if Some(id) == killers[0] {
                2
            } else {
                u8::from(Some(id) == killers[1])
            }
        };
        for hint in [killers[1], killers[0], preferred].into_iter().flatten() {
            if let Some(index) = candidates.iter().position(|entry| entry.id == hint) {
                candidates[..=index].rotate_right(1);
            }
        }
        let original_alpha = alpha;
        let mut best = f64::NEG_INFINITY;
        let mut best_move = candidates[0].id;
        for (index, entry) in candidates.iter().enumerate() {
            let mut value;
            if index == 0 || !alpha.is_finite() {
                value = -self.negamax(&entry.child, child, -beta, -alpha)?;
            } else {
                let ceiling = alpha.next_up().min(beta);
                let reduce = selective
                    && !defending
                    && child.depth >= 3
                    && index >= if narrow { 3 } else { 5 }
                    && priority(entry.id) == 0
                    && alpha.abs() < WIN / 2.0
                    && best > -win_score(MAX_PLIES)
                    && self.quiet(game, entry.id)
                    && !entry.child.switch_turn().can_win(self.catalog);
                if reduce {
                    self.statistics.reductions += 1;
                    let reduced = Horizon {
                        depth: child.depth - 1,
                        track: false,
                        ..child
                    };
                    value = -self.negamax(&entry.child, reduced, -ceiling, -alpha)?;
                    if value <= alpha && !decisive(value) {
                        // The reduced score only decides whether to re-search. It
                        // must not become a principal variation or a win/loss score.
                        continue;
                    }
                    self.statistics.researches += 1;
                }
                value = -self.negamax(
                    &entry.child,
                    Horizon {
                        track: false,
                        ..child
                    },
                    -ceiling,
                    -alpha,
                )?;
                if value > alpha && value < beta && ceiling < beta {
                    value = -self.negamax(&entry.child, child, -beta, -alpha)?;
                }
            }
            if value > best {
                best = value;
                best_move = entry.id;
                if horizon.track && value > original_alpha && value < beta {
                    self.pv[horizon.ply] = Variation::prepend(entry.id, self.pv[child.ply]);
                }
            }
            alpha = alpha.max(value);
            if alpha >= beta {
                if selective && self.quiet(game, entry.id) {
                    self.statistics.killer_cutoffs += u32::from(killers.contains(&Some(entry.id)));
                    self.remember_killer(
                        horizon.ply,
                        self.catalog.transform_move(entry.id, symmetry),
                    );
                }
                break;
            }
        }
        let immediate_loss = -win_score(horizon.ply + 2);
        if child.depth == 0
            && best <= immediate_loss
            && best < beta
            && candidates.len() < moves.len()
        {
            for id in moves {
                if candidates.iter().any(|entry| entry.id == id) {
                    continue;
                }
                let value = -self.negamax(
                    &game.play(self.catalog, id),
                    horizon.child(0),
                    -beta,
                    -alpha,
                )?;
                if value > best {
                    best = value;
                    best_move = id;
                    if horizon.track && value > original_alpha && value < beta {
                        self.pv[horizon.ply] = Variation::prepend(id, self.pv[child.ply]);
                    }
                }
                alpha = alpha.max(value);
                if best > immediate_loss || best >= beta {
                    break;
                }
            }
        }
        let bound = if best >= beta {
            Bound::Lower
        } else if best <= original_alpha {
            Bound::Upper
        } else {
            Bound::Exact
        };
        self.save(
            key,
            horizon,
            self.catalog.transform_move(best_move, symmetry),
            best,
            bound,
        );
        Some(best)
    }
}

pub(crate) fn choose(
    game: &State,
    catalog: &Catalog,
    mut options: Options,
    verify_reserve: f64,
    mut report: impl FnMut(Progress),
    now: impl Fn() -> f64,
) -> Result {
    let deadline = now() + options.millis;
    let verification_start = deadline - verify_reserve.min(options.millis);
    let timed = matches!(options.limits, Limits::Timed);
    let line_count = options.multipv.min(MAX_LINES);
    let multipv = line_count > 0;
    let mut preferred = std::mem::take(&mut options.preferred);
    // Each pair of turns must place at least one piece before the game ends.
    let remaining: u32 = game.board.stock.iter().map(|&count| u32::from(count)).sum();
    let (node_limit, max_depth) = match options.limits {
        Limits::Bounded { nodes, depth } => (nodes, depth.min(2 * remaining)),
        Limits::Timed => (u32::MAX, 2 * remaining),
    };
    let mut search = Search {
        catalog,
        options,
        now,
        deadline,
        node_limit,
        nodes: 0,
        table: Table::new(node_limit),
        evaluations: vec![
            None;
            node_limit.clamp(128, TABLE_LIMIT / 2).next_power_of_two() as usize
        ],
        generation: 0,
        killers: [[None; 2]; MAX_PLIES],
        pv: [Variation::EMPTY; MAX_PLIES],
        statistics: Statistics::default(),
    };
    let mut moves = game.legal_moves(catalog);
    if moves.len() <= 1 {
        return Result {
            best: moves.first().copied(),
            lines: if multipv {
                moves.into_iter().map(|id| (vec![id], None)).collect()
            } else {
                Vec::new()
            },
            ..Result::default()
        };
    }
    let immediate = game.winning_move(catalog, &moves);
    if let Some(id) = immediate {
        if !multipv {
            return Result {
                best: Some(id),
                nodes: 1,
                depth: 1,
                score: Some(WIN),
                ..Result::default()
            };
        }
        preferred.retain(|&hint| hint != id);
        preferred.insert(0, id);
    }
    if !multipv
        && node_limit >= 1500
        && game.ply >= 8
        && connection_cost(game, game.board.turn) <= 4
    {
        if let Some(id) = search.win_in_two(game, &moves) {
            return Result {
                best: Some(id),
                nodes: search.nodes,
                depth: 3,
                score: Some(WIN),
                ..Result::default()
            };
        }
    }
    let first_legal = moves[0];
    let all_moves = if multipv && immediate.is_none() {
        moves.clone()
    } else {
        Vec::new()
    };
    let defending = immediate.is_none() && retain_defenses(game, catalog, &mut moves);
    if !multipv && moves.is_empty() {
        return Result {
            best: Some(first_legal),
            nodes: search.nodes,
            depth: 2,
            score: Some(-WIN),
            ..Result::default()
        };
    }
    let width = search.options.width.max(line_count);
    let root_width = if defending {
        moves.len()
    } else if multipv {
        width * 8
    } else {
        width
    };
    let symmetry = if multipv { game.board.canonical().1 } else { 0 };
    let mut root = search.rank(game, &moves, root_width, &preferred, symmetry);
    if multipv {
        let mut seen = HashSet::new();
        root.retain(|entry| seen.insert(entry.child.symmetry_key()));
        if !defending {
            root.truncate(width);
        } else if root.len() < line_count {
            // MultiPV may include proven immediate losses to fill the requested lines.
            let needed = line_count - root.len();
            root.extend(
                search
                    .rank(game, &all_moves, width * 8, &preferred, symmetry)
                    .into_iter()
                    .filter(|entry| seen.insert(entry.child.symmetry_key()))
                    .take(needed),
            );
        }
    }
    let mut principal = root[0].id;
    let mut score = None;
    let mut completed_depth = 0;
    let mut completed_lines: Vec<(Variation, f64)> = Vec::new();
    for horizon in 1..=max_depth {
        if search.exhausted() {
            break;
        }
        search.generation = horizon;
        for id in completed_lines
            .iter()
            .rev()
            .map(|(line, _)| line.moves[0])
            .chain([principal])
        {
            let index = root
                .iter()
                .position(|candidate| candidate.id == id)
                .unwrap();
            root[..=index].rotate_right(1);
        }
        let mut best = f64::NEG_INFINITY;
        let mut candidate = principal;
        let mut completed = true;
        let mut lines: Vec<(Variation, f64)> = Vec::new();
        for (index, entry) in root.iter().enumerate() {
            let progress = |score, nodes| Progress::Root {
                depth: horizon,
                id: entry.id,
                index: index + 1,
                total: root.len(),
                nodes,
                score,
            };
            report(progress(None, search.nodes));
            let cutoff = if multipv {
                lines
                    .get(line_count - 1)
                    .map_or(f64::NEG_INFINITY, |line| line.1)
            } else {
                best
            };
            let child = Horizon {
                depth: horizon - 1,
                ply: 1,
                extend: true,
                kind: SearchKind::Main,
                track: multipv,
            };
            let result = if !cutoff.is_finite() {
                search.negamax(&entry.child, child, f64::NEG_INFINITY, -cutoff)
            } else {
                let probe = search.negamax(
                    &entry.child,
                    Horizon {
                        track: false,
                        ..child
                    },
                    -cutoff.next_up(),
                    -cutoff,
                );
                match probe {
                    Some(value) if -value > cutoff => {
                        search.negamax(&entry.child, child, f64::NEG_INFINITY, -cutoff)
                    }
                    _ => probe,
                }
            };
            let Some(reply) = result else {
                completed = false;
                break;
            };
            report(progress(Some((-reply, -reply <= cutoff)), search.nodes));
            if -reply > best {
                best = -reply;
                candidate = entry.id;
            }
            // A fail-low only supplies an upper bound. Every retained line exceeded the cutoff.
            if multipv && -reply > cutoff {
                let index = lines.partition_point(|line| line.1 >= -reply);
                lines.insert(
                    index,
                    (Variation::prepend(entry.id, search.pv[child.ply]), -reply),
                );
                lines.truncate(line_count);
            }
            if !multipv && !timed && best >= win_score(1) {
                break;
            }
        }
        if !completed {
            if completed_depth == 0 && best > f64::NEG_INFINITY {
                principal = candidate;
                score = Some(best);
            }
            break;
        }
        principal = candidate;
        score = Some(best);
        completed_depth = horizon;
        completed_lines = lines;
        report(Progress::Depth {
            depth: horizon,
            nodes: search.nodes,
            lines: &completed_lines,
        });
        if timed && verify_reserve > 0.0 {
            search.deadline = if decisive(best) {
                verification_start
            } else {
                deadline
            };
        }
        // A bounded search can accept a win. A loss merits a deeper search and
        // consideration of the remaining legal root replies.
        if !multipv && !timed && best > 0.0 && decisive(best) {
            break;
        }
        if !multipv
            && root.len() < moves.len()
            && best < 0.0
            && decisive(best)
            && horizon < max_depth
            && !search.exhausted()
        {
            let searched: HashSet<_> = root.iter().map(|entry| entry.id).collect();
            root.extend(
                search
                    .rank(game, &moves, moves.len(), &[], symmetry)
                    .into_iter()
                    .filter(|entry| !searched.contains(&entry.id)),
            );
        }
    }
    if !multipv && score.is_some_and(|value| value <= -win_score(2)) && completed_depth == 1 {
        for id in moves {
            if search.exhausted() {
                break;
            }
            search.nodes += 1;
            let child = game.play(catalog, id);
            let value = if let Some(value) = terminal_score(&child, 1) {
                -value
            } else if child.can_win(catalog) {
                -win_score(2)
            } else {
                -search.static_score(&child)
            };
            if score.is_some_and(|current| value > current) {
                principal = id;
                score = child.outcome.map(|_| value);
            }
            if value > -win_score(2) {
                break;
            }
        }
    }
    Result {
        best: Some(principal),
        nodes: search.nodes,
        depth: completed_depth,
        score: score.map(display_score),
        lines: completed_lines
            .into_iter()
            .map(|(line, score)| (line.moves().to_vec(), Some(display_score(score))))
            .collect(),
        statistics: search.statistics,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::INPUT_BYTES;

    #[test]
    fn table_checks_bounds_depth_collisions_and_search_context() {
        let catalog = Catalog::new();
        let mut bytes = [0; INPUT_BYTES];
        bytes[CELLS..CELLS + 8].copy_from_slice(&[4, 4, 4, 2, 4, 4, 4, 2]);
        let game = State::from_bytes(&bytes, &catalog).unwrap();
        let horizon = Horizon {
            depth: 4,
            ply: 2,
            kind: SearchKind::Main,
            extend: true,
            track: false,
        };
        let entry = Entry {
            key: game.board,
            kind: horizon.kind,
            extend: true,
            depth: 5,
            generation: 5,
            best: game.legal_moves(&catalog)[0],
            score: 30.0,
            bound: Bound::Lower,
        };
        assert_eq!(entry.cutoff(horizon, 10.0, 20.0), Some(30.0));
        assert_eq!(entry.cutoff(horizon, 10.0, 35.0), None);
        let upper = Entry {
            bound: Bound::Upper,
            ..entry
        };
        assert_eq!(upper.cutoff(horizon, 35.0, 45.0), Some(30.0));
        assert_eq!(upper.cutoff(horizon, 25.0, 35.0), None);
        let exact = Entry {
            bound: Bound::Exact,
            ..entry
        };
        assert_eq!(
            exact.cutoff(
                Horizon {
                    depth: 6,
                    ..horizon
                },
                10.0,
                40.0
            ),
            None
        );
        assert_eq!(
            Entry {
                score: WIN,
                ..exact
            }
            .cutoff(horizon, 10.0, 40.0),
            None
        );
        for sign in [-1.0, 1.0] {
            let stored = Entry {
                score: shift_decisive(sign * win_score(5), 2.0),
                ..exact
            };
            assert_eq!(
                stored.cutoff(
                    Horizon {
                        ply: 4,
                        depth: 5,
                        ..horizon
                    },
                    f64::NEG_INFINITY,
                    f64::INFINITY,
                ),
                Some(sign * win_score(7))
            );
        }

        let mut table = Table { slots: vec![None] };
        table.store(exact);
        table.store(Entry {
            depth: 4,
            score: 12.0,
            ..entry
        });
        assert_eq!(table.get(game.board, horizon).unwrap().score, 30.0);
        assert!(table.get(game.switch_turn().board, horizon).is_none());
        assert!(table
            .get(
                game.board,
                Horizon {
                    kind: SearchKind::Verify,
                    ..horizon
                }
            )
            .is_none());
        assert!(table
            .get(
                game.board,
                Horizon {
                    kind: SearchKind::NullProbe,
                    ..horizon
                }
            )
            .is_none());
        assert!(table
            .get(
                game.board,
                Horizon {
                    extend: false,
                    ..horizon
                }
            )
            .is_none());
    }

    fn dijkstra(game: &State, color: usize) -> u16 {
        use std::{cmp::Reverse, collections::BinaryHeap};

        let cost = |cell: usize| {
            let bit = 1 << cell;
            if game.board.visible[color] & bit != 0 {
                return 0;
            }
            match game.height(cell) {
                0 => 1,
                1 => 2,
                2 if game.board.stock[4 * color] > 0 => 4,
                _ => 15,
            }
        };
        let mut best = CONNECTION_LIMIT as u16;
        for (sources, targets) in AXES {
            let mut distance = [u16::MAX; CELLS];
            let mut pending = BinaryHeap::new();
            for cell in cells(sources) {
                distance[cell] = cost(cell);
                pending.push(Reverse((distance[cell], cell)));
            }
            while let Some(Reverse((score, cell))) = pending.pop() {
                if score >= best {
                    break;
                }
                if score != distance[cell] {
                    continue;
                }
                if targets & (1 << cell) != 0 {
                    best = score;
                    break;
                }
                for next in cells(neighbors(1 << cell)) {
                    let next_score = score + cost(next);
                    if next_score < distance[next] {
                        distance[next] = next_score;
                        pending.push(Reverse((next_score, next)));
                    }
                }
            }
        }
        best
    }

    #[test]
    fn bitboard_connection_cost_matches_dijkstra() {
        let catalog = Catalog::new();
        let mut random = 1341_u32;
        for sample in 0..512 {
            let mut input = [0; INPUT_BYTES];
            input[CELLS..CELLS + 8].copy_from_slice(&[4, 4, 4, 2, 4, 4, 4, 2]);
            input[CELLS] = if sample & 1 == 0 { 0 } else { 4 };
            input[CELLS + 4] = if sample & 2 == 0 { 0 } else { 4 };
            for value in &mut input[..CELLS] {
                random = random.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let color = 1 + ((random >> 31) as u8);
                let height = 1 + ((random >> 24) as u8 % 3);
                if (random >> 16) as u8 & 127 < (sample / 4) as u8 {
                    *value = (height << 2) | color;
                }
            }
            let game = State::from_bytes(&input, &catalog).unwrap();
            for color in 0..2 {
                assert_eq!(connection_cost(&game, color), dijkstra(&game, color));
            }
        }
    }
}
