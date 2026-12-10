#!/usr/bin/env bash
# Rust <-> Kotlin interop acceptance. Builds the CLI (release) unless --bin / YUIATLAS_SCAN_BIN is given,
# then runs run_interop.py (see its docstring for options). Needs python3 and a JDK for ./gradlew.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$HERE/../.." && pwd)"

have_bin=0
for a in "$@"; do [[ "$a" == "--bin" || "$a" == --bin=* ]] && have_bin=1; done
if [[ -z "${YUIATLAS_SCAN_BIN:-}" && $have_bin -eq 0 ]]; then
  cargo build --release --locked --manifest-path "$RUST_DIR/Cargo.toml"
fi
exec python3 "$HERE/run_interop.py" "$@"
