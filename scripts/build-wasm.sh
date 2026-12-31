#!/bin/sh
# Needs the Rust target wasm32-unknown-unknown
set -eu
cd "$(dirname "$0")/.."
# Ziggurat puts both into its version: fixed values make the file reproducible
rev=$(sed -n 's/^ziggurat-driver = .*rev = "\([0-9a-f]\{7\}\).*/\1/p' wasm/Cargo.toml)
export ZIGGURAT_GIT_VERSION="$rev" SOURCE_DATE_EPOCH=0
# Panic messages name source files: hide the build machine's folders
unit=$(printf '\037')
CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$PWD=/src${unit}--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo${unit}--remap-path-prefix=$(rustc --print sysroot)=/rust"
export CARGO_ENCODED_RUSTFLAGS
cargo build --release --locked --manifest-path wasm/Cargo.toml --target wasm32-unknown-unknown
cp wasm/target/wasm32-unknown-unknown/release/ziggurat_wasm.wasm ziggurat.wasm
ls -l ziggurat.wasm
