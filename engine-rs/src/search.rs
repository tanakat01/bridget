use std::{cmp::Ordering, collections::HashMap};

use crate::board::{
    bridges, cells, neighbors, Catalog, MoveId, Outcome, PositionKey, State, AXES, CELLS, PASS,
};

const WIN: f64 = 20_000.0;
const TIMED_MOVE_CACHE_LIMIT: usize = 262_144;

#[derive(Clone, Copy)]
pub(crate) enum Limits {
    Bounded { nodes: u32, depth: u32 },
    Timed { preferred: Option<MoveId> },
}

pub(crate) struct Options {
    pub(crate) limits: Limits,
    pub(crate) millis: f64,
    pub(crate) width: usize,
    pub(crate) weights: [f64; 6],
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Result {
    pub(crate) best: Option<MoveId>,
    pub(crate) nodes: u32,
    pub(crate) depth: u32,
    pub(crate) score: Option<f64>,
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

fn evaluate(game: &State, catalog: &Catalog, weights: [f64; 6]) -> f64 {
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
    let features = [
        f64::from(connection_cost(game, 1)) - f64::from(connection_cost(game, 0)),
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
    let score = score.clamp(-WIN / 2.0, WIN / 2.0);
    if game.board.turn == 0 {
        score
    } else {
        -score
    }
}

fn terminal_score(game: &State) -> Option<f64> {
    game.outcome.map(|outcome| match outcome {
        Outcome::Win(winner) if winner == game.board.turn => WIN,
        Outcome::Win(_) => -WIN,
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

fn defenses(game: &State, catalog: &Catalog, mut moves: Vec<MoveId>) -> Vec<MoveId> {
    if game.ply < 3 {
        return moves;
    }
    let mut enemy = *game;
    enemy.board.turn ^= 1;
    let visible = enemy.board.visible[enemy.board.turn];
    let mut attacks = Vec::new();
    let enemy_moves = enemy.legal_moves(catalog);
    for id in enemy.winning_moves(catalog, &enemy_moves) {
        let mask = catalog.get(id).mask;
        if !attacks.contains(&mask) {
            attacks.push(mask);
        }
    }
    if !attacks.is_empty() {
        moves.retain(|&id| {
            let mask = catalog.get(id).mask;
            let remaining = visible & !mask;
            // A placement that shares a column no longer fits after the column grows.
            id != PASS
                && !attacks
                    .iter()
                    .any(|&attack| mask & attack == 0 && bridges(remaining | attack))
        });
    }
    moves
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

struct Search<'a, F> {
    catalog: &'a Catalog,
    options: Options,
    now: F,
    deadline: f64,
    node_limit: u32,
    nodes: u32,
    previous: HashMap<PositionKey, MoveId>,
}

impl<F: Fn() -> f64> Search<'_, F> {
    fn exhausted(&self) -> bool {
        self.nodes >= self.node_limit || (self.now)() >= self.deadline
    }

    fn rank(
        &self,
        game: &State,
        moves: &[MoveId],
        width: usize,
        preferred: Option<MoveId>,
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
        let rough = (width * 3).max(24);
        if scores.len() > rough {
            scores.select_nth_unstable_by(rough, |a, b| descending(a.1, b.1).then(a.0.cmp(&b.0)));
            scores.truncate(rough);
        }
        if let Some(id) = preferred {
            if moves.contains(&id) && !scores.iter().any(|&(candidate, _)| candidate == id) {
                scores.push((id, 0.0));
            }
        }
        let mut candidates: Vec<_> = scores
            .into_iter()
            .map(|(id, _)| {
                let child = game.play(self.catalog, id);
                let score = -terminal_score(&child)
                    .unwrap_or_else(|| evaluate(&child, self.catalog, self.options.weights));
                Candidate { id, child, score }
            })
            .collect();
        candidates.sort_unstable_by(|a, b| {
            (Some(b.id) == preferred)
                .cmp(&(Some(a.id) == preferred))
                .then(descending(a.score, b.score))
                .then(a.id.cmp(&b.id))
        });
        candidates.truncate(width);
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

    fn negamax(&mut self, game: &State, remaining: u32, mut alpha: f64, beta: f64) -> Option<f64> {
        if self.exhausted() {
            return None;
        }
        self.nodes += 1;
        if let Some(score) = terminal_score(game) {
            return Some(score);
        }
        if remaining == 0 {
            return Some(if game.can_win(self.catalog) {
                WIN
            } else {
                evaluate(game, self.catalog, self.options.weights)
            });
        }
        let moves = game.legal_moves(self.catalog);
        if game.winning_move(self.catalog, &moves).is_some() {
            return Some(WIN);
        }
        let previous = self.previous.get(&game.board).copied();
        let width = self.options.width.div_ceil(2).max(4);
        let candidates = self.rank(game, &moves, width, previous);
        let mut best = f64::NEG_INFINITY;
        let mut best_move = candidates[0].id;
        for entry in &candidates {
            let value = -self.negamax(&entry.child, remaining - 1, -beta, -alpha)?;
            if value > best {
                best = value;
                best_move = entry.id;
            }
            alpha = alpha.max(value);
            if alpha >= beta {
                break;
            }
        }
        if remaining == 1 && best == -WIN && beta > -WIN && candidates.len() < moves.len() {
            for id in moves {
                if candidates.iter().any(|entry| entry.id == id) {
                    continue;
                }
                let child = game.play(self.catalog, id);
                let value = -self.negamax(&child, 0, -beta, -alpha)?;
                if value > best {
                    best = value;
                    best_move = id;
                    break;
                }
            }
        }
        if !matches!(self.options.limits, Limits::Timed { .. })
            || self.previous.len() < TIMED_MOVE_CACHE_LIMIT
            || previous.is_some()
        {
            self.previous.insert(game.board, best_move);
        }
        Some(best)
    }
}

pub(crate) fn choose(
    game: &State,
    catalog: &Catalog,
    options: Options,
    now: impl Fn() -> f64,
) -> Result {
    let deadline = now() + options.millis;
    let timed = matches!(options.limits, Limits::Timed { .. });
    let (node_limit, max_depth, preferred) = match options.limits {
        Limits::Bounded { nodes, depth } => (nodes, depth, None),
        Limits::Timed { preferred } => {
            // Each pair of turns must place at least one piece before the game ends.
            let remaining: u32 = game.board.stock.iter().map(|&count| u32::from(count)).sum();
            (u32::MAX, 2 * remaining, preferred)
        }
    };
    let mut search = Search {
        catalog,
        options,
        now,
        deadline,
        node_limit,
        nodes: 0,
        previous: HashMap::new(),
    };
    let moves = game.legal_moves(catalog);
    if moves.len() <= 1 {
        return Result {
            best: moves.first().copied(),
            ..Result::default()
        };
    }
    if let Some(id) = game.winning_move(catalog, &moves) {
        return Result {
            best: Some(id),
            nodes: 1,
            depth: 1,
            score: Some(WIN),
        };
    }
    if node_limit >= 1500 && game.ply >= 8 && connection_cost(game, game.board.turn) <= 4 {
        if let Some(id) = search.win_in_two(game, &moves) {
            return Result {
                best: Some(id),
                nodes: search.nodes,
                depth: 3,
                score: Some(WIN),
            };
        }
    }
    let first_legal = moves[0];
    let moves = defenses(game, catalog, moves);
    if moves.is_empty() {
        return Result {
            best: Some(first_legal),
            nodes: search.nodes,
            depth: 2,
            score: Some(-WIN),
        };
    }
    let mut root = search.rank(game, &moves, search.options.width, preferred);
    let mut principal = root[0].id;
    let mut score = None;
    let mut completed_depth = 0;
    for horizon in 1..=max_depth {
        if search.exhausted() {
            break;
        }
        let previous = root
            .iter()
            .position(|candidate| candidate.id == principal)
            .unwrap();
        root[..=previous].rotate_right(1);
        let mut best = f64::NEG_INFINITY;
        let mut candidate = principal;
        let mut completed = true;
        for entry in &root {
            let Some(reply) = search.negamax(&entry.child, horizon - 1, f64::NEG_INFINITY, -best)
            else {
                completed = false;
                break;
            };
            if -reply > best {
                best = -reply;
                candidate = entry.id;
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
        // A win score from the width-limited search is provisional at greater depths.
        if !timed && best.abs() == WIN {
            break;
        }
    }
    if score == Some(-WIN) && completed_depth == 1 {
        for id in moves {
            if search.exhausted() {
                break;
            }
            if root.iter().any(|entry| entry.id == id) {
                continue;
            }
            search.nodes += 1;
            let child = game.play(catalog, id);
            if child.outcome.is_some() || !child.can_win(catalog) {
                principal = id;
                score = Some(
                    -terminal_score(&child)
                        .unwrap_or_else(|| evaluate(&child, catalog, search.options.weights)),
                );
                break;
            }
        }
    }
    Result {
        best: Some(principal),
        nodes: search.nodes,
        depth: completed_depth,
        score,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::INPUT_BYTES;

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
