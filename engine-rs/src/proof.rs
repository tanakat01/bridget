use std::collections::HashMap;

use crate::board::{Catalog, MoveId, Outcome, PositionKey, State, PASS};

const MAX_ENTRIES: usize = 1 << 20;
const UNKNOWN: [i8; 2] = [-1, 1];

pub(crate) struct Verification {
    pub(crate) bounds: [i8; 2],
    pub(crate) move_bounds: [i8; 2],
    pub(crate) witness: MoveId,
    pub(crate) nodes: u32,
}

struct Solver<'a, F> {
    catalog: &'a Catalog,
    table: HashMap<PositionKey, [i8; 2]>,
    now: F,
    deadline: f64,
    node_limit: u32,
    nodes: u32,
}

fn terminal(game: &State) -> Option<i8> {
    game.outcome.map(|result| match result {
        Outcome::Draw => 0,
        Outcome::Win(color) if color == game.board.turn => 1,
        Outcome::Win(_) => -1,
    })
}

impl<F: Fn() -> f64> Solver<'_, F> {
    fn save(&mut self, key: PositionKey, target: i8, reached: bool) {
        if self.table.len() >= MAX_ENTRIES && !self.table.contains_key(&key) {
            return;
        }
        let bounds = self.table.entry(key).or_insert(UNKNOWN);
        if reached {
            bounds[0] = bounds[0].max(target);
        } else {
            bounds[1] = bounds[1].min(target - 1);
        }
        debug_assert!(bounds[0] <= bounds[1]);
    }

    // Test value >= target. The only targets are a win (1) and avoiding a loss (0).
    // An opponent reply refutes the move if it reaches 1 - target.
    fn reaches(
        &mut self,
        game: &State,
        target: i8,
        witness: &mut Option<MoveId>,
        preferred: Option<MoveId>,
    ) -> Option<bool> {
        if self.nodes >= self.node_limit || (self.nodes % 128 == 0 && (self.now)() >= self.deadline)
        {
            return None;
        }
        self.nodes += 1;
        if let Some(value) = terminal(game) {
            return Some(value >= target);
        }
        let key = game.symmetry_key();
        // Calls for the initial position must return an actual witness move.
        if preferred.is_none() {
            if let Some(&[lower, upper]) = self.table.get(&key) {
                if lower >= target || upper < target {
                    return Some(lower >= target);
                }
            }
        }
        let moves = game.legal_moves(self.catalog);
        if let Some(id) = game.winning_move(self.catalog, &moves) {
            self.save(key, 1, true);
            *witness = Some(id);
            return Some(true);
        }
        let mover = game.board.turn;
        let opponent_visible = game.board.visible[mover ^ 1];
        let mut candidates = Vec::with_capacity(moves.len());
        for id in moves {
            let child = game.play(self.catalog, id);
            if let Some(value) = terminal(&child) {
                if -value >= target {
                    self.save(key, target, true);
                    *witness = Some(id);
                    return Some(true);
                }
                continue;
            }
            let edges = child.edges();
            let edge_diff = edges[mover] as i32 - edges[mover ^ 1] as i32;
            let covers = if id == PASS {
                0
            } else {
                (self.catalog.get(id).mask & opponent_visible).count_ones() as i32
            };
            let visible = child.board.visible;
            let coverage =
                visible[mover].count_ones() as i32 - visible[mover ^ 1].count_ones() as i32;
            candidates.push((id, child, 12 * edge_diff + 6 * covers + coverage));
        }
        // Ordering may use heuristics. Every legal reply remains available.
        candidates.sort_unstable_by_key(|&(id, _, rank)| (Some(id) != preferred, -rank, id));
        for (id, child, _) in candidates {
            if !self.reaches(&child, 1 - target, &mut None, None)? {
                self.save(key, target, true);
                *witness = Some(id);
                return Some(true);
            }
        }
        self.save(key, target, false);
        Some(false)
    }
}

pub(crate) fn verify(
    game: &State,
    catalog: &Catalog,
    preferred: MoveId,
    winning_claim: bool,
    nodes: u32,
    millis: f64,
    now: impl Fn() -> f64,
) -> Verification {
    let deadline = now() + millis;
    let mut solver = Solver {
        catalog,
        table: HashMap::new(),
        now,
        deadline,
        node_limit: nodes,
        nodes: 0,
    };
    let mut result = Verification {
        bounds: UNKNOWN,
        move_bounds: UNKNOWN,
        witness: preferred,
        nodes: 0,
    };

    if winning_claim {
        let child = game.play(catalog, preferred);
        match solver.reaches(&child, 0, &mut None, None) {
            Some(false) => {
                result.bounds = [1, 1];
                result.move_bounds = [1, 1];
            }
            Some(true) => result.move_bounds[1] = 0,
            None => {}
        }
    }
    if result.bounds == UNKNOWN {
        let mut witness = None;
        match solver.reaches(game, 0, &mut witness, Some(preferred)) {
            Some(false) => {
                result.bounds = [-1, -1];
                result.move_bounds = [-1, -1];
            }
            Some(true) => {
                let safe = witness.expect("a non-losing move has a witness");
                result.bounds[0] = 0;
                result.move_bounds = [
                    0,
                    if safe == preferred {
                        result.move_bounds[1]
                    } else {
                        1
                    },
                ];
                result.witness = safe;
                match solver.reaches(game, 1, &mut witness, Some(safe)) {
                    Some(false) => {
                        result.bounds[1] = 0;
                        result.move_bounds[1] = 0;
                    }
                    Some(true) => {
                        result.bounds = [1, 1];
                        result.move_bounds = [1, 1];
                        result.witness = witness.expect("a winning move has a witness");
                    }
                    None => {}
                }
            }
            None => {}
        }
    }
    result.nodes = solver.nodes;
    result
}
