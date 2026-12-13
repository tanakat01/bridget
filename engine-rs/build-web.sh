#!/bin/sh
set -eu
cd "$(dirname "$0")"
cargo build --locked --release --target wasm32-unknown-unknown
mkdir -p ../web/engines
install -m 0644 target/wasm32-unknown-unknown/release/bridget_engine.wasm ../web/engines/bridget-engine.wasm
