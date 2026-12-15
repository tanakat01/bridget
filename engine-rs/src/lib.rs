#[cfg(any(test, target_arch = "wasm32"))]
mod board;
#[cfg(target_arch = "wasm32")]
mod proof;
#[cfg(any(test, target_arch = "wasm32"))]
mod search;

#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::cell::{Cell, RefCell};

    use crate::board::{perft, Catalog, MoveId, State, CATALOG_BYTES, INPUT_BYTES};
    use crate::proof::{verify, Verification};
    use crate::search::{choose, Limits, Options, Result, BOOK_LINES, MAX_LINES};

    #[link(wasm_import_module = "env")]
    extern "C" {
        fn now_ms() -> f64;
    }

    thread_local! {
        static INPUT: Cell<[u8; INPUT_BYTES]> = const { Cell::new([0; INPUT_BYTES]) };
        static HINTS: Cell<[MoveId; MAX_LINES]> = const { Cell::new([0; MAX_LINES]) };
        static CATALOG: Catalog = Catalog::new();
        static LAST: RefCell<Result> = RefCell::new(Result::default());
        static VERIFY_RESERVE: Cell<f64> = const { Cell::new(0.0) };
        static LAST_PROOF: RefCell<Option<Verification>> = const { RefCell::new(None) };
    }

    #[no_mangle]
    pub extern "C" fn bridget_abi_version() -> u32 {
        1
    }

    #[no_mangle]
    pub extern "C" fn bridget_catalog_hash() -> u32 {
        CATALOG_BYTES.iter().fold(2_166_136_261, |hash, &byte| {
            (hash ^ u32::from(byte)).wrapping_mul(16_777_619)
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_input_ptr() -> *mut u8 {
        INPUT.with(|input| input.as_ptr().cast())
    }

    #[no_mangle]
    pub extern "C" fn bridget_search(
        nodes: u32,
        millis: f64,
        width: u32,
        depth: u32,
        w0: f64,
        w1: f64,
        w2: f64,
        w3: f64,
        w4: f64,
        w5: f64,
    ) -> i32 {
        if !(1..=28).contains(&depth) {
            return -1;
        }
        run_search(Options {
            limits: Limits::Bounded { nodes, depth },
            millis,
            width: width as usize,
            weights: [w0, w1, w2, w3, w4, w5],
            tempo: None,
            multipv: 0,
            preferred: Vec::new(),
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_search_timed(
        millis: f64,
        width: u32,
        preferred: i32,
        w0: f64,
        w1: f64,
        w2: f64,
        w3: f64,
        w4: f64,
        w5: f64,
    ) -> i32 {
        if !millis.is_finite() {
            return -1;
        }
        run_search(Options {
            limits: Limits::Timed,
            millis,
            width: width as usize,
            weights: [w0, w1, w2, w3, w4, w5],
            tempo: None,
            multipv: 0,
            preferred: MoveId::try_from(preferred).into_iter().collect(),
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_search_book(
        millis: f64,
        width: u32,
        preferred: i32,
        w0: f64,
        w1: f64,
        w2: f64,
        w3: f64,
        w4: f64,
        w5: f64,
    ) -> i32 {
        if !millis.is_finite() {
            return -1;
        }
        run_search(Options {
            limits: Limits::Timed,
            millis,
            width: width as usize,
            weights: [w0, w1, w2, w3, w4, w5],
            tempo: None,
            multipv: BOOK_LINES,
            preferred: MoveId::try_from(preferred).into_iter().collect(),
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_search_with_tempo(
        nodes: u32,
        millis: f64,
        width: u32,
        depth: u32,
        preferred: i32,
        mode: u32,
        w0: f64,
        w1: f64,
        w2: f64,
        w3: f64,
        w4: f64,
        w5: f64,
        t0: f64,
        t1: f64,
        t2: f64,
        t3: f64,
    ) -> i32 {
        let limits = match mode {
            0 if (1..=28).contains(&depth) => Limits::Bounded { nodes, depth },
            1 | 2 if millis.is_finite() => Limits::Timed,
            _ => return -1,
        };
        run_search(Options {
            limits,
            millis,
            width: width as usize,
            weights: [w0, w1, w2, w3, w4, w5],
            tempo: Some([t0, t1, t2, t3]),
            multipv: if mode == 2 { BOOK_LINES } else { 0 },
            preferred: MoveId::try_from(preferred).into_iter().collect(),
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_hint_ptr() -> *mut MoveId {
        HINTS.with(|hints| hints.as_ptr().cast())
    }

    #[no_mangle]
    pub extern "C" fn bridget_multipv(
        nodes: u32,
        millis: f64,
        width: u32,
        depth: u32,
        lines: usize,
        hints: usize,
        w0: f64,
        w1: f64,
        w2: f64,
        w3: f64,
        w4: f64,
        w5: f64,
        t0: f64,
        t1: f64,
        t2: f64,
        t3: f64,
    ) -> i32 {
        let limits = match depth {
            0 if millis.is_finite() => Limits::Timed,
            1..=28 => Limits::Bounded { nodes, depth },
            _ => return -1,
        };
        if !(1..=MAX_LINES).contains(&lines) || hints > MAX_LINES {
            return -1;
        }
        run_search(Options {
            limits,
            millis,
            width: width as usize,
            weights: [w0, w1, w2, w3, w4, w5],
            tempo: Some([t0, t1, t2, t3]),
            multipv: lines,
            preferred: HINTS.get()[..hints].to_vec(),
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_book_move(index: usize) -> i32 {
        bridget_pv_move(index, 0)
    }

    #[no_mangle]
    pub extern "C" fn bridget_pv_move(line: usize, ply: usize) -> i32 {
        LAST.with_borrow(|result| {
            result
                .lines
                .get(line)
                .and_then(|(moves, _)| moves.get(ply))
                .map_or(-1, |&id| i32::from(id))
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_book_score(index: usize) -> f64 {
        LAST.with_borrow(|result| {
            result
                .lines
                .get(index)
                .and_then(|(_, score)| *score)
                .unwrap_or(f64::NAN)
        })
    }

    // This applies to one search call. Older hosts can continue to use the ABI
    // without reserving any of their search budget.
    #[no_mangle]
    pub extern "C" fn bridget_reserve_verification(millis: f64) {
        VERIFY_RESERVE.set(if millis.is_finite() {
            millis.max(0.0)
        } else {
            0.0
        });
    }

    fn run_search(options: Options) -> i32 {
        let reserve = VERIFY_RESERVE.replace(0.0);
        if !(1..=512).contains(&options.width)
            || options.millis.is_nan()
            || options.millis < 0.0
            || !options.weights.iter().all(|weight| weight.is_finite())
            || options
                .tempo
                .is_some_and(|weights| !weights.iter().all(|weight| weight.is_finite()))
        {
            return -1;
        }
        let result = CATALOG.with(|catalog| {
            INPUT.with(|input| {
                let Some(game) = State::from_bytes(&input.get(), catalog) else {
                    return Result::default();
                };
                // The host clock only reads performance.now() and does not mutate WASM memory.
                choose(&game, catalog, options, reserve, || unsafe { now_ms() })
            })
        });
        let best = result.best.map_or(-1, i32::from);
        LAST.set(result);
        best
    }

    #[no_mangle]
    pub extern "C" fn bridget_nodes() -> u32 {
        LAST.with_borrow(|result| result.nodes)
    }

    #[no_mangle]
    pub extern "C" fn bridget_depth() -> u32 {
        LAST.with_borrow(|result| result.depth)
    }

    #[no_mangle]
    pub extern "C" fn bridget_score() -> f64 {
        LAST.with_borrow(|result| result.score.unwrap_or(f64::NAN))
    }

    #[no_mangle]
    pub extern "C" fn bridget_verify(preferred: i32, claim: i32, nodes: u32, millis: f64) -> i32 {
        LAST_PROOF.replace(None);
        if !matches!(claim, -1 | 1) || millis.is_nan() || millis <= 0.0 {
            return -1;
        }
        let Ok(preferred) = MoveId::try_from(preferred) else {
            return -1;
        };
        CATALOG.with(|catalog| {
            INPUT.with(|input| {
                let Some(game) = State::from_bytes(&input.get(), catalog) else {
                    return -1;
                };
                if !game.legal_moves(catalog).contains(&preferred) {
                    return -1;
                }
                let result = verify(
                    &game,
                    catalog,
                    preferred,
                    claim == 1,
                    nodes,
                    millis,
                    || unsafe { now_ms() },
                );
                let witness = i32::from(result.witness);
                LAST_PROOF.replace(Some(result));
                witness
            })
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_proof_field(index: u32) -> i32 {
        LAST_PROOF.with_borrow(|proof| {
            proof.as_ref().map_or(0, |proof| match index {
                0 => i32::from(proof.bounds[0]),
                1 => i32::from(proof.bounds[1]),
                2 => i32::from(proof.move_bounds[0]),
                3 => i32::from(proof.move_bounds[1]),
                4 => proof.nodes as i32,
                _ => 0,
            })
        })
    }

    #[no_mangle]
    pub extern "C" fn bridget_search_stat(index: u32) -> u32 {
        let stats = LAST.with_borrow(|result| result.statistics);
        match index {
            0 => stats.table_cutoffs,
            1 => stats.killer_cutoffs,
            2 => stats.null_cutoffs,
            3 => stats.extensions,
            4 => stats.reductions,
            5 => stats.researches,
            _ => 0,
        }
    }

    #[no_mangle]
    pub extern "C" fn bridget_perft(depth: u32) -> i32 {
        if depth > 2 {
            return -1;
        }
        CATALOG.with(|catalog| {
            INPUT.with(|input| {
                State::from_bytes(&input.get(), catalog)
                    .map_or(-1, |game| perft(&game, catalog, depth) as i32)
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use crate::board::{bridges, perft, Catalog, State, INPUT_BYTES};
    use crate::search::{choose, Limits, Options};

    fn initial(catalog: &Catalog) -> State {
        let mut bytes = [0u8; INPUT_BYTES];
        bytes[64..72].copy_from_slice(&[4, 4, 4, 2, 4, 4, 4, 2]);
        State::from_bytes(&bytes, catalog).unwrap()
    }

    #[test]
    fn shared_catalog_reproduces_opening_counts() {
        let catalog = Catalog::new();
        let game = initial(&catalog);
        assert_eq!(perft(&game, &catalog, 1), 1345);
        assert_eq!(perft(&game, &catalog, 2), 1_591_832);
    }

    #[test]
    fn connectivity_uses_four_neighbors_without_edge_wrap() {
        assert!(bridges(0x0101_0101_0101_0101));
        assert!(bridges(0xff));
        assert!(!bridges(0x8040_2010_0804_0201));
        assert!(!bridges(0x0101_0101_0101_0180));
    }

    #[test]
    fn bounded_search_returns_legal_moves_even_after_deadline() {
        let catalog = Catalog::new();
        let game = initial(&catalog);
        for millis in [0.0, f64::INFINITY] {
            let options = Options {
                limits: Limits::Bounded {
                    nodes: 90,
                    depth: 5,
                },
                millis,
                width: 18,
                weights: [35.0, 3.0, 5.0, 1.0, 1.0, 4.0],
                tempo: None,
                multipv: 0,
                preferred: Vec::new(),
            };
            let result = choose(&game, &catalog, options, 0.0, || 0.0);
            assert!(game.legal_moves(&catalog).contains(&result.best.unwrap()));
            assert!(result.nodes <= 90);
            assert_eq!(result.depth == 0, millis == 0.0);
            assert_eq!(result.score.is_none(), millis == 0.0);
        }
    }

    #[test]
    fn timed_search_uses_the_deadline() {
        let catalog = Catalog::new();
        let game = initial(&catalog);
        let clock = Cell::new(0.0);
        let options = Options {
            limits: Limits::Timed,
            millis: 700.0,
            width: 18,
            weights: [35.0, 3.0, 5.0, 1.0, 1.0, 4.0],
            tempo: None,
            multipv: 0,
            preferred: Vec::new(),
        };
        let result = choose(&game, &catalog, options, 0.0, || {
            clock.replace(clock.get() + 1.0)
        });
        assert!(clock.get() >= 700.0);
        assert!(result.statistics.table_cutoffs > 0);
        assert!(result.depth > 1);
        assert!(game.legal_moves(&catalog).contains(&result.best.unwrap()));
    }

    #[test]
    fn book_search_returns_ranked_symmetry_distinct_lines() {
        let catalog = Catalog::new();
        let game = initial(&catalog);
        let clock = Cell::new(0.0);
        let options = Options {
            limits: Limits::Timed,
            millis: 3200.0,
            width: 22,
            weights: [35.0, 3.0, 5.0, 1.0, 1.0, 4.0],
            tempo: None,
            multipv: crate::search::BOOK_LINES,
            preferred: Vec::new(),
        };
        let result = choose(&game, &catalog, options, 0.0, || {
            clock.replace(clock.get() + 1.0)
        });
        let lines = result.lines;
        assert_eq!(lines.len(), crate::search::BOOK_LINES);
        assert_eq!(Some(lines[0].0[0]), result.best);
        assert_eq!(lines[0].1, result.score);
        assert!(lines.windows(2).all(|pair| pair[0].1 >= pair[1].1));
        let keys: std::collections::HashSet<_> = lines
            .iter()
            .map(|(moves, _)| game.play(&catalog, moves[0]).symmetry_key())
            .collect();
        assert_eq!(keys.len(), lines.len());
        for (moves, _) in lines {
            assert!(moves.len() >= result.depth as usize);
            let mut game = game;
            for id in moves {
                assert!(game.legal_moves(&catalog).contains(&id));
                game = game.play(&catalog, id);
            }
        }
    }
}
