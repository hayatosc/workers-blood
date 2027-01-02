# workers-blood

[![CI](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml/badge.svg)](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml)

Build Cloudflare Workers in [Blood](https://github.com/anomalyco/blood). The SDK ships a zero-dependency JavaScript Promise Integration (JSPI) bridge that lets Wasm handlers call asynchronous Workers APIs.

Blood tracks which bindings a handler needs and makes you finish resources such as response tokens and queue deliveries exactly once. You can test handlers with in-memory services before running the compiled Worker on `workerd`.

The SDK is experimental. Commit `package.lock` to pin the SDK revision.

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

`handle` reads the `GREETING` binding through `workers.Env`. The Wasm entry supplies `workers.host.EnvHost`. Native tests can supply `workers.Env.Memory(entries)`. See the [hello-kv handler](examples/hello-kv/main.blood) and its [Wasm entry](examples/hello-kv/wasm/entry.blood).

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
| HTTP | Buffered and streaming requests and responses, forms, compression, HTMLRewriter, Browser Run, Hono middleware, Cache API and outbound fetch |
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
