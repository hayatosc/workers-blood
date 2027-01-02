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

Keep the portable handler independent from host setup. Declare effects on the handler, provide host layers only at the boundary, and export the events the Worker uses.

```blood
namespace my_worker

@export("wb_handle_fetch")
pub fn wb_handle_fetch(req_bytes: [u8]) {
    provide { workers.host.Host, workers.host.EnvHost, workers.host.KvHost } {
        workers.host.dispatch_fetch(req_bytes, handle)
    }
}
```

Put `ffi: Ffi { symbols: ["wb_*"], common: Link { ld_flags: ["--allow-undefined"] } }` only in the Wasm entry manifest. Build the entry as a `wasm32-unknown-unknown` cdylib. From a separate native build package with filesystem access, generate the JavaScript entry with `workers.worker_js("./app.wasm")`; compose `workers.bridge_js()` when Durable Object, Workflow or other JavaScript class exports are needed.

## Boundary rules

- A host event runs in a fresh Wasm instance. Streams, sockets, service stubs, sessions and other JavaScript handles belong to that invocation. Persist bookmarks, object IDs or plain data, never handles.
- Portable services can use `Memory` layers in native tests. Check each layer's required clock or state before wiring it. In particular, pair `Kv.Memory` with `std.sys.Clock.Test` and advance time explicitly; use `sql.sqlite.Memory` for portable SQL logic, not D1 session semantics.
- Linear values are part of the API contract. Consume response tokens and writers, queue messages, multipart uploads, email deliveries, WebSocket clients and Workflow subscriptions exactly once through the documented terminal operation. Body streams and socket handles are invocation resources even when they are not linear: consume, forward, close or cancel them and never reuse them after failure or transfer.
- Distinguish `CallError.MissingBinding`, `.Timeout`, `.BadWire` and `.Failed` from an ordinary absent value. Do not convert transport or decoding failure into a cache miss, empty result or automatic retry unless the API contract says so.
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
| Bindings, events, sockets, RPC and host failures | `tests/workerd` |
| Example regression tests | `tests/integration` |
