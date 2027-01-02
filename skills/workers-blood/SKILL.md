---
name: workers-blood
description: Build or test Cloudflare Workers in Blood with workers-blood. Use whenever a task touches this repository, a workers.* Blood package, wb_* Wasm exports, JSPI, Workers bindings or events, or the workers.d1/workers.http adapters.
---

# workers-blood

Use the upstream `blood` skill for language syntax, compiler diagnostics and standard-library signatures. This skill only covers Workers-boundary rules that are easy to miss from those diagnostics. Treat public Blood signatures, `js/worker.ts`, examples and tests as the source of truth for API details.

## Choose the package

| Package | Use for | Boundary |
| --- | --- | --- |
| `workers` | HTTP, bindings, events, streams and native memory tests | `caps: []`; `wb_*` FFI; no external runtime dependency |
| `workers.d1` | Blood `sql.Db` on D1 or SQLite-backed Durable Objects | adds `.Clock`; requires `--allow-ffi` |
| `workers.http` | Blood `http.App`, `http.Call`, `@derive(http.Api)`, SSE and HTTP/2 | adds `.Clock`, `.Fs`, `.Net`, `.Process`, `.Random` and `.Scheduler`; requires `--allow-ffi` |

Keep the SDK, optional adapters and embedded bridge on the same revision. If installation rejects missing transitive capabilities, use the grants printed by `blood pkg add --dry-run` rather than copying grants from documentation.

## Start from this shape

Keep the portable handler independent from host setup. Name each binding once, as a service that declares only the operations the Worker uses. Provide host layers only at the boundary.

```blood
namespace my_worker

@workers.binding("SESSIONS")
@derive(workers.KvBinding)
pub service Sessions {
    fn delete(key: workers.KvKey) fails { workers.KvError }
}

pub fn handle(req: workers.Request) -> workers.Response needs { Sessions } {
    try {
        Sessions.delete(workers.KvKey.from_path(req.path[1..])?)?
        workers.Response.no_content()
    } catch {
        workers.KvError.InvalidKey { reason } => workers.Response.bad_request(reason),
        e => workers.Response.from_failure(e.failure()),
    }
}

@export("wb_main")
pub fn wb_main(event: [u8]) {
    provide { workers.host.Live, Sessions.Bound } {
        workers.host.on_fetch(event, handle)
    }
}
```

Add one `workers.host.on_*` line per event. Write Durable Objects, RPC entrypoints and Workflow steps as services with `@derive(workers.DurableObject)`, `Entrypoint` or `Workflow`, whose operations all end in `fails { workers.Failure }`, and list their `js_class()` in `workers.module_js`. `examples/visits` and `examples/checkout` are complete.

Put `ffi: Ffi { symbols: ["wb_*"], common: Link { ld_flags: ["--allow-undefined"] } }` only in the Wasm entry manifest. Build the entry as a `wasm32-unknown-unknown` cdylib, and write the JavaScript entry from a separate native package with `workers.worker_js("./app.wasm")` or `workers.module_js("./app.wasm", classes)`. `docs/deploying.md` has the CLI for both.

## Boundary rules

- A Wasm instance runs one host event at a time, and then another. Streams, sockets, service stubs, sessions and other JavaScript handles belong to one event. Persist bookmarks, object IDs or plain data, never handles.
- Portable services can use `Memory` layers in native tests. Check each layer's required clock or state before wiring it. In particular, pair `Kv.Memory` with `std.sys.Clock.Test` and advance time explicitly; use `sql.sqlite.Memory` for portable SQL logic, not D1 session semantics.
- Linear values are part of the API contract. Consume request bodies, started calls (`Pending`), response tokens and writers, SQL cursors, queue messages, multipart uploads, email deliveries, WebSocket clients and Workflow subscriptions exactly once through the documented terminal operation. `BodyStream`s and socket handles are invocation resources even when they are not linear: consume, forward, close or cancel them and never reuse them after failure or transfer.
- Distinguish `CallError.MissingBinding`, `.Invalid`, `.Timeout`, `.BadWire` and `.Failed` from an ordinary absent value. Any error's `failure()` gives the `workers.Failure` behind it; read a `CallError`'s before the next host call. Answer with `Response.from_failure`, which keeps the reason out of the body. Do not convert transport or decoding failure into a cache miss, empty result or automatic retry unless the API contract says so.
- JavaScript JSON cannot exactly represent every integer. Use strings for identifiers outside the safe-integer range in plain-JSON APIs.

## Find behavior

Do not duplicate API behavior in this skill. Read the closest runnable surface first:

| Area | Start with |
| --- | --- |
| Minimal Worker and KV | `examples/hello-kv` |
| Typed HTTP API | `examples/http-api` |
| Hono middleware | `createHonoMiddleware` in `js/worker.ts` and `wb_handle_hono` in `tests/workerd/http/wasm/src/entry.blood` |
| D1 batches and sessions | `examples/d1-todos` |
| Queue delivery and backlog metrics | `examples/queue-fetch` |
| R2 objects, multipart and conditional operations | `examples/r2-objects` |
| Durable Objects and cron | `examples/visits` |
| Hibernating WebSockets | `examples/chat` |
| RPC and Workflows | `examples/checkout` |
| Email and Workers AI | `examples/inbox` |
| `std.sys.Net` clients and Hyperdrive | `examples/postgres` |
| What the compiler refuses | `tests/refusals` |
| Bindings, events, sockets, RPC and host failures | `tests/workerd` |
| Example regression tests | `tests/integration` |
