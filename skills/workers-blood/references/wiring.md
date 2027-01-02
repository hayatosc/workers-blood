# workers-blood Wiring Reference

## Wasm event exports & dispatchers

Export only the events your Worker handles in the `wasm/` cdylib package. Always provide `workers.host.Host` alongside any binding host layers inside the exported function; if the handler also uses `std.sys.Clock` or `std.Log`, additionally provide `workers.host.ClockHost` + `workers.host.Clock` or `workers.host.ConsoleHost` + `workers.host.Console(min_level)`.

For HTTP fetch, choose the export name by how the **request body** is consumed (`wb_handle_fetch` buffers the incoming body into `req.body`; `wb_handle_stream` sends headers-only so the handler reads `request_body()`). Either fetch export can use either `dispatch_fetch` or `dispatch_stream` depending on whether the **response** is buffered or streamed.

| `@export` name | Use case | Dispatcher in `workers.host` |
| --- | --- | --- |
| `wb_handle_fetch` | HTTP fetch with buffered request body (`req.body`) | `dispatch_fetch(bytes, handler)` / `dispatch_stream(bytes, handler)` |
| `wb_handle_stream` | HTTP fetch with streaming request body (`request_body()`) or WebSocket upgrade | `dispatch_stream(bytes, handler)` / `dispatch_fetch(bytes, handler)` |
| `wb_handle_hono` | Hono middleware (`createHonoMiddleware`) | `dispatch_stream` + `hono_next` |
| `wb_handle_body` | Generated-body producer callback for `BodyStream.generate` (`write_body_*`) | no dispatcher — implement the export directly with `write_body_slice` / `write_body_chunk` / `write_body_stream` |
| `wb_handle_task` | Deferred background task scheduled by `workers.host.wait_until_json` (runs in a new Wasm instance; `workers.ExecutionContext.wait_until(BackgroundTask)` runs directly in JS `ctx.waitUntil` and does not invoke `wb_handle_task`) | no dispatcher — decode the payload in the export with `decode_task(bytes)` |
| `wb_handle_queue` | Queue consumer (`WKQ1` batch) | `dispatch_queue(bytes, handler)` *(writes all dispositions once after the batch)*; `dispatch_queue_batch(batch, handler)` / `dispatch_queue_optional(batch, handler)` *(takes `batch` from `workers.decode_queue_batch(bytes)`; `dispatch_queue_optional` applies dispositions per message inside the loop, so it is non-atomic on a mid-batch trap)* |
| `wb_handle_queue_v8` | Queue consumer with metadata-only `WKQ1` frames (bodies kept by-reference on invocation; fetched via `queue_v8_body`) | `dispatch_queue(bytes, handler)`; `dispatch_queue_batch(batch, handler)` / `dispatch_queue_optional(batch, handler)` *(same `decode_queue_batch(bytes)` and per-message non-atomicity semantics as `wb_handle_queue`)* |
| `wb_handle_scheduled` | Cron trigger | `dispatch_scheduled(bytes, handler)` |
| `wb_handle_email` | Email Workers | `dispatch_email(bytes, handler)` |
| `wb_handle_durable` | Durable Object `fetch` *(bridge buffers the incoming request body before invoking the handler — read `req.body`; `request_body()` is unavailable, though `dispatch_stream` can still stream responses)* | `dispatch_fetch` / `dispatch_stream` |
| `wb_handle_alarm` | Durable Object `alarm` | `dispatch_alarm(bytes, handler)` |
| `wb_handle_websocket` | Hibernating WebSocket events | `dispatch_websocket(bytes, handler)` |
| `wb_handle_workflow` | Cloudflare Workflow `run` | `dispatch_workflow(bytes, handler)` |
| `wb_handle_workflow_step` | Cloudflare Workflow step execution | `dispatch_workflow_step(bytes, handler)` |
| `wb_handle_rpc` | Service binding / WorkerEntrypoint RPC | `dispatch_rpc` / `dispatch_rpc_reply` |
| `wb_handle_tail` | Tail Worker | `dispatch_tail(bytes, handler)` |
| `wb_handle_connect` | Inbound TCP/UDP socket handler | `dispatch_connect(bytes, handler)` |

## Service → Production layer → Native test layer

Production host layers require `workers.host.Host` — including `*Host`/`Live` layers, `workers.host.BoundFetcher`, and the `workers.d1` `Live`/`SessionLive`/`DurableLive` layers — except `workers.host.Clock` → `workers.host.ClockHost` and `workers.host.Console` → `workers.host.ConsoleHost`. Native `Memory` and `Replay` test layers never require `workers.host.Host` and must not be paired with it in native `blood test`.

| Service (`needs { ... }`) | Production layer | Native test layer |
| --- | --- | --- |
| `workers.Env` | `workers.host.EnvHost` | `workers.Env.Memory(entries)` |
| `workers.Kv`, `KvNamespace`, `KvBulk` | `workers.host.KvHost` | `workers.Kv.Memory` *(needs `std.sys.Clock.TestControl`, e.g. `std.sys.Clock.Test`)* |
| `workers.R2` | `workers.host.R2Host` | `workers.R2.Memory` |
| `workers.Cache` | `workers.host.CacheHost` | `workers.Cache.Memory` *(no clock)* / `workers.Cache.TimedMemory` *(needs `std.sys.Clock.TestControl`, e.g. `std.sys.Clock.Test`)* |
| `workers.Fetcher` | `workers.host.FetcherHost` / `BoundFetcher(client)` | `workers.Fetcher.Memory(routes)` |
| `workers.ExecutionContext` | `workers.host.ExecutionContextHost` | `workers.ExecutionContext.Memory(ctx_log)` |
| `workers.Queue`, `QueueBatch` | `workers.host.QueueHost` | `workers.Queue.Memory(queue_log)` |
| `workers.DurableStorage`, `DurableBatch`, `DurableWriteBatch` | `workers.host.DurableStorageHost` | `workers.DurableStorage.Memory` / `SharedMemory(entries)` |
| `workers.DurableAlarm` | `workers.host.DurableAlarmHost` | `workers.DurableAlarm.Memory` *(needs `std.sys.Clock.TestControl`, e.g. `std.sys.Clock.Test`)* |
| `workers.host.RateLimiter` | `workers.host.RateLimiter.Live` | `workers.host.RateLimiter.Memory(state)` *(needs `std.sys.Clock.TestControl`, e.g. `std.sys.Clock.Test`)* |
| `workers.host.EmailSender` | `workers.host.EmailSender.Live` | `workers.host.EmailSender.Memory(outbox)` |
| `workers.host.AnalyticsEngine`, `AnalyticsBytes` | `workers.host.AnalyticsEngine.Live` | `workers.host.AnalyticsEngine.Memory(state)` |
| `workers.host.Pipeline` | `workers.host.Pipeline.Live` | `workers.host.Pipeline.Memory(log)` |
| `workers.host.WebSocket` | `workers.host.WebSocket.Live` | `workers.host.WebSocket.Memory(socket)` |
| `workers.host.WebSocketSession` | `workers.host.WebSocketSession.Live(socket)` | `workers.host.WebSocketSession.Memory(state)` |
| `workers.host.WebSocketGroup`, `WebSocketConnections` | `workers.host.WebSocketGroup.Live` | `workers.host.WebSocketGroup.Memory(sockets)` |
| `workers.host.WorkflowSteps` | `workers.host.WorkflowSteps.Live` | `workers.host.WorkflowSteps.Replay(history)` |
| `sql.Db` *(via `workers.d1`)* | `workers.d1.Live(binding)` *(needs `Host`)* / `SessionLive(session)` *(needs `Host` and a `Session` from `workers.d1.with_session`)* / `DurableLive` *(needs `Host`; Durable Object invocations only — uses `invocation.durable.storage`)* | `sql.sqlite.Memory` *(with `std.sys.Clock.Live`, `std.sys.Random.Live`; portable SQL only)* |
| `http.Call` *(via `workers.http`)* | `workers.http.FetchCall` *(needs `workers.Fetcher`, e.g. `workers.host.FetcherHost`)* / `workers.http.StreamCall(client)` *(needs `workers.host.Host`, `std.sys.Clock` via `Clock` + `ClockHost`)* | `workers.http.FetchCall` + `workers.Fetcher.Memory(routes)` |
| `std.sys.Clock` | `workers.host.Clock` *(needs `workers.host.ClockHost`)* | `std.sys.Clock.Test` |
| `std.Log` | `workers.host.Console(min_level)` *(needs `workers.host.ConsoleHost`)* | `std.Log.Null` *(discard)* / `std.Log.Sim` *(capture via `std.sim.Log`)* |

## Linear resources & terminal operations

Each linear type must be consumed **exactly once** on every control-flow path:

| Linear type | Terminal operations |
| --- | --- |
| `workers.host.ResponseToken` | `finish_fetch`, `finish_stream`, `start_response`, `StreamingResponse.finish`, `hono_next`, `upgrade_websocket`, `upgrade_hibernating_websocket`, `DurableObjectStub.forward_websocket`, `RpcService.forward_websocket` |
| `workers.host.ResponseWriter` | `ResponseWriter.finish` |
| `workers.QueueMessage<T>` | `ack`, `retry(delay_sec)`, `retry_default`, `implicit` *(transform with `decode_json`)* |
| `workers.R2Multipart` | `complete(parts)`, `complete_bytes(bytes)`, `complete_stream(body)`, `abort` *(upload parts with `upload_part` / `upload_part_stream`)* |
| `workers.host.IncomingEmail` | `accept`, `reject(reason)`, `forward(dest, ...)`, `forward_many(dests, ...)`, `reply(content)`, `retry` |
| `workers.host.WebSocketClient` | `close`, `close_with(code, reason)` |
| `workers.host.WorkflowSubscription` | `close` |
| `workers.host.RpcReply` | return from a `dispatch_rpc_reply` handler |
| `workers.http.SseWriter` | `SseWriter.finish` |
