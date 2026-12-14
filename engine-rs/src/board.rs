pub(crate) const CELLS: usize = 64;
pub(crate) const INPUT_BYTES: usize = CELLS + 8 + 2;
pub(crate) const PASS: MoveId = 0;
pub(crate) type MoveId = u16;
pub(crate) const SYMMETRIES: usize = 8;

pub(crate) fn inverse_symmetry(symmetry: usize) -> usize {
    if symmetry == 5 || symmetry == 6 {
        symmetry ^ 3
    } else {
        symmetry
    }
}

fn transpose(mut bits: u64) -> u64 {
    for (shift, mask) in [
        (7, 0x00aa_00aa_00aa_00aa),
        (14, 0x0000_cccc_0000_cccc),
        (28, 0x0000_0000_f0f0_f0f0),
    ] {
        let swap = (bits ^ (bits >> shift)) & mask;
        bits ^= swap ^ (swap << shift);
    }
    bits
}

fn mirror(mut bits: u64) -> u64 {
    for (shift, mask) in [
        (1, 0x5555_5555_5555_5555),
        (2, 0x3333_3333_3333_3333),
        (4, 0x0f0f_0f0f_0f0f_0f0f),
    ] {
        let swap = (bits ^ (bits >> shift)) & mask;
        bits ^= swap ^ (swap << shift);
    }
    bits
}

fn transform(mut bits: u64, symmetry: usize) -> u64 {
    if symmetry & 4 != 0 {
        bits = transpose(bits);
    }
    if symmetry & 1 != 0 {
        bits = mirror(bits);
    }
    if symmetry & 2 != 0 {
        bits = bits.swap_bytes();
    }
    bits
}

fn plane_symmetries(bits: u64) -> [u64; SYMMETRIES] {
    let x = mirror(bits);
    let diagonal = transpose(bits);
    let dx = mirror(diagonal);
    [
        bits,
        x,
        bits.swap_bytes(),
        x.swap_bytes(),
        diagonal,
        dx,
        diagonal.swap_bytes(),
        dx.swap_bytes(),
    ]
}

const NORTH: u64 = 0xff;
const SOUTH: u64 = NORTH << 56;
const WEST: u64 = 0x0101_0101_0101_0101;
const EAST: u64 = WEST << 7;
const BORDER: u64 = NORTH | SOUTH | WEST | EAST;
const STOCK: [u8; 8] = [4, 4, 4, 2, 4, 4, 4, 2];
const FILES: u16 = 0x00ff;
const RANKS: u16 = 0xff00;
pub(crate) const CATALOG_BYTES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/catalog.bin"));

pub(crate) const AXES: [(u64, u64); 2] = [(NORTH, SOUTH), (WEST, EAST)];

pub(crate) fn neighbors(cells: u64) -> u64 {
    ((cells & !EAST) << 1) | ((cells & !WEST) >> 1) | (cells << 8) | (cells >> 8)
}

pub(crate) fn cells(mut mask: u64) -> impl Iterator<Item = usize> {
    std::iter::from_fn(move || {
        if mask == 0 {
            return None;
        }
        let cell = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        Some(cell)
    })
}

pub(crate) fn bridges(bits: u64) -> bool {
    AXES.into_iter().any(|(from, to)| {
        if bits & from == 0 || bits & to == 0 {
            return false;
        }
        let mut flood = bits & from;
        while flood & to == 0 {
            let expanded = flood | (neighbors(flood) & bits);
            if expanded == flood {
                return false;
            }
            flood = expanded;
        }
        true
    })
}

fn occupied_lines(bits: u64) -> u16 {
    let files = bits | (bits >> 32);
    let files = files | (files >> 16);
    let files = (files | (files >> 8)) as u16 & FILES;
    let ranks = bits | (bits >> 4);
    let ranks = ranks | (ranks >> 2);
    // Collapse each nonempty rank to its first bit, then gather the eight bits in one byte.
    let ranks = ((ranks | (ranks >> 1)) & WEST).wrapping_mul(0x0102_0408_1020_4080);
    files | ((ranks >> 48) as u16 & RANKS)
}

fn fits_three_lines(mask: u16) -> bool {
    mask == 0 || mask >> mask.trailing_zeros() <= 0b111
}

fn missing_lines_for_bridge(visible: u64) -> Option<u16> {
    let missing = !occupied_lines(visible);
    // A bridge touches every line of its axis. An L, S, T or O spans at most three.
    (fits_three_lines(missing & FILES) || fits_three_lines(missing & RANKS)).then_some(missing)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Win(usize),
    Draw,
}

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
pub(crate) struct PositionKey {
    layers: [u64; 3],
    pub(crate) visible: [u64; 2],
    pub(crate) stock: [u8; 8],
    pub(crate) turn: usize,
}

impl PositionKey {
    pub(crate) fn canonical(self) -> (Self, usize) {
        let mut tied = 0xff_u8;
        let mut result = self;
        let original = self.layers.into_iter().chain(self.visible);
        let output = result.layers.iter_mut().chain(result.visible.iter_mut());
        for (bits, out) in original.zip(output) {
            if bits == 0 || bits == u64::MAX {
                continue;
            }
            if tied.is_power_of_two() {
                *out = transform(bits, tied.trailing_zeros() as usize);
                continue;
            }
            let mut best = u64::MAX;
            let mut next = 0;
            for (symmetry, candidate) in plane_symmetries(bits).into_iter().enumerate() {
                let bit = 1 << symmetry;
                if tied & bit == 0 {
                    continue;
                }
                if candidate < best {
                    best = candidate;
                    next = 0;
                }
                if candidate == best {
                    next |= bit;
                }
            }
            tied = next;
            *out = best;
        }
        (result, tied.trailing_zeros() as usize)
    }

    pub(crate) fn table_hash(self) -> u64 {
        let [floor, middle, high] = self.layers;
        let [black, white] = self.visible;
        let stock = u64::from_le_bytes(self.stock).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        let hash = floor
            ^ middle.rotate_left(13)
            ^ high.rotate_left(29)
            ^ black.rotate_left(41)
            ^ white.rotate_left(53)
            ^ stock
            ^ (self.turn as u64).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        let hash = (hash ^ (hash >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        let hash = (hash ^ (hash >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        hash ^ (hash >> 31)
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct State {
    pub(crate) board: PositionKey,
    pub(crate) ply: u8,
    pub(crate) outcome: Option<Outcome>,
}

impl State {
    pub(crate) fn from_bytes(bytes: &[u8; INPUT_BYTES], catalog: &Catalog) -> Option<Self> {
        let mut board = PositionKey {
            layers: [0; 3],
            visible: [0; 2],
            stock: bytes[CELLS..CELLS + 8].try_into().ok()?,
            turn: bytes[CELLS + 8].into(),
        };
        if board.turn > 1
            || bytes[CELLS + 9] > 56
            || board
                .stock
                .iter()
                .zip(STOCK)
                .any(|(&count, max)| count > max)
        {
            return None;
        }
        for (cell, &value) in bytes[..CELLS].iter().enumerate() {
            let color = value & 3;
            let height = usize::from(value >> 2);
            if height > 3 || color > 2 || (height == 0) != (color == 0) {
                return None;
            }
            if height > 0 {
                let bit = 1 << cell;
                board.visible[usize::from(color - 1)] |= bit;
                for layer in &mut board.layers[..height] {
                    *layer |= bit;
                }
            }
        }
        let mut state = Self {
            board,
            ply: bytes[CELLS + 9],
            outcome: None,
        };
        state.finish_if_terminal(catalog, state.board.turn ^ 1);
        Some(state)
    }

    #[cfg(test)]
    pub(crate) fn height(&self, cell: usize) -> usize {
        let bit = 1 << cell;
        self.board
            .layers
            .iter()
            .filter(|&&layer| layer & bit != 0)
            .count()
    }

    pub(crate) fn edges(self) -> [u32; 2] {
        self.board
            .visible
            .map(|visible| (visible & BORDER).count_ones())
    }

    pub(crate) fn symmetry_key(&self) -> PositionKey {
        self.board.canonical().0
    }

    pub(crate) fn exact_heights(&self) -> [u64; 3] {
        let [floor, middle, high] = self.board.layers;
        [!floor, floor & !middle, middle & !high]
    }

    pub(crate) fn legal_moves(&self, catalog: &Catalog) -> Vec<MoveId> {
        if self.outcome.is_some() {
            return Vec::new();
        }
        let heights = self.exact_heights();
        let stock = &self.board.stock[self.board.turn * 4..];
        let mut moves = Vec::with_capacity(256);
        for (&count, orientations) in stock.iter().zip(&catalog.orientations) {
            if count > 0 {
                for orientation in orientations {
                    for anchor in cells(orientation.matching_anchors(&heights)) {
                        moves.push(orientation.move_id(anchor));
                    }
                }
            }
        }
        if moves.is_empty() {
            moves.push(PASS);
        }
        moves
    }

    pub(crate) fn can_place(&self, catalog: &Catalog, color: usize) -> bool {
        let heights = self.exact_heights();
        self.board.stock[color * 4..]
            .iter()
            .zip(&catalog.orientations)
            .any(|(&count, orientations)| {
                count > 0
                    && orientations
                        .iter()
                        .any(|orientation| orientation.matching_anchors(&heights) != 0)
            })
    }

    pub(crate) fn secure_cells(&self, catalog: &Catalog) -> [u64; 2] {
        let mut secure = self.board.visible;
        let heights = self.exact_heights();
        let [floor, middle, high] = self.board.layers;
        let allowed = [!floor, !middle, !high];
        let raised = heights[1] | heights[2];
        for (piece, orientations) in catalog.orientations.iter().enumerate() {
            let black_targets = if self.board.stock[piece] > 0 {
                secure[1] & raised
            } else {
                0
            };
            let white_targets = if self.board.stock[4 + piece] > 0 {
                secure[0] & raised
            } else {
                0
            };
            if black_targets | white_targets == 0 {
                continue;
            }
            let mut coverable = 0;
            for orientation in orientations {
                let raised = &orientation.requirements[orientation.ground_columns..];
                if raised.is_empty() {
                    continue;
                }
                // Other columns may gain support later, so only upper bounds apply there.
                let anchors = orientation.matching_anchors(&allowed);
                for &(height, offset) in raised {
                    coverable |= (anchors << offset) & heights[height];
                }
            }
            secure[0] &= !(coverable & white_targets);
            secure[1] &= !(coverable & black_targets);
        }
        secure
    }

    pub(crate) fn winning_move(&self, catalog: &Catalog, moves: &[MoveId]) -> Option<MoveId> {
        self.winning_moves(catalog, moves).next()
    }

    pub(crate) fn can_win(&self, catalog: &Catalog) -> bool {
        self.can_span_missing_lines()
            && self
                .winning_move(catalog, &self.legal_moves(catalog))
                .is_some()
    }

    pub(crate) fn can_win_touching(&self, catalog: &Catalog, columns: u64) -> bool {
        let visible = self.board.visible[self.board.turn];
        let Some(missing) = missing_lines_for_bridge(visible).filter(|_| self.outcome.is_none())
        else {
            return false;
        };
        let heights = self.exact_heights();
        self.board.stock[self.board.turn * 4..]
            .iter()
            .zip(&catalog.orientations)
            .any(|(&count, orientations)| {
                count > 0
                    && orientations.iter().any(|orientation| {
                        let touching = orientation
                            .requirements
                            .iter()
                            .fold(0, |anchors, &(_, offset)| anchors | (columns >> offset));
                        cells(orientation.matching_anchors(&heights) & touching).any(|anchor| {
                            catalog
                                .get(orientation.move_id(anchor))
                                .completes_bridge(visible, missing)
                        })
                    })
            })
    }

    pub(crate) fn can_span_missing_lines(&self) -> bool {
        missing_lines_for_bridge(self.board.visible[self.board.turn]).is_some()
    }

    pub(crate) fn switch_turn(&self) -> Self {
        let mut other = *self;
        other.board.turn ^= 1;
        other
    }

    pub(crate) fn winning_moves<'a>(
        &self,
        catalog: &'a Catalog,
        moves: &'a [MoveId],
    ) -> impl Iterator<Item = MoveId> + 'a {
        let visible = self.board.visible[self.board.turn];
        let missing = missing_lines_for_bridge(visible);
        let candidates = if missing.is_some() { moves } else { &[] };
        let missing = missing.unwrap_or_default();
        candidates
            .iter()
            .copied()
            .filter(move |&id| id != PASS && catalog.get(id).completes_bridge(visible, missing))
    }

    pub(crate) fn play(&self, catalog: &Catalog, id: MoveId) -> Self {
        let mut child = *self;
        let mover = self.board.turn;
        child.board.turn ^= 1;
        child.ply += 1;
        if id != PASS {
            let placement = catalog.get(id);
            for (layer, added) in child.board.layers.iter_mut().zip(placement.added) {
                *layer |= added;
            }
            child.board.stock[mover * 4 + placement.piece] -= 1;
            child.board.visible[mover] |= placement.mask;
            child.board.visible[mover ^ 1] &= !placement.mask;
            child.finish_if_terminal(catalog, mover);
        }
        child
    }

    fn finish_if_terminal(&mut self, catalog: &Catalog, mover: usize) {
        if bridges(self.board.visible[mover]) {
            self.outcome = Some(Outcome::Win(mover));
        } else if !self.can_place(catalog, mover ^ 1) && !self.can_place(catalog, mover) {
            let [black, white] = self.edges();
            self.outcome = Some(match black.cmp(&white) {
                std::cmp::Ordering::Greater => Outcome::Win(0),
                std::cmp::Ordering::Less => Outcome::Win(1),
                std::cmp::Ordering::Equal => Outcome::Draw,
            });
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Placement {
    pub(crate) piece: usize,
    pub(crate) mask: u64,
    pub(crate) added: [u64; 3],
    lines: u16,
}

impl Placement {
    fn completes_bridge(&self, visible: u64, missing: u16) -> bool {
        let uncovered = missing & !self.lines;
        (uncovered & FILES == 0 || uncovered & RANKS == 0) && bridges(visible | self.mask)
    }

    fn before(&self) -> [u64; 3] {
        let [floor, middle, high] = self.added;
        [floor, middle & !floor, high & !middle]
    }
}

struct Orientation {
    first_id: MoveId,
    anchors: u64,
    columns: usize,
    requirements: Box<[(usize, usize)]>,
    ground_columns: usize,
}

impl Orientation {
    fn new(first_id: MoveId, placement: &Placement) -> Self {
        let columns = 8 - cells(placement.mask).map(|cell| cell % 8).max().unwrap();
        let rows = 8 - cells(placement.mask).map(|cell| cell / 8).max().unwrap();
        let row_mask = (1 << columns) - 1;
        let anchors = (0..rows).fold(0, |mask, y| mask | (row_mask << (8 * y)));
        let before = placement.before();
        let requirements = before
            .iter()
            .enumerate()
            .flat_map(|(height, &mask)| cells(mask).map(move |offset| (height, offset)))
            .collect();
        Self {
            first_id,
            anchors,
            columns,
            requirements,
            ground_columns: before[0].count_ones() as usize,
        }
    }

    fn matching_anchors(&self, heights: &[u64; 3]) -> u64 {
        // Each shifted plane marks all origins where this column satisfies its height constraint.
        self.requirements
            .iter()
            .fold(self.anchors, |anchors, &(height, offset)| {
                anchors & (heights[height] >> offset)
            })
    }

    fn move_id(&self, anchor: usize) -> MoveId {
        self.first_id + ((anchor / 8) * self.columns + anchor % 8) as MoveId
    }
}

pub(crate) struct Catalog {
    placements: Vec<Placement>,
    orientations: [Vec<Orientation>; 4],
    move_symmetries: Vec<[MoveId; SYMMETRIES]>,
}

impl Catalog {
    pub(crate) fn new() -> Self {
        let mut catalog = Self {
            placements: vec![Placement::default()],
            orientations: std::array::from_fn(|_| Vec::new()),
            move_symmetries: Vec::new(),
        };
        for entry in CATALOG_BYTES.chunks_exact(5) {
            let id = MoveId::try_from(catalog.placements.len()).expect("move ID overflow");
            let mut placement = Placement {
                piece: entry[0].into(),
                ..Placement::default()
            };
            for &voxel in &entry[1..] {
                let cell = usize::from(voxel / 3);
                let height = usize::from(voxel % 3);
                let bit = 1 << cell;
                placement.mask |= bit;
                placement.added[height] |= bit;
            }
            placement.lines = occupied_lines(placement.mask);
            assert!(
                fits_three_lines(placement.lines & FILES)
                    && fits_three_lines(placement.lines & RANKS)
            );
            let x = cells(placement.mask).map(|cell| cell % 8).min().unwrap();
            let y = cells(placement.mask).next().unwrap() / 8;
            let anchor = x + 8 * y;
            let orientations = &mut catalog.orientations[placement.piece];
            if anchor == 0 {
                orientations.push(Orientation::new(id, &placement));
            }
            // The shared catalog lists translations for each orientation in row-major order.
            let orientation = orientations.last().expect("orientation without an origin");
            let origin = if anchor == 0 {
                &placement
            } else {
                &catalog.placements[usize::from(orientation.first_id)]
            };
            assert!(orientation.anchors & (1 << anchor) != 0);
            assert_eq!(orientation.move_id(anchor), id);
            assert_eq!(origin.added.map(|mask| mask << anchor), placement.added);
            catalog.placements.push(placement);
        }
        let ids: std::collections::HashMap<_, _> = catalog
            .placements
            .iter()
            .enumerate()
            .skip(1)
            .map(|(id, placement)| ((placement.piece, placement.added), id as MoveId))
            .collect();
        catalog.move_symmetries.push([PASS; SYMMETRIES]);
        for placement in catalog.placements.iter().skip(1) {
            catalog
                .move_symmetries
                .push(std::array::from_fn(|symmetry| {
                    ids[&(
                        placement.piece,
                        placement.added.map(|plane| transform(plane, symmetry)),
                    )]
                }));
        }
        catalog
    }

    pub(crate) fn transform_move(&self, id: MoveId, symmetry: usize) -> MoveId {
        self.move_symmetries[usize::from(id)][symmetry]
    }

    pub(crate) fn get(&self, id: MoveId) -> &Placement {
        &self.placements[usize::from(id)]
    }
}

pub(crate) fn perft(board: &State, catalog: &Catalog, depth: u32) -> u32 {
    if depth == 0 || board.outcome.is_some() {
        return 1;
    }
    let moves = board.legal_moves(catalog);
    if depth == 1 {
        return moves.len() as u32;
    }
    moves
        .into_iter()
        .map(|id| perft(&board.play(catalog, id), catalog, depth - 1))
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitboard_symmetries_and_move_maps_preserve_coordinates() {
        for cell in 0..CELLS {
            for symmetry in 0..SYMMETRIES {
                let (mut x, mut y) = (cell % 8, cell / 8);
                if symmetry & 4 != 0 {
                    (x, y) = (y, x);
                }
                if symmetry & 1 != 0 {
                    x = 7 - x;
                }
                if symmetry & 2 != 0 {
                    y = 7 - y;
                }
                let bits = 1 << cell;
                assert_eq!(transform(bits, symmetry), 1 << (8 * y + x));
                assert_eq!(plane_symmetries(bits)[symmetry], transform(bits, symmetry));
            }
        }
        let catalog = Catalog::new();
        for (id, placement) in catalog.placements.iter().enumerate() {
            let id = id as MoveId;
            for symmetry in 0..SYMMETRIES {
                let moved = catalog.transform_move(id, symmetry);
                assert_eq!(
                    catalog.transform_move(moved, inverse_symmetry(symmetry)),
                    id
                );
                assert_eq!(
                    catalog.get(moved).added,
                    placement.added.map(|p| transform(p, symmetry))
                );
            }
        }
        let mut input = [0; INPUT_BYTES];
        input[CELLS..CELLS + 8].copy_from_slice(&STOCK);
        let mut game = State::from_bytes(&input, &catalog).unwrap();
        for ply in 0..14 {
            let moves = game.legal_moves(&catalog);
            if moves.is_empty() {
                break;
            }
            game = game.play(&catalog, moves[(997 + 47 * ply) % moves.len()]);
            let key = game.symmetry_key();
            for symmetry in 0..SYMMETRIES {
                let transform_plane = |plane| transform(plane, symmetry);
                let mut rotated = game;
                rotated.board.layers = game.board.layers.map(transform_plane);
                rotated.board.visible = game.board.visible.map(transform_plane);
                assert_eq!(rotated.symmetry_key(), key);
            }
        }
    }

    #[test]
    fn line_projection_preserves_each_file_and_rank() {
        for cell in 0..CELLS {
            assert_eq!(
                occupied_lines(1 << cell),
                (1 << (cell % 8)) | (1 << (8 + cell / 8))
            );
        }
        assert_eq!(occupied_lines(u64::MAX), u16::MAX);
    }

    #[test]
    fn translated_moves_match_catalog_scan_including_order_and_passes() {
        let catalog = Catalog::new();
        let mut input = [0; INPUT_BYTES];
        input[CELLS..CELLS + 8].copy_from_slice(&STOCK);
        let initial = State::from_bytes(&input, &catalog).unwrap();
        let mut seed = 81_u32;
        for _ in 0..32 {
            let mut state = initial;
            while state.outcome.is_none() {
                let heights = state.exact_heights();
                let allowed = state.board.layers.map(|layer| !layer);
                let mut secure = state.board.visible;
                for color in 0..2 {
                    let expected: Vec<_> = catalog
                        .placements
                        .iter()
                        .enumerate()
                        .skip(1)
                        .filter(|(_, placement)| {
                            state.board.stock[4 * color + placement.piece] > 0
                                && placement
                                    .before()
                                    .iter()
                                    .zip(heights)
                                    .all(|(&mask, height)| mask & !height == 0)
                        })
                        .map(|(id, _)| id as MoveId)
                        .collect();
                    assert_eq!(state.can_place(&catalog, color), !expected.is_empty());
                    if color == state.board.turn {
                        assert_eq!(
                            state.legal_moves(&catalog),
                            if expected.is_empty() {
                                vec![PASS]
                            } else {
                                expected
                            }
                        );
                    }
                    for placement in &catalog.placements[1..] {
                        let before = placement.before();
                        if state.board.stock[4 * color + placement.piece] > 0
                            && before
                                .iter()
                                .zip(allowed)
                                .all(|(&mask, height)| mask & !height == 0)
                        {
                            secure[color ^ 1] &=
                                !((before[1] & heights[1]) | (before[2] & heights[2]));
                        }
                    }
                }
                assert_eq!(state.secure_cells(&catalog), secure);
                let moves = state.legal_moves(&catalog);
                let visible = state.board.visible[state.board.turn];
                let threats: Vec<_> = moves
                    .iter()
                    .copied()
                    .filter(|&id| id != PASS && bridges(visible | catalog.get(id).mask))
                    .collect();
                assert_eq!(
                    state.winning_moves(&catalog, &moves).collect::<Vec<_>>(),
                    threats
                );
                for columns in [u64::MAX, 0x8142_2418_1824_4281, catalog.get(moves[0]).mask] {
                    assert_eq!(
                        state.can_win_touching(&catalog, columns),
                        threats
                            .iter()
                            .any(|&id| catalog.get(id).mask & columns != 0)
                    );
                }
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let id = moves[(seed as usize) % moves.len()];
                state = state.play(&catalog, id);
            }
        }
        input[CELLS..CELLS + 4].fill(0);
        let no_pieces = State::from_bytes(&input, &catalog).unwrap();
        assert_eq!(no_pieces.legal_moves(&catalog), [PASS]);
        assert_eq!(
            no_pieces.play(&catalog, PASS).legal_moves(&catalog).len(),
            1345
        );
    }
}
