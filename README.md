# workers-blood

[![CI](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml/badge.svg)](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml)

Build [Cloudflare Workers](https://workers.cloudflare.com/) in [Blood](https://github.com/anomalyco/blood).

Cloudflare Workers handlers wire together environment bindings, storage, queues, and streaming responses. `workers-blood` maps those platform primitives onto Blood's typed effects, linear types, and refinement types, backed by a zero-dependency JavaScript Promise Integration (JSPI) bridge so Wasm handlers call asynchronous Workers APIs directly without `async`/`await` coloring.

The SDK is experimental. Commit `package.lock` to pin the SDK revision.

## Why Blood on Workers

### Bindings and failures in the signature

Every Workers binding is a Blood service declared in `needs { ... }`, and recoverable failures are declared in `fails { ... }`. A function cannot read KV, query D1, or touch environment variables unless its signature says so, and callers must handle every declared failure.

```blood
fn handle_kv_item(req: workers.Request, raw_key: str) -> workers.Response needs { workers.Kv } fails { workers.KvError }
```

On the host layer, transport and binding errors (`workers.host.CallError.MissingBinding`, `.Timeout`, `.BadWire`, `.Failed` — mapped onto domain errors such as `workers.KvError.BindingNotFound` and `.HostFailure` by `KvHost`) stay distinct from an ordinary absent value (`Option.None`), so an unconfigured binding does not silently become a cache miss in production. Native `workers.Kv.Memory` does not validate binding names and returns `.None` for unwritten namespaces. See [`examples/hello-kv/main.blood`](examples/hello-kv/main.blood).

### Deterministic native tests without `workerd`

Handlers that depend only on portable services (rather than `workers.host.Host` directly) run unchanged against JSPI host layers in Wasm and in-memory layers in native `blood test` — no mock frameworks, no JavaScript runtime, and no `workerd` startup during unit tests.

```blood
// Excerpt from tests/integration/src/hello_kv_tests.blood (`kv_request` builds a `workers.Request`)
let entries: Map<str, str> = Map.new<str, str>()
provide { std.sys.Clock.Test, workers.Env.Memory(entries), workers.Kv.Memory } {
    let put = hello_kv.handle(kv_request(.Put, "/kv/foo", "?ttl=60", "bar"))
    assert put.status == 201u16

    std.sys.Clock.Test.advance(std.time.seconds(60))
    let expired = hello_kv.handle(kv_request(.Get, "/kv/foo", "", ""))
    assert expired.status == 404u16
}
```

Virtual time via `std.sys.Clock.Test` makes TTL expiry deterministic, and Blood's built-in `verify.property` runs directly against Workers handlers. Portable `sql.Db` handlers such as `d1_todos.handle` can likewise run locally with `provide { std.sys.Clock.Live, std.sys.Random.Live, sql.sqlite.Memory }` before targeting D1 (host-only routes like `/todos/session`, which use `workers.d1.with_session` and `SessionLive` with client-persisted bookmarks, run in Wasm/`workerd`). See [`tests/integration/src/hello_kv_tests.blood`](tests/integration/src/hello_kv_tests.blood), [`tests/integration/src/d1_todos_tests.blood`](tests/integration/src/d1_todos_tests.blood), and [`examples/d1-todos/main.blood`](examples/d1-todos/main.blood).

### Linear types for Workers resources

Forgotten `ack()` calls, double-acknowledged queue deliveries, or skipped multipart completion/abort calls fail at compile time. `workers-blood` models `workers.QueueMessage<T>`, `workers.R2Multipart`, `workers.host.ResponseToken`, `workers.host.ResponseWriter`, `workers.host.IncomingEmail`, `workers.host.WebSocketClient`, `workers.host.WorkflowSubscription`, `workers.host.RpcReply`, and `workers.http.SseWriter` as linear values that must be consumed exactly once (for fallible remote operations like `R2Multipart.abort`, the type enforces attempting completion or abort even if the remote call itself fails):

```blood
pub fn handle_queue(_queue: str, move msg: workers.QueueMessage<Vec<u8>>) -> workers.QueueDisposition needs { workers.Kv }
```

Returning from `handle_queue` without consuming `msg` via `msg.ack()`, `msg.retry(...)`, or `msg.retry_default()` is a compile error. For deferred deliveries in an `Option<QueueDisposition>` handler dispatched with `workers.host.dispatch_queue_optional` (taking a decoded `workers.RawQueueBatch` from `workers.decode_queue_batch(bytes)`), register the deferred task via `workers.host.wait_until_json` first and return `msg.implicit()` only after registration succeeds (returning `.Some(msg.retry(...))` on error). See [`examples/queue-fetch/main.blood`](examples/queue-fetch/main.blood) (queue `ack`/`retry`), [`tests/integration/src/queue.blood`](tests/integration/src/queue.blood) (`dispatch_queue_optional` and `msg.implicit()`), and [`examples/r2-objects/main.blood`](examples/r2-objects/main.blood) (linear `R2Multipart` completion/abort).

### Platform invariants in types and a zero-capability core

- **Validated and refined types**: Workers constraints such as `KvKey`, `R2Key`, `KvTtl` (minimum 60s), `QueueDelay`, and `StatusCode` are checked at the boundary and carried in types; HTTP headers use `std.SecureMap`.
- **Direct async via JSPI**: The embedded zero-dependency JSPI bridge suspends and resumes Wasm execution across JavaScript Promises, letting handlers call async Workers APIs as ordinary synchronous calls.
- **Zero-capability core**: The core `workers` package runs with `caps: []` and zero external runtime dependencies.

## Start a new project

Install [Blood and its compiler prerequisites](https://github.com/anomalyco/blood), Node.js and npm.

```sh
curl -fsSL https://raw.githubusercontent.com/hayatosc/workers-blood/main/create.sh | sh -s -- my-app
cd my-app
npm install
blood pkg lock
blood pkg fetch
npm start
```

The [template](_templates/cloudflare/worker-blood) builds your Worker and starts a local server. Edit `main.blood` for the handler and `cloudflare.config.ts` for the Worker name and bindings. Set the name before running `npm run deploy`.

## A Worker in Blood

Keep handlers portable by declaring only the services they need, then wire host layers at the Wasm boundary:

```blood
namespace my_worker

pub fn handle(_req: workers.Request) -> workers.Response needs { workers.Env } {
    let greeting = workers.Env.get("GREETING") ?? "Hello from Blood on Cloudflare Workers!"
    workers.Response.ok_text(greeting)
}

@export("wb_handle_fetch")
pub fn wb_handle_fetch(bytes: [u8]) {
    provide { workers.host.Host, workers.host.EnvHost } {
        workers.host.dispatch_fetch(bytes, handle)
    }
}
```

`handle` reads `GREETING` through `workers.Env`. The Wasm entry supplies `workers.host.EnvHost`, while native tests supply `workers.Env.Memory(entries)`. See the [hello-kv handler](examples/hello-kv/main.blood) and its [Wasm entry](examples/hello-kv/wasm/entry.blood).

## Install the SDK

In an existing Blood package, add the core SDK.

```sh
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/workers --allow-ffi
```

The core package uses `caps: []`. Add [`workers.d1`](pkg/d1) for `sql.Db` or [`workers.http`](pkg/http) for `http.App`, `http.Call`, `@derive(http.Api)`, server-sent events and HTTP/2. Keep the packages on the same revision.

```sh
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/d1 --name workers.d1 --caps Clock --allow-ffi
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/http --name workers.http --caps Clock,Fs,Net,Process,Random,Scheduler --allow-ffi
```

For missing transitive capabilities, repeat the command with `--dry-run` and add the printed grants to your manifest.

Build the [Wasm entry](_templates/cloudflare/worker-blood/package.blood) as a `wasm32-unknown-unknown` cdylib. From a [native build package](_templates/cloudflare/worker-blood/entrypoint/main.blood) with filesystem access, write `workers.worker_js("./app.wasm")` to `worker.mjs` next to `app.wasm`. Set `entrypoint` in `cloudflare.config.ts` to that JavaScript file.

## Feature coverage

| Area | Workers APIs |
| --- | --- |
| HTTP | Buffered and streaming requests and responses, forms, compression, HTMLRewriter, Hono middleware, Cache API and outbound fetch |
| Storage | KV, R2, D1, Durable Objects, Hyperdrive and Secrets Store |
| Services and events | Queues, Workflows, service bindings, RPC, dispatch namespaces, rate limiting, scheduled events, Email Workers and Pages Functions |
| Networking | WebSockets, TCP sockets and inbound TCP and UDP handlers |
| AI and media | Workers AI, AI Search, Vectorize, Images, Media Transformations and Stream |
| Analytics | Analytics Engine, Analytics SQL, Basin Pipelines and Tail Workers |

See the [SDK guide](skills/workers-blood/SKILL.md) for package selection, entrypoints and resource lifetimes.

## Examples

| Example | Use case |
| --- | --- |
| [hello-kv](examples/hello-kv) | Store greetings in KV, read keys in bulk and stream downloads |
| [http-api](examples/http-api) | Serve a typed `GET /hello/{name}` route with `@derive(http.Api)` |
| [d1-todos](examples/d1-todos) | Manage todos with D1, atomic batches and session bookmarks |
| [queue-fetch](examples/queue-fetch) | Enqueue jobs, check the backlog and store deliveries in KV |
| [r2-objects](examples/r2-objects) | Upload files in parts and stream conditional or ranged downloads |

### Run an example locally

Install [mise](https://mise.jdx.dev/) 2026.12.0 or later and Blood's compiler prerequisites. Run these commands from the repository root.

```sh
mise trust
mise bootstrap
bun run --cwd examples/hello-kv build
bun run test examples/hello-kv/worker.test.ts
```

The `hello-kv` test runs locally on `workerd` with a simulated KV namespace. You can run it without a Cloudflare account.

Inspired by [syumai/workers-go](https://github.com/syumai/workers-go).
