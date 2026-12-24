# KingsCode Agent Instructions

Follow these repository rules in addition to [CONTRIBUTING.md](./CONTRIBUTING.md).

## Testing & Resource Guardrails

Running full workspace test suites or browser suites saturates CPU and memory on developer machines. Always keep verification targeted:

1. **Run only the tests for what you changed.**
   - TypeScript/Vitest: `pnpm --filter <pkg> exec vp test run <path/to/file.test.ts>`
   - Rust: `cargo test -p <crate> <test_filter> -- --test-threads=4`
   - Typecheck only the affected package (e.g. `pnpm --filter @kingscode/client typecheck` or `pnpm typecheck:web`).
2. **Do not run full workspace test suites after routine edits.**
   - Avoid `pnpm check`, `cargo test --workspace`, or full `vp test run` across an entire package unless the user explicitly asks or you are doing final pre-PR verification for a cross-cutting change.
3. **Never run Playwright browser or E2E suites by default.**
   - `pnpm --filter @kingscode/web test` runs Node unit tests only.
   - Only run `pnpm --filter @kingscode/web test:browser <specific-file>` or `pnpm test:e2e` when explicitly requested or when verifying a browser-only UI change.
4. **Do not fan out concurrent heavy builds/tests across parallel subagents.**
   - Run verification sequentially or keep concurrency capped (`--maxWorkers=2`, `--test-threads=4`) so the host machine stays responsive.
5. **Keep new tests lean.**
   - Focus unit tests on non-trivial stateful logic, protocol/adapter boundaries, parsers, and security/data-integrity invariants.
   - Add tests to an existing domain test file when one already covers the area instead of creating single-assertion micro-files.

## Rust Rules

- Clippy denies `unwrap_used`, `expect_used`, `question_mark_used`, and `indexing_slicing` (including in tests). Handle `Option`/`Result` explicitly with `match` or `if let`, and use `.get(..)`.
- If you modify types in `crates/protocol`, regenerate TypeScript bindings with `pnpm protocol:generate`.
