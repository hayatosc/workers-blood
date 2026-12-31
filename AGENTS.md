# AGENTS.md

## Project Overview

`workers-blood` is a Cloudflare Workers SDK and standardized JSPI WebAssembly bridge for the Blood programming language (`wasm32-unknown-unknown`).

- `pkg/workers` (`workers`): Main package (`caps: []`, zero external deps, `ffi: Ffi { symbols: ["wb_*"] }`) containing HTTP/ABI (`WKB1`), `Env`, `Kv`, `R2` (`WKR1`, linear `R2Multipart`), `Fetcher`, `ExecutionContext`, `Queue` (`WKQ1`, linear `QueueMessage<T>`), pure `*.Memory` test layers, and JSPI host layers under `namespace workers.host`.
- `pkg/d1` (`workers.d1`): Opt-in Cloudflare D1 adapter implementing Blood's standard `sql.Db` (`WKD1`).
- `pkg/http` (`workers.http`): Opt-in adapter for Blood's official `pkg/http` (`http.App`, `@derive(http.Api)`).
- `js/`: Zero-dependency ESM JSPI runtime bridge (`worker.mjs`, `abi.mjs`, `d1.mjs`, `queue.mjs`, `r2.mjs`, `trap.mjs`) and Vitest unit/contract tests.
- `examples/`: Five examples (`hello-kv`, `http-api`, `d1-todos`, `queue-fetch`, `r2-objects`), each split into a testable Blood package and a thin `wasm/` cdylib entry with real `workerd` Vitest tests.

## Tooling & Environment

- This project uses `mise` for tools, OS packages, agent skills, and setup (`mise trust && mise bootstrap`); run `mise status` before adding a version manager, an `.envrc`, or a Makefile target.
- Active skills (`blood`, `hk-configure`, `hk-debug`, `mise`) are managed via `mise skills` (`mise skills ls` / `mise skills sync`). The repository's own SDK guide is in `skills/workers-blood/SKILL.md`.
- Use **Bun** (`bun run ...`, `bunx cf ...`) and **Cloudflare `cf` CLI** (`cloudflare.config.ts`); do not use `npm`/`npx` or `wrangler`. Node 24 is provided by `mise` specifically for `@cloudflare/vitest-plugin` config loading.

## Architectural Invariants

- Keep `pkg/workers` at `caps: []` with zero external deps. Put `common: Link { ld_flags: ["--allow-undefined"] }` only in `examples/*/wasm/package.blood` — never in `pkg/workers/package.blood`, which breaks native `blood test`.
- Keep no root `package.blood` alongside `workspace.blood` so workspace `grants` do not conflict with a root capability ceiling.
- Keep binary wire protocols (`WKB1`, `WKD1`, `WKQ1`, `WKR1`) in sync between Blood and `js/*.mjs`, enforced by the constant-sync tests in `js/*.test.mjs`.
- Preserve linear types (`ResponseToken`, `QueueMessage<T>`, `R2Multipart`), refinement types (`StatusCode`, `KvTtl`, `QueueDelay`), validated keys (`KvKey`, `R2Key`), and `std.SecureMap` header storage.
- Do not duplicate Blood standard library types or bypass `pkg/verify` checks (`verify.property`, `verify.compare`, `verify.Model`, `Spec.conform`, `verify.breaks`).

## Verification

Run all checks through `mise exec`:

```sh
mise exec -- blood check
mise exec -- blood test
mise exec -- bun run build:examples
mise exec -- bun run test
mise exec -- arbitre
mise exec -- hk check --all
```
