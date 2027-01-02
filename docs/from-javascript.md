# Coming from JavaScript

What a Worker in JavaScript does, and where it is in Blood. Each row links to code that runs.

| JavaScript                                          | Blood                                                                                       | See                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `export default { fetch, scheduled, queue, email }` | One `wb_main` that calls `workers.host.on_fetch`, `on_scheduled`, `on_queue` and `on_email` | [visits](../examples/visits/wasm/entry.blood)         |
| `env.NOTES.get(key)`                                | A service with `@workers.binding("NOTES")` and `@derive(workers.KvBinding)`                 | [hello-kv](../examples/hello-kv/main.blood)           |
| `env.GREETING`                                      | `workers.Env.get("GREETING")`                                                               | [hello-kv](../examples/hello-kv/main.blood)           |
| `class Room extends DurableObject`                  | A service with `@derive(workers.DurableObject)` and a layer that implements it              | [visits](../examples/visits/main.blood)               |
| `class Prices extends WorkerEntrypoint`             | A service with `@derive(workers.Entrypoint)`                                                | [checkout](../examples/checkout/main.blood)           |
| `step.do('charge', ...)`                            | An operation of a service with `@derive(workers.Workflow)`                                  | [checkout](../examples/checkout/main.blood)           |
| `Promise.all([fetch(a), fetch(b)])`                 | `workers.start_fetch` and `workers.wait_all`                                                | below                                                 |
| `ctx.waitUntil(promise)`                            | `workers.Pending.in_background(call)`                                                       | below                                                 |
| `new Response(stream)`                              | `workers.host.on_stream` and a `ResponseToken`                                              | [r2-objects](../examples/r2-objects/wasm/entry.blood) |
| `state.acceptWebSocket(socket)`                     | `workers.host.upgrade_hibernating_websocket`                                                | [chat](../examples/chat/wasm/entry.blood)             |
| `await db.prepare(sql).bind(id).all()`              | `sql"SELECT ... WHERE id = $id".query_as<Row>()` with `workers.d1`                          | [d1-todos](../examples/d1-todos/main.blood)           |
| `AbortSignal.timeout(ms)`                           | `workers.host.AbortSignal.timeout(ms)` on `FetchClient.signal`                              | [tests](../tests/workerd/http/wasm/src/entry.blood)   |
| Any other API                                       | `workers.host.JsValue.global("Name")`, then `.call`, `.construct` or `.field`               | [tests](../tests/workerd/http/wasm/src/entry.blood)   |

## Calls wait, unless you start them

A call looks like any other function call, and Blood waits for it. There is no `await`. To overlap calls, start them and wait for them together.

```blood
namespace my_worker

/// Two prices at once, and a note in KV that the visitor does not wait for.
pub fn compare(a: workers.Request, b: workers.Request, seen: workers.KvKey) -> u64 needs { workers.Calls } fails { workers.Failure } {
    workers.Pending.in_background(workers.start_kv_put("NOTES", seen, [1u8]))?
    let calls: Vec<workers.Pending<workers.Response>> = [workers.start_fetch(a), workers.start_fetch(b)]
    let size = 0u64
    for response in workers.wait_all(move calls)? { size = size + response.body.len() }
    size
}
```

A started call is a linear value: code that neither waits for it nor leaves it in the background does not compile.

## A function says what it touches

`needs` lists the bindings a function can reach, and `fails` the errors it can return. Only the Wasm entry names the layers that talk to the host, so a native test can give the same function its layers in memory.

```blood
namespace my_worker

@workers.binding("SESSIONS")
@derive(workers.KvBinding)
pub service Sessions {
    fn get(key: workers.KvKey) -> Option<Vec<u8>> fails { workers.KvError }
}

pub fn show(id: str) -> workers.Response needs { Sessions } fails { workers.KvError } {
    match Sessions.get(workers.KvKey.parse(id)?)? {
        .Some(body) => workers.Response.bytes(200u16, "application/json", body),
        .None => workers.Response.not_found("no session"),
    }
}

test "an unknown session is not found" {
    provide { workers.Memory, Sessions.Bound } {
        assert show("nobody")?.status == 404u16
    }
}
```

`Sessions` declares only `get`, so nothing that needs it can write.

## Errors are values

Nothing throws. A binding that refuses a call fails with its service's error, and `failure()` turns that into a `workers.Failure` with the name, message and status JavaScript gave, and whether trying again may help. `Response.from_failure` answers 503 when it may and 500 when not, without the reason, which belongs in the log.

## Nothing outlives an event

A Wasm instance serves one event at a time and then, usually, another. Streams, sockets, stubs and every other handle stop working when their event ends. Keep IDs or plain data in storage instead. What a Durable Object holds in memory in JavaScript belongs in `workers.DurableStorage` or in a socket's state here.
