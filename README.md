# workers-blood

Cloudflare Workers library and JSPI Wasm runtime bridge for the [Blood](https://github.com/anomalyco/blood) programming language, inspired by [`syumai/workers-go`](https://github.com/syumai/workers-go).

## Why Blood on Cloudflare Workers?

- **No-GC `wasm32-unknown-unknown` binaries**: Freestanding Wasm output with a minimal allocator (`blood_alloc` / `blood_free`).
- **3-Package Split (by capability / dependency boundary)**:
  - `pkg/workers` (`workers`) — Single main package (`caps: []`, zero external deps, `ffi: Ffi { symbols: ["wb_*"] }`): HTTP/ABI (`WKB1`), `Env`, `Kv`, `R2` (`WKR1`, linear `R2Multipart`), `Fetcher`, `ExecutionContext`, `Queue` (`WKQ1`, linear `QueueMessage<T>`), pure in-memory test layers, **and** JSPI host bindings (`workers.host.*`).
  - `pkg/d1` (`workers.d1`) — **Opt-in** Cloudflare D1 adapter implementing Blood's standard `sql.Db` layer (`WKD1`). Separate because it depends on `sql` (`caps: [.Clock]`).
  - `pkg/http` (`workers.http`) — **Opt-in** adapter for Blood's official `pkg/http` (`http.App`, `@derive(http.Api)`). Separate because Blood 0.0.28's `pkg/http` declares `[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]` plus transitive `Grant`s (`schedule`, `tls`, `tls.io`).
- **Effect System (`service` / `layer` / `needs` / `provide`)**: Handlers declare only the bindings they use (e.g., `needs { workers.Env, workers.Kv, workers.R2 }`). Swap `workers.host.*` / `workers.d1.Live` (production JSPI) for `workers.*.Memory` / `sql.sqlite.Memory` (pure Blood tests) with zero globals.
- **Refinement & Linear Types**:
  - `workers.StatusCode` (`100..=599`)
  - `workers.KvTtl` (`>= 60` seconds per Cloudflare KV limits), `workers.KvKey` (`1..=512` bytes, rejects `"."` and `".."`)
  - `workers.QueueDelay` (`<= 43200` seconds), `validate_queue_message_len` (`<= 128 KiB`)
  - `workers.QueueMessage<T>` (`linear`: forgetting to call `.ack()` or `.retry()` fails compilation with `linear_not_consumed`)
  - `workers.R2Key` (`1..=1024` bytes), `validate_part_number` (`1..=10000`)
  - `workers.R2Multipart` (`linear`: forgetting to call `.complete()` or `.abort()` fails compilation with `linear_not_consumed`)
- **HashDoS-safe Headers**: `workers.Headers` uses `std.SecureMap` (SipHash-1-3). Callers handling untrusted input can supply a CSPRNG key via `Headers.new_with_key`.
- **Built-in Verification (`pkg/verify`)**: Property-based testing (`verify.property`), differential testing (`verify.compare`), reachability tracking (`verify.ReachTracker`), finite model checking, temporal liveness (`LeadsTo`), real-store conformance (`Spec.conform`), and mutation gates (`verify.breaks`) across `abi`, `kv`, `queue`, `d1`, and `r2`.

## Repository Layout

```text
workers-blood/
├── mise.toml                  # Full environment setup (`mise bootstrap`): tools, deps, and hooks
├── hk.pkl                     # hk checks (`bun-fmt`, `bun-lint`, `bun-check`, `no-lint-disable`, `bridge-sync`, `arbitre`, `blood-*`)
├── bunfig.toml                # Bun built-in formatter (`[fmt]`) & strict type-aware linter (`[lint]`, `inlineConfig = false`)
├── workspace.blood            # Multi-package workspace + transitive grants for `http` and `sql.sqlite`
├── package.lock               # Locked Blood dependencies
├── package.json               # Root scripts (`bun run gen:bridge`, `bun run typecheck`, `bun run test`, `bun run test:watch`, `bun run build:examples`)
├── vitest.config.ts          # Vitest 4 projects: `js` unit + `@cloudflare/vitest-plugin` (`workerd`)
├── scripts/
│   └── gen-bridge.ts          # Bundles `js/worker.ts` into `pkg/workers/src/bridge.blood` (`--check` enforced by hk)
├── pkg/
│   ├── workers/               # All-in-one Workers SDK (`caps: []`, `ffi: wb_*`)
│   │   ├── package.blood
│   │   └── src/
│   │       ├── *.blood        # http, abi, env, kv, r2, r2_memory, r2_wire, fetch, ctx, queue, queue_abi, bridge, *_tests
│   │       └── host/          # JSPI Wasm host bindings (`namespace workers.host`: host, env, kv, r2, fetch, ctx, queue)
│   ├── d1/                    # Opt-in Cloudflare D1 adapter implementing official `sql.Db` (`workers.d1`)
│   │   ├── package.blood
│   │   └── src/               # wire.blood (`WKD1`), d1.blood (`Live`), d1_tests.blood
│   └── http/                  # Opt-in official `pkg/http` / `@derive(http.Api)` adapter
│       ├── package.blood
│       └── src/               # adapter.blood + adapter_tests.blood
├── js/                        # Zero-dependency standardized JSPI bridge (ESM) + unit tests
│   ├── worker.ts             # WebAssembly.Suspending / WebAssembly.promising (`fetch` + `queue`)
│   ├── bridge.test.ts         # Byte-exact sync & runtime execution tests for `pkg/workers/src/bridge.blood`
│   ├── abi.ts / abi.test.ts         # WKB1 codec (`Request` / `Response`)
│   ├── d1.ts / d1.test.ts           # WKD1 codec & D1Database executor
│   ├── queue.ts / queue.test.ts     # WKQ1 codec & disposition applier
│   ├── r2.ts / r2.test.ts           # WKR1 codec & R2Bucket executor
│   └── trap.ts / trap.test.ts       # __blood_last_trap_ptr decoder
├── skills/
│   └── workers-blood/
│       └── SKILL.md           # Agent guide for using workers-blood
└── examples/
    ├── hello-kv/              # Minimal Worker (`workers` only)
    ├── http-api/              # `@derive(http.Api)` Worker using opt-in `workers.http`
    ├── d1-todos/              # Blood `sql.Db` CRUD API (`sql.sqlite.Memory` in tests, D1 on workerd)
    ├── queue-fetch/           # Outbound `Fetcher`, `ExecutionContext.wait_until`, `Queue` producer & linear consumer
    └── r2-objects/            # R2 CRUD, ETag conditional PUT/GET, and linear `R2Multipart` upload/abort
```

## Using as a Blood Package

```sh
# Main SDK (HTTP, Env, KV, R2, Fetcher, ExecutionContext, Queue, and workers.host.*)
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/workers --allow-ffi

# Opt-in: Cloudflare D1 `sql.Db` adapter
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/d1 --allow-ffi

# Opt-in: official pkg/http (@derive(http.Api)) adapter
blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/http --allow-ffi
```

No npm package is required: `pkg/workers` embeds the bundled zero-dependency ESM JSPI runtime bridge while staying at `caps: []` (and unused bridge code is dead-code eliminated from Worker `.wasm` binaries). Emit `dist/worker.mjs` from your own build/tooling `main()` and point `cloudflare.config.ts` `entrypoint` to `./dist/worker.mjs`:

```blood
std.sys.write_text("dist/worker.mjs", workers.worker_js("./app.wasm"))?
// or use `workers.bridge_js()` to build a custom entrypoint
```

## Setup

Prerequisite: Blood requires Clang 16+ and `lld` (`wasm-ld`) installed on the host for native tests and `wasm32-unknown-unknown` builds.

Everything else (toolchains, Blood/JS dependencies, agent skills, and git hooks) is set up with a single [mise](https://mise.jdx.dev/) command (requires `mise >= 2026.12.0`):

```sh
mise trust
mise bootstrap
```

`mise bootstrap` automatically configures:

- **Tools**: `blood` (`0.0.28`), `bun`, `node` (`24`, for `@cloudflare/vitest-plugin`), `hk`, `arbitre`, and `shellcheck`
- **Agent skills (`[skills]`)**: Official `blood` skill from `anomalyco/blood` (`dev` branch), auto-synced into `.agents/skills` via `mise skills`
- **Project setup (`[tasks.bootstrap]`)**: `blood pkg fetch`, `bun install --frozen-lockfile`, and local `hk install --mise` git hooks (skipped when `CI` is set)

## Test Pyramid & CI

```sh
# L0: Pure Blood unit tests, PBT (`verify.property`), differential tests (`verify.compare`),
#     ReachTracker coverage, model checking, Temporal liveness (`LeadsTo`), real-store
#     conformance (`MemKvStore`, `MemR2Store`), and mutation gates (`verify.breaks`).
blood check
blood test

# L1 + L2: JS/ABI contract unit tests + real Cloudflare `workerd` integration tests (Vitest 4)
bun fmt --check
bun lint --max-warnings=0
bun check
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
