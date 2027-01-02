# workers-blood Wiring Reference

## Wasm event exports & dispatchers

Export only the events your Worker handles in the `wasm/` cdylib package. Always provide `workers.host.Host` alongside any binding host layers inside the exported function.

| `@export` name | Use case | Dispatcher in `workers.host` |
| --- | --- | --- |
| `wb_handle_fetch` | Buffered HTTP fetch | `dispatch_fetch(bytes, handler)` |
| `wb_handle_stream` | Streaming HTTP fetch / WebSocket upgrade | `dispatch_stream(bytes, handler)` |
| `wb_handle_hono` | Hono middleware (`createHonoMiddleware`) | `dispatch_stream` + `hono_next` |
| `wb_handle_body` | Streaming request body callback | host stream callback |
| `wb_handle_task` | Deferred `waitUntil` background task | host task callback |
| `wb_handle_queue` | Queue consumer (`WKQ1` batch) | `dispatch_queue` / `dispatch_queue_batch` / `dispatch_queue_optional` |
| `wb_handle_queue_v8` | Queue consumer with V8 metadata/headers | `dispatch_queue` / `dispatch_queue_batch` |
| `wb_handle_scheduled` | Cron trigger | `dispatch_scheduled(bytes, handler)` |
| `wb_handle_email` | Email Workers | `dispatch_email(bytes, handler)` |
| `wb_handle_durable` | Durable Object `fetch` | `dispatch_fetch` / `dispatch_stream` |
| `wb_handle_alarm` | Durable Object `alarm` | `dispatch_alarm(bytes, handler)` |
| `wb_handle_websocket` | Hibernating WebSocket events | `dispatch_websocket(bytes, handler)` |
| `wb_handle_workflow` | Cloudflare Workflow `run` | `dispatch_workflow(bytes, handler)` |
| `wb_handle_workflow_step` | Cloudflare Workflow step execution | `dispatch_workflow_step(bytes, handler)` |
| `wb_handle_rpc` | Service binding / WorkerEntrypoint RPC | `dispatch_rpc` / `dispatch_rpc_reply` |
| `wb_handle_tail` | Tail Worker | `dispatch_tail(bytes, handler)` |
| `wb_handle_connect` | Inbound TCP/UDP socket handler | `dispatch_connect(bytes, handler)` |

## Service → Host layer → Test / Memory layer

All host layers under `workers.host` require `workers.host.Host` (except `Clock` → `ClockHost` and `Console` → `ConsoleHost`).

| Service (`needs { ... }`) | Production layer | Native test layer |
| --- | --- | --- |
| `workers.Env` | `workers.host.EnvHost` | `workers.Env.Memory(entries)` |
| `workers.Kv`, `KvNamespace`, `KvBulk` | `workers.host.KvHost` | `workers.Kv.Memory` *(needs `std.sys.Clock.Test`)* |
| `workers.R2` | `workers.host.R2Host` | `workers.R2.Memory` |
| `workers.Cache` | `workers.host.CacheHost` | `workers.Cache.Memory` or `workers.Cache.TimedMemory` *(needs `std.sys.Clock.Test`)* |
| `workers.Fetcher` | `workers.host.FetcherHost` / `BoundFetcher(client)` | `workers.Fetcher.Memory(routes)` |
| `workers.ExecutionContext` | `workers.host.ExecutionContextHost` | `workers.ExecutionContext.Memory(ctx_log)` |
| `workers.Queue`, `QueueBatch` | `workers.host.QueueHost` | `workers.Queue.Memory(queue_log)` |
| `workers.DurableStorage`, `DurableBatch`, `DurableWriteBatch` | `workers.host.DurableStorageHost` | `workers.DurableStorage.Memory` / `SharedMemory(entries)` |
| `workers.DurableAlarm` | `workers.host.DurableAlarmHost` | `workers.DurableAlarm.Memory` *(needs `std.sys.Clock.Test`)* |
| `workers.host.RateLimiter` | `workers.host.RateLimiter.Live` | `workers.host.RateLimiter.Memory(state)` *(needs `std.sys.Clock.Test`)* |
| `workers.host.EmailSender` | `workers.host.EmailSender.Live` | `workers.host.EmailSender.Memory(outbox)` |
| `workers.host.AnalyticsEngine`, `AnalyticsBytes` | `workers.host.AnalyticsEngine.Live` | `workers.host.AnalyticsEngine.Memory(state)` |
| `workers.host.Pipeline` | `workers.host.Pipeline.Live` | `workers.host.Pipeline.Memory(log)` |
| `workers.host.WebSocket` | `workers.host.WebSocket.Live` | `workers.host.WebSocket.Memory(socket)` |
| `workers.host.WebSocketSession` | `workers.host.WebSocketSession.Live(socket)` | `workers.host.WebSocketSession.Memory(state)` |
| `workers.host.WebSocketGroup`, `WebSocketConnections` | `workers.host.WebSocketGroup.Live` | `workers.host.WebSocketGroup.Memory(sockets)` |
| `workers.host.WorkflowSteps` | `workers.host.WorkflowSteps.Live` | `workers.host.WorkflowSteps.Replay(history)` |
| `sql.Db` *(via `workers.d1`)* | `workers.d1.Live(binding)` / `SessionLive(session)` / `DurableLive` | `sql.sqlite.Memory` *(portable SQL only)* |
| `http.Call` *(via `workers.http`)* | `workers.http.FetchCall` / `StreamCall(client)` | `workers.http.FetchCall` + `workers.Fetcher.Memory(routes)` |
| `std.sys.Clock` | `workers.host.Clock` | `std.sys.Clock.Test` |
| `std.Log` | `workers.host.Console(min_level)` | standard test logger |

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
