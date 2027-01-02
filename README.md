# workers-blood

[![CI](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml/badge.svg)](https://github.com/hayatosc/workers-blood/actions/workflows/ci.yml)

Build Cloudflare Workers in [Blood](https://github.com/anomalyco/blood). The SDK ships a zero-dependency JavaScript Promise Integration (JSPI) bridge that lets Wasm handlers call asynchronous Workers APIs.

Blood tracks which bindings a handler needs and makes you finish resources such as request bodies and queue deliveries exactly once. You can test handlers with in-memory services before running the compiled Worker on `workerd`.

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

@workers.binding("NOTES")
@derive(workers.KvBinding)
pub service Notes {
    fn get(key: workers.KvKey) -> Option<Vec<u8>> fails { workers.KvError }
}

pub fn handle(req: workers.Request) -> workers.Response needs { Notes } {
    try {
        match Notes.get(workers.KvKey.from_path(req.path[1..])?)? {
            .Some(note) => workers.Response.bytes(200u16, "text/plain", note),
            .None => workers.Response.not_found("no such note"),
        }
    } catch {
        workers.KvError.Host { failure, .. } => workers.Response.from_failure(failure),
        _ => workers.Response.bad_request("invalid note name"),
    }
}

@export("wb_main")
pub fn wb_main(event: [u8]) {
    provide { workers.host.Live, Notes.Bound } {
        workers.host.on_fetch(event, handle)
    }
}

test "an unknown note is not found" {
    provide { workers.Memory, Notes.Bound } {
        assert handle(workers.Request.new(.Get, "https://example.com/tea")?).status == 404u16
    }
}
```

`handle` can read the `NOTES` namespace and nothing else, since `Notes` is all it `needs`. `wb_main` connects it to the Workers runtime, and the test to memory. Other events get a line of their own in `wb_main`, such as `workers.host.on_scheduled`.

Durable Objects, RPC entrypoints and Workflows are services too. The [examples](#examples) show each, and [Coming from JavaScript](docs/from-javascript.md) maps the APIs you know.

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

[Deploying](docs/deploying.md) explains the Wasm entry, the JavaScript module and the CLI that builds both. The [changelog](CHANGELOG.md) lists breaking changes and how to move.

## Feature coverage

| Area | Workers APIs |
| --- | --- |
| HTTP | Buffered and streaming requests and responses, forms, cookies, CORS, compression, HTMLRewriter, Hono middleware, Cache API and outbound fetch |
| Storage | KV, R2, D1, Durable Objects, Hyperdrive and Secrets Store |
| Services and events | Queues, Workflows, service bindings, RPC, dispatch namespaces, rate limiting, scheduled events, Email Workers and Pages Functions |
| Networking | WebSockets, TCP sockets and inbound TCP and UDP handlers |
| AI and media | Workers AI, AI Search, Vectorize, Images, Media Transformations and Stream |
| Analytics | Analytics Engine, Analytics SQL, Basin Pipelines and Tail Workers |

See the [SDK guide](skills/workers-blood/SKILL.md) for package selection, entrypoints and resource lifetimes, and [Limits](docs/limits.md) for memory, CPU time and what is missing.

## Examples

| Example | Use case |
| --- | --- |
| [hello-kv](examples/hello-kv) | Store greetings in KV, read keys in bulk and stream downloads |
| [http-api](examples/http-api) | Serve a typed `GET /hello/{name}` route with `@derive(http.Api)` |
| [d1-todos](examples/d1-todos) | Manage todos with D1, atomic batches and session bookmarks |
| [queue-fetch](examples/queue-fetch) | Enqueue jobs, check the backlog and store deliveries in KV |
| [r2-objects](examples/r2-objects) | Upload files in parts and stream conditional or ranged downloads |
| [visits](examples/visits) | Count in a Durable Object and file the count with a cron trigger |
| [chat](examples/chat) | Chat rooms on WebSockets that hibernate |
| [checkout](examples/checkout) | Carry an order through a Workflow, priced over RPC |
| [inbox](examples/inbox) | Summarize incoming email with Workers AI and forward it |
| [postgres](examples/postgres) | Keep notes in Postgres through Hyperdrive with Blood's own `pg` client |

### Run an example locally

Install [mise](https://mise.jdx.dev/) 2026.12.0 or later and Blood's compiler prerequisites. Run these commands from the repository root.

```sh
mise trust
mise bootstrap
bun run --cwd examples/hello-kv build
bun run test examples/hello-kv/worker.test.ts
```

The `hello-kv` test runs locally on `workerd` with a simulated KV namespace. You can run it without a Cloudflare account.

## License

[MIT](LICENSE)

Inspired by [syumai/workers-go](https://github.com/syumai/workers-go).
