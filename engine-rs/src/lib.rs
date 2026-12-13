#[cfg(any(test, target_arch = "wasm32"))]
mod board;
#[cfg(any(test, target_arch = "wasm32"))]
mod search;

#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::cell::Cell;

    use crate::board::{perft, Catalog, State, CATALOG_BYTES, INPUT_BYTES};
    use crate::search::{choose, Options, Result};

    #[link(wasm_import_module = "env")]
    extern "C" {
        fn now_ms() -> f64;
    }

    thread_local! {
        static INPUT: Cell<[u8; INPUT_BYTES]> = const { Cell::new([0; INPUT_BYTES]) };
        static CATALOG: Catalog = Catalog::new();
        static LAST: Cell<Result> = const {
            Cell::new(Result { best: None, nodes: 0, depth: 0, score: None })
        };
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
        let weights = [w0, w1, w2, w3, w4, w5];
        if !(1..=512).contains(&width)
            || !(1..=28).contains(&depth)
            || millis.is_nan()
            || millis < 0.0
            || !weights.iter().all(|weight| weight.is_finite())
        {
            return -1;
        }
        let result = CATALOG.with(|catalog| {
            INPUT.with(|input| {
                let Some(game) = State::from_bytes(&input.get(), catalog) else {
                    return Result::default();
                };
                let options = Options {
                    nodes,
                    millis,
                    width: width as usize,
                    depth,
                    weights,
                };
                // The host clock only reads performance.now() and does not mutate WASM memory.
                choose(&game, catalog, options, || unsafe { now_ms() })
            })
        });
        LAST.set(result);
        result.best.map_or(-1, i32::from)
    }

    #[no_mangle]
    pub extern "C" fn bridget_nodes() -> u32 {
        LAST.get().nodes
    }

    #[no_mangle]
    pub extern "C" fn bridget_depth() -> u32 {
        LAST.get().depth
    }

    #[no_mangle]
    pub extern "C" fn bridget_score() -> f64 {
        LAST.get().score.unwrap_or(f64::NAN)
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
    use crate::board::{bridges, perft, Catalog, State, INPUT_BYTES};
    use crate::search::{choose, Options};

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
                nodes: 90,
                millis,
                width: 18,
                depth: 5,
                weights: [35.0, 3.0, 5.0, 1.0, 1.0, 4.0],
            };
            let result = choose(&game, &catalog, options, || 0.0);
            assert!(game.legal_moves(&catalog).contains(&result.best.unwrap()));
            assert!(result.nodes <= 90);
            assert_eq!(result.depth == 0, millis == 0.0);
            assert_eq!(result.score.is_none(), millis == 0.0);
        }
    }
}
