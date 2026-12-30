# workers-blood

Cloudflare Workers library and JSPI Wasm runtime bridge for the [Blood](https://github.com/anomalyco/blood) programming language, inspired by [`syumai/workers-go`](https://github.com/syumai/workers-go).

## Why Blood on Cloudflare Workers?

- **No-GC `wasm32-unknown-unknown` binaries**: Freestanding Wasm output with a minimal allocator (`blood_alloc` / `blood_free`).
- **Multi-Package Least-Privilege Split**:
  - `pkg/workers` (`workers`) — 100% pure core (`caps: []`, no FFI, zero external deps).
  - `pkg/http` (`workers.http`) — **Opt-in** adapter for Blood's official `pkg/http` (`http.App`, `@derive(http.Api)`). Separated because Blood 0.0.28's `pkg/http` declares `[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]` plus transitive `Grant`s (`schedule`, `tls`, `tls.io`).
  - `pkg/host` (`workers.host`) — JSPI Wasm imports (`ffi: Ffi { symbols: ["wb_*"] }`).
- **Effect System (`service` / `layer` / `needs` / `provide`)**: Handlers declare only the bindings they use (e.g., `needs { workers.Env, workers.Kv }`). Swap `workers.host.*` (production JSPI) for `workers.*.Memory` (pure Blood tests) with zero globals.
- **Refinement & Linear Types**:
  - `workers.StatusCode` (`100..=599`)
  - `workers.KvTtl` (`>= 60` seconds per Cloudflare KV limits)
  - `workers.KvKey` (`1..=512` bytes, rejects `"."` and `".."`)
  - `workers.QueueMessage<T>` (`linear`: forgetting to call `.ack()` or `.retry()` fails compilation with `linear_not_consumed`)
- **HashDoS-safe Headers**: `workers.Headers` uses `std.SecureMap` (SipHash-1-3). Callers handling untrusted input can supply a CSPRNG key via `Headers.new_with_key`.
- **Built-in Verification (`pkg/verify`)**: Property-based testing (`verify.property`) on the binary HTTP ABI codec, and finite model checking + conformance verification (`verify.Model` / `Spec.conform`) proving `Kv.Memory` matches its abstract TTL specification.

## Repository Layout

```text
workers-blood/
├── mise.toml                  # Blood 0.0.28 (http: backend) + Bun managed via mise
├── workspace.blood            # Multi-package workspace + transitive grants for official `http`
├── package.lock               # Locked Blood dependencies (`verify`, `http`, `html`, `schedule`, `tls`, `tls.io`)
├── package.json               # Root scripts (`bun run test`, `bun run test:watch`, `bun run build:examples`)
├── vitest.config.mjs          # Vitest 4 projects: `js` unit + `@cloudflare/vitest-plugin` (`workerd`)
├── pkg/
│   ├── workers/               # Minimal pure core (`caps: []`, no FFI)
│   │   ├── package.blood
│   │   └── src/               # http, abi, env, kv, queue, and *_tests (PBT + model checking)
│   ├── http/                  # Opt-in official `pkg/http` / `@derive(http.Api)` adapter
│   │   ├── package.blood
│   │   └── src/               # adapter.blood + adapter_tests.blood
│   └── host/                  # JSPI Wasm host bindings (`ffi: Ffi { symbols: ["wb_*"] }`)
│       ├── package.blood
│       └── src/               # host, env, kv
├── js/                        # Zero-dependency standardized JSPI bridge (ESM) + unit tests
│   ├── worker.mjs             # WebAssembly.Suspending / WebAssembly.promising
│   ├── abi.mjs                # WKB1 encoder/decoder
│   ├── abi.test.mjs           # Cross-language WKB1 contract & drift test against `abi.blood`
│   ├── trap.mjs               # __blood_last_trap_ptr decoder
│   └── trap.test.mjs
├── skills/
│   └── workers-blood/
│       └── SKILL.md           # Agent guide for using workers-blood
└── examples/
    ├── hello-kv/              # Minimal `caps: []` Worker (`workers` only)
    │   ├── package.blood      # Pure app + native blood test
    │   ├── src/               # main.blood + main_tests.blood
    │   ├── wasm/              # Thin cdylib entry (`@export("wb_handle_fetch")` + `--allow-undefined`)
    │   ├── worker.test.mjs    # Cloudflare Workers Vitest integration test (`workerd`)
    │   └── cloudflare.config.ts
    └── http-api/              # `@derive(http.Api)` Worker using opt-in `workers.http`
        ├── package.blood
        ├── src/
        ├── wasm/
        ├── worker.test.mjs    # Cloudflare Workers Vitest integration test (`workerd`)
        └── cloudflare.config.ts
```

## Using as a Blood Package

```sh
# Minimal pure core (caps: [], no allow_ffi needed)
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/workers

# Opt-in official pkg/http (@derive(http.Api)) adapter
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/http

# JSPI host bindings (for your thin wasm/ entry package)
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/host --allow-ffi
```

## Prerequisites

Install Blood and Bun via [mise](https://mise.jdx.dev/):

```sh
mise install
```

For `wasm32-unknown-unknown` builds, you also need Clang 16+ and `wasm-ld` (from LLVM/`lld`).

## Test Pyramid & CI

```sh
# L0: Pure Blood unit tests, PBT (`verify.property`), differential tests (`verify.compare`),
#     ReachTracker coverage, model checking, Temporal liveness (`LeadsTo`), real MemKvStore
#     conformance, and mutation gates (`verify.breaks`). No JS, no Wasm, no cf CLI required.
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
cd examples/hello-kv   # or examples/http-api
bun run build
bunx cf dev
```
