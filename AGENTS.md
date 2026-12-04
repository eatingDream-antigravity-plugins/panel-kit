# AGENTS.md

Guidance for AI coding agents working in `agy-mcp-kit` (**Panel Kit**). API & sync flags: [llms.txt](llms.txt) and [docs/ai-guide.md](docs/ai-guide.md). Humans: [README.md](README.md).

## Build, Test & Hygiene Gates

```sh
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && RUSTDOCFLAGS="-D warnings" cargo doc --locked --no-deps && cargo test --locked
npm ci --ignore-scripts && npm run typecheck && npm test
./scripts/check_sanitized.sh
```

MSRV check (CI tests Rust `1.75.0`):

```sh
cargo +1.75.0 check --locked --all-targets
```

## Invariants

- **Zero-bloat & zero-network**: Runtime Cargo dependencies are strictly `serde` and `serde_json` with zero outbound network calls in `src/` or `panel/` (enforced by tests). Keep MSRV `1.75` clean and zero dev-dependency leakage into vendored `src/*.rs`.
- **Bridge & guard security**: Keep `panel/bridge.ts` strict on `ev.source === window.parent` and locked `targetOrigin`; keep `panel/guard.ts` enforcing `<= 10 MiB` SEP-1865 single-script CSP and EN/ZH parity (`checkI18nParity`, `checkEnNoCjk`).
- **Host test isolation & sanitization**: Keep `src/test_guard.rs` (`AGY_TEST_GUARD_DENY=1`) blocking live OS/display/browser/billed cloud side effects in tests, and `./scripts/check_sanitized.sh` exiting 0.
