---
name: workers-blood
description: Build, wire, and test Cloudflare Workers in Blood with workers-blood. Use whenever a task touches workers.* Blood packages, wb_handle_* Wasm exports, JSPI bridge setup, Cloudflare Workers bindings or events, in-memory native tests, or the workers.d1 / workers.http adapters.
---

# workers-blood

Use the upstream `blood` skill for Blood syntax, compiler diagnostics, and standard-library APIs. This skill covers `workers-blood` architecture, boundary rules, and wiring. Treat public Blood signatures and `js/worker.ts` as the source of truth for exact API details.

For quick lookup tables of `@export("wb_handle_*")` entrypoints, Service → Host / Memory layer mappings, and linear resource terminal operations, read [`references/wiring.md`](references/wiring.md).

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
3. From a separate native build package with filesystem access, emit the JS entrypoint with `workers.worker_js("./app.wasm")` (or `workers.pages_function_js("./app.wasm")` for Pages Functions). When you also need Durable Object, Workflow, or `WorkerEntrypoint` RPC class exports, emit `workers.bridge_js()` (which outputs only the runtime and factory functions) and append the Wasm import, `export default createWorker(...)`, and **only** the factories and classes whose `wb_handle_*` exports exist in your Wasm module — each factory throws `Missing wb_handle_* export` at module load if its export is absent. See `tests/workerd/worker.ts` and `tests/workerd/http/worker.ts` for full examples (including hibernating WebSockets):

```js
// Durable Object (keep only the factories matching your Wasm exports)
import { DurableObject } from "cloudflare:workers";
import wasm from "./app.wasm";
const fetchObject = createDurableObjectFetch(wasm); // requires wb_handle_durable
const alarmObject = createDurableObjectAlarm(wasm); // requires wb_handle_alarm
export default createWorker(wasm);
export class MyDurableObject extends DurableObject {
  fetch(request) { return fetchObject(request, this.env, this.ctx); }
  alarm(info) { return alarmObject(info, this.env, this.ctx); }
}
```

```js
// Workflow (requires wb_handle_workflow)
import { WorkflowEntrypoint } from "cloudflare:workers";
import wasm from "./app.wasm";
const runWorkflow = createWorkflow(wasm);
export default createWorker(wasm);
export class MyWorkflow extends WorkflowEntrypoint {
  run(event, step) { return runWorkflow(event, step, this.env, this.ctx); }
}
```

```js
// WorkerEntrypoint RPC (requires wb_handle_rpc)
import { WorkerEntrypoint } from "cloudflare:workers";
import wasm from "./app.wasm";
const rpc = createRpcHandler(wasm);
export default createWorker(wasm);
export class MyService extends WorkerEntrypoint {
  greet(name) { return rpc({ name }, this.env, this.ctx); }
}
```

## Boundary rules

- **Invocation isolation**: Every Workers event runs in a fresh Wasm instance. Never persist JS handles (streams, sockets, service stubs, D1 sessions) across invocations; persist bookmarks, IDs, or plain data.
- **Native test wiring**: Check each `Memory` layer's required clock or state in [`references/wiring.md`](references/wiring.md). `workers.Kv.Memory`, `workers.Cache.TimedMemory`, `workers.DurableAlarm.Memory`, and `workers.host.RateLimiter.Memory` require a `std.sys.Clock.TestControl` provider (usually `std.sys.Clock.Test`); advance virtual time with `std.sys.Clock.Test.advance(...)`. Use `sql.sqlite.Memory` (with `std.sys.Clock.Live` and `std.sys.Random.Live`) for portable `sql.Db` logic, not D1 session bookmarks.
- **Linear resources**: Consume `workers.QueueMessage<T>`, `workers.R2Multipart`, `workers.host.ResponseToken`, `workers.host.ResponseWriter`, `workers.host.IncomingEmail`, `workers.host.WebSocketClient`, `workers.host.WorkflowSubscription`, `workers.host.RpcReply`, and `workers.http.SseWriter` exactly once via their terminal operation (see [`references/wiring.md`](references/wiring.md)). Non-linear invocation resources (`workers.host.BodyStream`, socket handles) must still be consumed, forwarded, closed, or canceled and never reused after failure or transfer.
- **Error separation**: Keep `workers.host.CallError.MissingBinding`, `.Timeout`, `.BadWire`, and `.Failed` distinct from `Option.None`. Never collapse transport or binding failures into a cache miss or silent empty result.
- **JSON integer safety**: JavaScript JSON cannot represent all 64-bit integers exactly. Encode IDs outside `±(2^53 - 1)` as strings in JSON APIs.
