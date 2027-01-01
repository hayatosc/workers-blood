# workers-blood

[![CI](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml/badge.svg)](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml)

**Write Cloudflare Workers in [Blood](https://github.com/anomalyco/blood) without giving up the Workers platform.**

`workers-blood` is a Cloudflare Workers SDK and zero-dependency JavaScript Promise Integration (JSPI) bridge. Blood compiles your handler to `wasm32-unknown-unknown`; the bridge connects it to Workers APIs while preserving Blood's ownership, effects and validation model in your application code.

[Why Blood](#why-blood) · [Start a project](#start-a-new-project) · [Feature coverage](#feature-coverage) · [Examples](#examples) · [SDK guide](skills/workers-blood/SKILL.md)

> [!WARNING]
> Blood is early pre-alpha and makes no backward-compatibility promise before 1.0. `workers-blood` is experimental and may change with either Blood or the Workers platform, so pin a revision and commit `package.lock` for reproducible builds.

## Why Blood?

Blood makes the Workers host boundary part of the type system.

- **Ownership without a GC.** Linear values force exactly-once resources such as response tokens, queue deliveries and multipart uploads to be finished once, without lifetime parameters.
- **Effects in the signature.** `needs { workers.Env, workers.Kv }` declares platform dependencies; tests can replace host services with memory layers.
- **Validation before the boundary.** `StatusCode`, `KvTtl`, validated keys and checked headers reject invalid values before they reach the runtime.
- **Small, direct Wasm.** Blood compiles ahead of time with no garbage collector; upstream publishes [size benchmarks against Rust](https://github.com/anomalyco/blood/tree/master/bench/wasm#size).

Blood cannot make distributed systems transactional; it reduces how much of the host contract lives only in prose.

## Why workers-blood?

`workers-blood` is not a thin FFI list. It treats the bridge as part of the API contract:

- **Broad Workers coverage.** Streaming HTTP, storage, queues, sockets, Durable Objects, RPC, Workflows, AI, media, email and Pages.
- **Cloudflare semantics in types.** Preconditions, bookmarks, retries, cancellation, message outcomes, safe-integer limits and resource lifetimes are explicit.
- **Two-layer testing.** Run portable handlers in native Blood tests, then run the same Wasm on `workerd` through Vitest.
- **A narrow bridge.** `workers` has `caps: []` and no runtime dependency; the zero-dependency ESM bridge only crosses `wb_*` FFI symbols.
- **No per-application glue.** The SDK embeds the bridge and generates the JavaScript entry module.

## A Worker in Blood

```blood
namespace hello

fn handle(_req: workers.Request) -> workers.Response needs { workers.Env } {
    let greeting = workers.Env.get("GREETING") ?? "Hello from Blood!"
    workers.Response.ok_text(greeting)
}

@export("wb_handle_fetch")
pub fn wb_handle_fetch(bytes: [u8]) {
    provide { workers.host.Host, workers.host.EnvHost } {
        workers.host.dispatch_fetch(bytes, handle)
    }
}
```

`handle` declares `workers.Env`; the Wasm entry provides the corresponding host layer. Native tests can provide a memory layer instead. See the [hello-kv handler](examples/hello-kv/main.blood) and its [Wasm entry](examples/hello-kv/wasm/entry.blood).

## Feature coverage

| Area | Included |
| --- | --- |
| HTTP and edge runtime | Buffered and streaming fetch, buffered and multiplexed HTTP/2 over TCP sockets, server-sent events, forms, compression, HTMLRewriter, Cache API, outbound fetch, redirects, request cancellation, `waitUntil`, scheduled events and Tail Workers |
| Storage and data | KV including metadata and bulk reads, R2 including multipart and conditional operations, Cache, D1 including sessions and bookmarks, SQLite-backed Durable Object storage, Secrets Store and Hyperdrive |
| Distributed systems | Queues, Durable Object storage and RPC, service bindings, loopback RPC, dispatch namespaces, rate limiting and Workflows |
| Networking and protocols | TCP and UDP sockets, inbound connect handlers, inbound and outbound WebSockets, Email Workers and Pages Functions |
| AI, media and observability | Images, Media Transformations, Cloudflare Stream, Workers AI, AI Search, Vectorize, Basin Pipelines and Analytics Engine |
| Blood ecosystem adapters | `workers.d1` for `sql.Db`; `workers.http` for `http.App`, `@derive(http.Api)` and server-sent events |

The [SDK guide](skills/workers-blood/SKILL.md) covers the host-boundary rules. For detailed behavior, read the example or test closest to the feature.

## Start a new project

```sh
curl -fsSL https://raw.githubusercontent.com/hayatosc/workers-blood/main/create.sh | sh -s -- my-app
cd my-app
npm install
blood pkg lock
blood pkg fetch
npm start
```

The [worker-blood template](_templates/cloudflare/worker-blood) keeps the Worker in `main.blood`. `npm start` and `npm run deploy` compile `build/app.wasm` and write `build/worker.mjs` before starting `cf`. Edit the Worker name in `cloudflare.config.ts` before deploying.

## Install the SDK

Install [Blood](https://github.com/anomalyco/blood) and its compiler prerequisites. From your consuming Blood package, add the core SDK and commit the resulting `package.lock`:

```sh
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/workers --allow-ffi
```

The core `workers` package uses `caps: []`. Install only the adapters you need, keeping every package on the same revision:

```sh
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/d1 --name workers.d1 --caps Clock --allow-ffi
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/http --name workers.http --caps Clock,Fs,Net,Process,Random,Scheduler --allow-ffi
```

Adapters expose first-party Blood packages transitively. If installation rejects missing capabilities, run the same command with `--dry-run` and copy the printed grants into your consuming `package.blood` or `workspace.blood`.

## Quick start

### Run an example locally

Install [mise](https://mise.jdx.dev/) 2026.12.0 or later and Blood's compiler prerequisites. Then, from this repository:

```sh
mise trust
mise bootstrap
bun run --cwd examples/hello-kv build
bun run test examples/hello-kv/worker.test.ts
```

This builds Blood to Wasm and runs the Worker on local `workerd`; it does not require a Cloudflare account. `mise bootstrap` installs the managed tools and JavaScript dependencies, then refreshes the Blood toolchain and language skill.

### Build your own Worker

Keep application code in a reusable Blood package and the exported Wasm entry in a thin `wasm/` package. Declare the unresolved host symbols only in that entry manifest:

```blood
ffi: Ffi {
    symbols: ["wb_*"]
    common: Link { ld_flags: ["--allow-undefined"] }
}
```

Build the entry:

```sh
mkdir -p dist
blood build hello.wb_handle_fetch --target wasm32-unknown-unknown --emit cdylib -o dist/app.wasm
```

The SDK embeds the JavaScript bridge. From a separate native Blood build package with filesystem access, generate the entry module next to the Wasm file:

```blood
std.sys.write_text("dist/worker.mjs", workers.worker_js("./app.wasm"))?
```

Set `entrypoint` to `./dist/worker.mjs` in `cloudflare.config.ts` and configure the bindings your handler uses. Use `workers.bridge_js()` instead when you need to compose additional JavaScript exports such as Durable Object or Workflow classes.

The examples import [js/worker.ts](js/worker.ts) directly because they live in this repository. External applications should use the embedded, generated bridge so the SDK and runtime stay on the same revision.

## How it works

```text
Blood handler
  → wasm32-unknown-unknown cdylib
  → fresh Wasm instance for each event
  → zero-dependency JSPI ESM bridge
  → Cloudflare Workers bindings and runtime APIs
```

JSPI lets the Wasm export suspend while JavaScript awaits asynchronous Workers APIs. Each event uses a fresh instance, so traps and suspension state do not leak across invocations. The bridge and SDK share small binary protocols (`WKB1`, `WKD1`, `WKQ1` and `WKR1`) for efficient framed data, with plain JSON only where the corresponding Workers API is JSON-oriented.

## Examples

Each example contains a Blood package, a thin `wasm/` entry, `cloudflare.config.ts` and a `workerd` usage test.

| Example | Demonstrates |
| --- | --- |
| [hello-kv](examples/hello-kv) | KV reads and writes, expiration, pagination, metadata, bulk reads, streaming downloads and scheduled email |
| [http-api](examples/http-api) | `@derive(http.Api)`, streaming HTTP, dispatch namespaces, Images, cache, TCP/TLS, WebSockets, scheduled and tail events, Workflows, Analytics and service RPC |
| [d1-todos](examples/d1-todos) | `sql.Db` CRUD, atomic batches, D1 sessions and SQLite-backed Durable Objects |
| [queue-fetch](examples/queue-fetch) | Queue production and consumption, typed messages, delivery decisions, outbound fetch, `waitUntil` and Durable Object fetch/RPC |
| [r2-objects](examples/r2-objects) | R2 multipart uploads, metadata, checksums, conditional reads and writes, ranged downloads and multi-key deletion |

## Documentation

- [SDK guide](skills/workers-blood/SKILL.md): package selection, entrypoint shape and host-boundary rules.
- [Examples](examples/): runnable usage for the main Workers APIs.
- [AGENTS.md](AGENTS.md): repository architecture, invariants and verification commands for contributors and coding agents.

## Development

Use Bun and the Cloudflare `cf` CLI; do not use npm or npx, and do not invoke wrangler directly in this repository. After changing the JavaScript bridge, regenerate `pkg/workers/src/bridge.blood` with `bun run gen:bridge`.

```sh
blood check
blood lint
blood test
bun fmt --check
bun lint --max-warnings=0
bun check
bun run test
arbitre
hk check --all
```

`workers-blood` is inspired by [syumai/workers-go](https://github.com/syumai/workers-go), while taking advantage of Blood's ownership, service and verification model.
