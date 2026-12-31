# workers-blood

Cloudflare Workers library and JSPI Wasm runtime bridge for the [Blood](https://github.com/anomalyco/blood) programming language, inspired by [`syumai/workers-go`](https://github.com/syumai/workers-go).

## Why Blood on Cloudflare Workers?

- **No-GC `wasm32-unknown-unknown` binaries**: Freestanding Wasm output with a minimal allocator (`blood_alloc` / `blood_free`).
- **Multi-Package Least-Privilege Split**:
  - `pkg/workers` (`workers`) — 100% pure core (`caps: []`, no FFI, zero external deps): HTTP/ABI (`WKB1`), `Env`, `Kv`, `Fetcher`, `ExecutionContext`, `Queue` / `WKQ1`.
  - `pkg/http` (`workers.http`) — **Opt-in** adapter for Blood's official `pkg/http` (`http.App`, `@derive(http.Api)`). Separated because Blood 0.0.28's `pkg/http` declares `[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]` plus transitive `Grant`s (`schedule`, `tls`, `tls.io`).
  - `pkg/host` (`workers.host`) — JSPI Wasm imports (`ffi: Ffi { symbols: ["wb_*"] }`) implementing `EnvHost`, `KvHost`, `FetcherHost`, `ExecutionContextHost`, `QueueHost`, `dispatch_fetch`, and `dispatch_queue`.
  - `pkg/d1` (`workers.d1`) — Cloudflare D1 adapter implementing Blood's standard `sql.Db` layer (`WKD1`).
  - `pkg/r2` (`workers.r2`) — Cloudflare R2 adapter (`WKR1`) with ETag conditional operations, linear multipart uploads (`R2Multipart`), and `R2.Memory`.
- **Effect System (`service` / `layer` / `needs` / `provide`)**: Handlers declare only the bindings they use (e.g., `needs { workers.Env, workers.Kv, workers.r2.R2 }`). Swap `workers.host.*` / `workers.d1.Live` / `workers.r2.R2Host` (production JSPI) for `*.Memory` / `sql.sqlite.Memory` (pure Blood tests) with zero globals.
- **Refinement & Linear Types**:
  - `workers.StatusCode` (`100..=599`)
  - `workers.KvTtl` (`>= 60` seconds per Cloudflare KV limits), `workers.KvKey` (`1..=512` bytes, rejects `"."` and `".."`)
  - `workers.QueueDelay` (`<= 43200` seconds), `validate_queue_message_len` (`<= 128 KiB`)
  - `workers.QueueMessage<T>` (`linear`: forgetting to call `.ack()` or `.retry()` fails compilation with `linear_not_consumed`)
  - `workers.r2.R2Key` (`1..=1024` bytes), `validate_part_number` (`1..=10000`)
  - `workers.r2.R2Multipart` (`linear`: forgetting to call `.complete()` or `.abort()` fails compilation with `linear_not_consumed`)
- **HashDoS-safe Headers**: `workers.Headers` uses `std.SecureMap` (SipHash-1-3). Callers handling untrusted input can supply a CSPRNG key via `Headers.new_with_key`.
- **Built-in Verification (`pkg/verify`)**: Property-based testing (`verify.property`), differential testing (`verify.compare`), reachability tracking (`verify.ReachTracker`), finite model checking, temporal liveness (`LeadsTo`), real-store conformance (`Spec.conform`), and mutation gates (`verify.breaks`) across `abi`, `kv`, `queue`, `d1`, and `r2`.

## Repository Layout

```text
workers-blood/
├── mise.toml                  # Blood 0.0.28 (http: backend), Bun, arbitre, and hk
├── hk.pkl                     # hk checks (`trailing-whitespace`, `newlines`, `arbitre`, `blood-check`, `blood-test`)
├── workspace.blood            # Multi-package workspace + transitive grants for `http` and `sql.sqlite`
├── package.lock               # Locked Blood dependencies
├── package.json               # Root scripts (`bun run test`, `bun run test:watch`, `bun run build:examples`)
├── vitest.config.mjs          # Vitest 4 projects: `js` unit + `@cloudflare/vitest-plugin` (`workerd`)
├── pkg/
│   ├── workers/               # Minimal pure core (`caps: []`, no FFI)
│   │   ├── package.blood
│   │   └── src/               # http, abi, env, kv, fetch, ctx, queue, queue_abi, and *_tests
│   ├── d1/                    # Cloudflare D1 adapter implementing official `sql.Db` (`workers.d1`)
│   │   ├── package.blood
│   │   └── src/               # wire.blood (`WKD1`), d1.blood (`Live`), d1_tests.blood
│   ├── r2/                    # Cloudflare R2 adapter (`workers.r2`) with linear `R2Multipart`
│   │   ├── package.blood
│   │   └── src/               # types, memory, wire (`WKR1`), host, r2_tests (model checking + conform)
│   ├── http/                  # Opt-in official `pkg/http` / `@derive(http.Api)` adapter
│   │   ├── package.blood
│   │   └── src/               # adapter.blood + adapter_tests.blood
│   └── host/                  # JSPI Wasm host bindings (`ffi: Ffi { symbols: ["wb_*"] }`)
│       ├── package.blood
│       └── src/               # host, env, kv, fetch, ctx, queue
├── js/                        # Zero-dependency standardized JSPI bridge (ESM) + unit tests
│   ├── worker.mjs             # WebAssembly.Suspending / WebAssembly.promising (`fetch` + `queue`)
│   ├── abi.mjs / abi.test.mjs         # WKB1 codec (`Request` / `Response`)
│   ├── d1.mjs / d1.test.mjs           # WKD1 codec & D1Database executor
│   ├── queue.mjs / queue.test.mjs     # WKQ1 codec & disposition applier
│   ├── r2.mjs / r2.test.mjs           # WKR1 codec & R2Bucket executor
│   └── trap.mjs / trap.test.mjs       # __blood_last_trap_ptr decoder
├── skills/
│   └── workers-blood/
│       └── SKILL.md           # Agent guide for using workers-blood
└── examples/
    ├── hello-kv/              # Minimal `caps: []` Worker (`workers` only)
    ├── http-api/              # `@derive(http.Api)` Worker using opt-in `workers.http`
    ├── d1-todos/              # Blood `sql.Db` CRUD API (`sql.sqlite.Memory` in tests, D1 on workerd)
    ├── queue-fetch/           # Outbound `Fetcher`, `ExecutionContext.wait_until`, `Queue` producer & linear consumer
    └── r2-objects/            # R2 CRUD, ETag conditional PUT/GET, and linear `R2Multipart` upload/abort
```

## Using as a Blood Package

```sh
# Minimal pure core (caps: [], no allow_ffi needed)
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/workers

# Opt-in official pkg/http (@derive(http.Api)) adapter
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/http

# Cloudflare D1 `sql.Db` adapter
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/d1 --allow-ffi

# Cloudflare R2 binding (`R2.Memory` + `R2Host` + linear `R2Multipart`)
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/r2 --allow-ffi

# JSPI host bindings (for your thin wasm/ entry package)
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/host --allow-ffi
```

## Prerequisites

Install Blood, Bun, `arbitre`, and `hk` via [mise](https://mise.jdx.dev/):

```sh
mise install
```

For `wasm32-unknown-unknown` builds, you also need Clang 16+ and `wasm-ld` (from LLVM/`lld`).

## Test Pyramid & CI

```sh
# L0: Pure Blood unit tests, PBT (`verify.property`), differential tests (`verify.compare`),
#     ReachTracker coverage, model checking, Temporal liveness (`LeadsTo`), real-store
#     conformance (`MemKvStore`, `MemR2Store`), and mutation gates (`verify.breaks`).
blood check
blood test

# L1 + L2: JS/ABI contract unit tests + real Cloudflare `workerd` integration tests (Vitest 4)
bun install
bun run build:examples
bun run test          # or `bun run test:watch`

# Lint & hooks (hk + arbitre)
hk check --all
arbitre
```

## Run Examples Locally with Cloudflare CLI (`cf`)

```sh
cd examples/hello-kv   # or http-api, d1-todos, queue-fetch, r2-objects
bun run build
bunx cf dev
```
