---
name: workers-blood
description: Build, wire, and test Cloudflare Workers in Blood with workers-blood. Use whenever a task touches workers.* Blood packages, wb_handle_* Wasm exports, JSPI bridge setup, Cloudflare Workers bindings or events, in-memory native tests, or the workers.d1 / workers.http adapters.
---

# workers-blood

Use the upstream `blood` skill for Blood syntax, compiler diagnostics, and standard-library APIs. This skill covers `workers-blood` architecture, boundary rules, and wiring. Treat public Blood signatures, `js/worker.ts`, `examples/`, and `tests/` as the source of truth for exact API details.

For quick lookup tables of `@export("wb_handle_*")` entrypoints, Service → Host / Memory layer mappings, and linear resource terminal operations, read [`references/wiring.md`](references/wiring.md). For runnable patterns, see `examples/hello-kv` (KV CRUD/bulk/streaming), `examples/http-api` (`@derive(http.Api)`), `examples/d1-todos` (D1 batches/sessions), `examples/queue-fetch` (Queues + KV), `examples/r2-objects` (R2 multipart/ranged streaming), and `tests/workerd/` (Durable Objects, Workflows, RPC, Hono, hibernating WebSockets).

## Choose the package

| Package | Use for | Boundary |
| --- | --- | --- |
| `workers` | HTTP, bindings, events, streams, and native memory tests | `caps: []`; `wb_*` FFI; zero external runtime deps |
| `workers.d1` | Blood `sql.Db` on D1 or SQLite-backed Durable Objects | adds `.Clock`; requires `--allow-ffi` |
| `workers.http` | Blood `http.App`, `http.Call`, `@derive(http.Api)`, SSE, HTTP/2 | adds `.Clock`, `.Fs`, `.Net`, `.Process`, `.Random`, `.Scheduler`; requires `--allow-ffi` |

Keep `workers`, `workers.d1`, and `workers.http` pinned to the same revision. When `blood pkg add` reports missing transitive capabilities, run it with `--dry-run` and copy the printed grants into your manifest.

## Standard architecture

Keep application handlers portable by declaring only abstract services in `needs { ... }`. Wire host layers only at the Wasm boundary, and wire `Memory` layers in native `blood test`.

```blood
// Portable handler (library package — no --allow-undefined)
pub fn handle(_req: workers.Request) -> workers.Response needs { workers.Env, workers.Kv } {
    ...
}

// Wasm cdylib entry (separate wasm/ package with --allow-undefined)
@export("wb_handle_fetch")
pub fn wb_handle_fetch(req_bytes: [u8]) {
    provide { workers.host.Host, workers.host.EnvHost, workers.host.KvHost } {
        workers.host.dispatch_fetch(req_bytes, handle)
    }
}

// Native unit test (no JS runtime or workerd)
test "handler works in memory" {
    let entries: Map<str, str> = Map.new<str, str>()
    let req = workers.Request { method: .Get, url: "https://example.com/", path: "/", query: "", headers: workers.Headers.new(), body: std.bytes.of_str("") }
    provide { std.sys.Clock.Test, workers.Env.Memory(entries), workers.Kv.Memory } {
        let resp = handle(req)
        assert resp.status == 200u16
    }
}
```

### Build & entrypoint wiring

1. Put `ffi: Ffi { symbols: ["wb_*"], common: Link { ld_flags: ["--allow-undefined"] } }` **only** in the Wasm entry `package.blood` — never in library packages, or native `blood test` fails.
2. Compile the Wasm entry as a `wasm32-unknown-unknown` cdylib.
3. From a separate native build package with filesystem access, emit the JS entrypoint:
   - Standard Worker: `workers.worker_js("./app.wasm")` (emits `export default createWorker(wasm)`).
   - Pages Functions: `workers.pages_function_js("./app.wasm")` (emits the named `onRequest` export via `createPagesFunction(wasm)`, not a Worker default export).
   - Workers with class exports (`DurableObject`, `WorkflowEntrypoint`, or `WorkerEntrypoint` RPC): emit `workers.bridge_js()` (runtime and factory functions only) and append a single `import wasm from "./app.wasm"`, a single default export wrapping `createWorker(wasm)`, and **only** the factories and class methods whose `wb_handle_*` exports exist in your Wasm module (calling any factory whose export is missing throws `Missing wb_handle_* export` at module load). Declare exported Durable Object and Workflow classes under `worker.exports` in `cloudflare.config.ts` using the same key as the exported JS class name (for example `MyDurableObject: exports.durableObject(...)`, as in `tests/workerd/cloudflare.config.ts` and `tests/workerd/http/cloudflare.config.ts`), and forward them into `env` via `exports` under the exact binding names your Blood handlers request (such as `MY_DO` below). Example for a fetch-only Durable Object (`wb_handle_durable`):

```js
// appended after workers.bridge_js()
import { DurableObject, exports } from "cloudflare:workers";
import wasm from "./app.wasm";
const fetchObject = createDurableObjectFetch(wasm);
const worker = createWorker(wasm);
export class MyDurableObject extends DurableObject {
  fetch(request) { return fetchObject(request, this.env, this.ctx); }
}
export default {
  ...worker,
  fetch(request, env, ctx) {
    return worker.fetch(request, { ...env, MY_DO: exports.MyDurableObject }, ctx);
  },
};
```

For additional class exports in the same entrypoint file, add only the matching factories and delegating methods from `tests/workerd/worker.ts` (`createDurableObjectAlarm` for `wb_handle_alarm`, `createDurableObjectWebSocket` for `wb_handle_websocket`) and `tests/workerd/http/worker.ts` (`createWorkflow` for `wb_handle_workflow`, `createRpcHandler` for `wb_handle_rpc`).

## Boundary rules

- **Invocation isolation**: Every Workers event runs in a fresh Wasm instance. Never persist JS handles (streams, sockets, service stubs, D1 sessions) across invocations; persist bookmarks, IDs, or plain data.
- **Native test wiring**: Check each `Memory` layer's required clock or state in [`references/wiring.md`](references/wiring.md). `workers.Kv.Memory`, `workers.Cache.TimedMemory`, `workers.DurableAlarm.Memory`, and `workers.host.RateLimiter.Memory` require a `std.sys.Clock.TestControl` provider — usually `std.sys.Clock.Test` (advance with `std.sys.Clock.Test.advance(...)`); custom `TestControl` providers control virtual time through their own backing state. Use `sql.sqlite.Memory` (with `std.sys.Clock.Live` and `std.sys.Random.Live`) for portable `sql.Db` logic, not D1 session bookmarks.
- **Linear resources**: Consume `workers.QueueMessage<T>`, `workers.R2Multipart`, `workers.host.ResponseToken`, `workers.host.ResponseWriter`, `workers.host.IncomingEmail`, `workers.host.WebSocketClient`, `workers.host.WorkflowSubscription`, `workers.host.RpcReply`, and `workers.http.SseWriter` exactly once via their terminal operation (see [`references/wiring.md`](references/wiring.md)). Non-linear invocation resources (`workers.host.BodyStream`, socket handles) must still be consumed, forwarded, closed, or canceled and never reused after failure or transfer.
- **Error separation**: Keep `workers.host.CallError.MissingBinding`, `.Timeout`, `.BadWire`, and `.Failed` distinct from `Option.None`. Never collapse transport or binding failures into a cache miss or silent empty result.
- **JSON integer safety**: JavaScript JSON cannot represent all 64-bit integers exactly. Encode IDs outside `±(2^53 - 1)` as strings in JSON APIs.
