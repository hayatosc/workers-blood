---
name: workers-blood
description: Build and test Cloudflare Workers in Blood with workers-blood. Use for Wasm entrypoints, JSPI, HTTP streaming, WebSockets, TCP, scheduled events, Tail Workers, Email Workers, Pages Functions, Images, KV, R2, Cache, D1 sessions, Queues, Durable Objects, service RPC, Workflows, Workers AI, Vectorize, Analytics and the workers.http adapter.
---

# workers-blood

## Choose the package and effect

Follow the [installation instructions](../../README.md#use-the-sdk-in-another-project). Keep the bridge and the Blood packages on the same revision.

- `workers` has `caps: []` and uses `wb_*` FFI. Request only the services a handler needs, such as `workers.Kv` and `workers.Cache`. Supply `workers.host.Host` and the matching host layers at the Wasm boundary.
- Use `workers.host` directly for runtime-specific operations. The unqualified host APIs below live in this namespace and need `Host`. A JS handle is local to its invocation, not an identifier to put in KV or send to another Worker. When an operation returns `CallError`, distinguish `.MissingBinding`, `.Timeout`, `.BadWire` and `.Failed` from ordinary misses.
- `workers.d1` adds `sql.Db` and needs `.Clock` and `--allow-ffi` for calls through `workers.host.Host`. `workers.http` adds `http.App` and `@derive(http.Api)` and needs `.Clock`, `.Fs`, `.Net`, `.Process`, `.Random` and `.Scheduler`. Review the transitive grants printed by `blood pkg add --dry-run` for the consuming project.

For portable tests, replace host layers with `workers.Env.Memory`, `workers.Kv.Memory`, `workers.Cache.Memory`, `workers.R2.Memory`, `workers.Fetcher.Memory`, `workers.ExecutionContext.Memory` or `workers.Queue.Memory`. `Kv.Memory` also serves `KvNamespace`. Provide `std.sys.Clock.Test` alongside it, not `Clock.Live` or `Clock.Fixed`. It uses `Clock.TestControl` to read time without applying the per-read step. Advance time explicitly with `std.sys.Clock.Test.advance`. Use `sql.sqlite.Memory` for portable SQL logic, not for D1 session behavior. Test host-specific operations through the bridge on `workerd`.

## Wire the Wasm entry

Keep the Wasm entry separate from business logic. For a `my_worker.handle` that needs `workers.Env` and `workers.Kv`:

```blood
namespace my_worker.wasm

@export("wb_handle_fetch")
pub fn wb_handle_fetch(req_bytes: [u8]) {
    provide { workers.host.Host, workers.host.EnvHost, workers.host.KvHost } {
        workers.host.dispatch_fetch(req_bytes, my_worker.handle)
    }
}
```

Put `ffi: Ffi { symbols: ["wb_*"], common: Link { ld_flags: ["--allow-undefined"] } }` only in the [Wasm entry manifest](../../examples/hello-kv/wasm/package.blood). From the package that contains `wasm/`, build the entry and its other `@export` functions:

```sh
mkdir -p dist
blood build my_worker.wasm.wb_handle_fetch --target wasm32-unknown-unknown --emit cdylib -o dist/app.wasm
```

Use `workers.worker_js("./app.wasm")` for the default ESM entry or `workers.bridge_js()` to compose `createWorker(wasmModule)` with additional JS exports. Configure the entry and bindings in `cloudflare.config.ts`. Exporting a Wasm function alone does not configure a queue consumer or cron trigger.

For a [Pages Function](https://developers.cloudflare.com/pages/functions/api-reference/), `workers.pages_function_js(wasm_import_path)` generates a named `onRequest` export. Use `createPagesFunction(wasmModule)` to compose a custom Pages entry. Both use the same Wasm fetch exports as a Worker.

Read `pages_route<P>()` as a `PagesRoute<P>` with `function_path` and typed `params`. Use `str` for `[user]` and `Vec<str>` for `[[path]]`. `pages_data<T>(name)` reads one JSON field from middleware data and returns `.None` for missing or null values. To call `context.next(request)`, use `FetchClient.pages_next()` with `.fetch(req)` or `.stream(req, request_body()?)` in a streaming handler. The Pages APIs require a Pages context and fail with `.MissingBinding` outside it.

| Wasm export | Dispatch and lifetime |
| --- | --- |
| `wb_handle_fetch` | Buffered HTTP. `dispatch_fetch` accepts a handler returning `workers.Response`. Use `dispatch_stream` instead if you need a linear `ResponseToken` with a buffered request. |
| `wb_handle_stream` | Takes precedence over `wb_handle_fetch` for every request. The request contains headers but no buffered body. Use `dispatch_stream` and `request_body()` for the optional `BodyStream`. |
| `wb_handle_body` | Producer for `BodyStream.generate<T>`. Decode its payload with `decode_task<T>` and emit bytes with `write_body_chunk`. |
| `wb_handle_task` | Receives `wait_until` or `wait_until_json` payloads in a separate Wasm instance after registration succeeds. If registration fails, the caller retains any streams in the payload. Report task failure with `fail_event`. |
| `wb_handle_scheduled` | Call `dispatch_scheduled`. `ScheduledEvent` exposes `cron`, `scheduled_time_ms` and `no_retry()` for the active controller. |
| `wb_handle_email` | Use `dispatch_email` with a handler taking `move IncomingEmail` and returning `EmailDisposition`. Choose `accept()`, `reject(reason)`, `forward(destination)` or `retry()` exactly once. |
| `wb_handle_tail` | Call `dispatch_tail<E>` to receive the complete ordered batch of `TailItem<E>` values. `event` is optional. Use a typed projection for the triggering event or `std.json.Value` for mixed schemas. HTTP status and Worker outcome are independent. |
| `wb_handle_websocket` | Call `dispatch_websocket` for each event on an accepted connection. |
| `wb_handle_queue` | `dispatch_queue` rejects malformed WKQ1 batches before invoking the handler. For a valid batch it collects explicit decisions before returning them to JS. |
| `wb_handle_queue_v8` | Takes precedence over `wb_handle_queue`. Read bodies by message ID from the active batch, rather than assuming `msg.body` contains serialized V8 data. |

See the [bridge dispatch](../../js/worker.ts), [HTTP entry](../../examples/http-api/wasm/src/entry.blood) and [queue entry](../../examples/queue-fetch/wasm/src/entry.blood).

For [incoming email](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/), inspect `message.envelope` and `message.header(name)?` without opening the body. `message.raw()?` yields a single-use MIME stream. Consume or cancel it. Use `EmailEnvelope.into_message` for native tests. The bridge applies one decision after Wasm succeeds. `accept` finishes local processing. `forward` needs a verified destination. `reject` is permanent. Use `retry` for temporary failures. An error during forwarding propagates to the runtime. A subsequent delivery can repeat work even after `waitUntil`, so make side effects idempotent.

## HTTP, streams and connections

- `req.query_param(key)` returns the first raw value. Split comma-separated raw values before decoding individual elements. `req.query_param_decoded(key)?` decodes form keys and values up to the first match (`+` means space). A missing field returns `.None` and a bare flag returns `.Some("")`. `req.query_params_decoded(key)?` reads the entire query and returns all matching values in order, including duplicates. Both decoded methods report malformed fields encountered during the scan via `std.Malformed`.
- `workers.http.to_http_request` uses the URL host and port if `Host` is missing. It frames the decoded body by its byte length instead of reusing transport headers. For `HEAD`, the bridge omits the response body but still invokes the handler.
- Consume each `ResponseToken` exactly once. Use `finish_fetch` for a buffered response, `finish_stream` or `StreamingResponse.finish` to transfer a body, `start_response` followed by `ResponseWriter.write` and `finish` for chunks, or `upgrade_websocket` for a WebSocket.
- `BodyStream.read()` returns an empty vector at EOF. Use `collect(limit)` only when buffering is intentional. Cancel a stream you no longer need. Do not reuse a stream after a read failure, cancellation or transfer to another operation.
- For portable outbound HTTP, use `workers.Fetcher.fetch`, `workers.fetch_get` or `workers.fetch_post`. The helpers use `Request.new` to canonicalize absolute HTTP(S) URLs, reject credentials and populate `path` and `query`. Key `Fetcher.Memory` routes by canonical URL. For redirect policy, streaming or a bound destination, choose `FetchClient.global`, `.service`, `.dispatch` or `.durable_object`. `BoundFetcher` adapts a client to `workers.Fetcher`.
- `FetchClient.dispatch(binding, script, options)` resolves a Worker in a [dispatch namespace](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/custom-limits/) for the current invocation. `DispatchOptions.limits` takes `DispatchLimits` with independent `cpu_ms` and `sub_requests`. `outbound` maps configured Outbound Worker parameters to JSON values. Lookup and fetch can both fail. Redirects default to `.Manual`.
- `workers.Cache` selects the default cache with `.None` and a named cache with `.Some(name)`. Only store GET responses. A 206 status or a `*` field in `Vary` fails with `.PartialContent` or `.VaryStar`. Use `cache_match_stream` and `cache_put_stream` for streamed bodies. A put consumes the stream and attempts to cancel it if validation fails. `Cache.Memory` checks keys, methods and put restrictions. Expiration and cache policy depend on the runtime.
- Use `workers.ExecutionContext.wait_until` for declarative `.KvPut`, `.KvDelete` or `.Fetch` tasks. A missing KV binding returns `CtxError.BindingNotFound`. A missing or closed context returns `CtxError.RegistrationFailed`. A successful call confirms registration only. In native tests, call `run_background_tasks` on the drained `MemCtxLog` tasks. It tries every task in registration order and reports the first failure afterward. Live [`waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) tasks run independently, with no ordering guarantee. Use `wait_until_json` and `wb_handle_task` for custom Blood work. `pass_through_on_exception` needs a fetch context.
- `incoming_properties<T>()` reads `request.cf`; `context_props<T>()` reads the optional `ctx.props`. `rate_limit(binding, key, delta)` requires a positive `RateLimitDelta` and returns `false` on denial. A binding failure is an error, not a denial. `version_metadata(binding)` returns the deployment ID, tag and timestamp.
- `workers.host.Hyperdrive { binding: "HYPERDRIVE" }` exposes `connection_string()` and `parameters()` for [database clients](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/). The connection string and password are `std.Redacted<str>`. The port is a nonzero `HyperdrivePort` and the synthetic IP is optional. Keep connection details within the current invocation. `connect()` opens a TCP `Socket` directly through the binding. The client still handles database authentication and protocol negotiation.
- [TCP](../../pkg/workers/src/host/socket.blood): connect to `hostname:port` using `Socket.connect` and `workers.SocketOptions`. `start_tls()` replaces a `.StartTls` socket. Deadlines are absolute Unix milliseconds; zero clears them. A timed-out write may still reach the peer. Use `close_read`, `close_write` or `close` as appropriate.
- [WebSockets](../../pkg/workers/src/host/websocket.blood): pass JSON initial state and an optional client-offered subprotocol to `upgrade_websocket`. Handle `.Text`, `.Binary`, `.Close` and `.Error` in `wb_handle_websocket`. Events run in order in fresh Wasm instances. Read and update connection state with `websocket_state<T>()` and `set_websocket_state`. Send via `websocket_send_text` or `websocket_send_bytes`. Validate outgoing codes with `WebSocketCloseCode.check` and keep close reasons within 123 UTF-8 bytes.
- For portable socket handlers, request `workers.host.WebSocket` as in the [echo handler](../../examples/http-api/src/main.blood) and its [native tests](../../examples/http-api/src/main_tests.blood). Provide `workers.host.WebSocket.Live` with `Host` in Wasm. In native tests wrap `MemWebSocket.new(initial)?` in `std.sync.Shared.new_mutex` and provide `WebSocket.Memory(socket)`. Pass `.Some(tags)` as the second constructor argument to model a hibernating connection. Use `WebSocket.state<T>()`, `set_state`, `tags`, `send_text`, `send_bytes` and `close`. Under the mutex, `drain()` returns sent frames in order and `disconnect()` simulates peer closure. Release the mutex after the test.
- To pass the original GET upgrade through a binding, call `DurableObjectStub.forward_websocket(move token)` or `RpcService.forward_websocket(move token)` on an open stub or service. Both consume the response token and return the target's response intact, including HTTP rejections. An invalid upgrade returns 400 and a failed binding call returns 502. The forwarding Worker can omit `wb_handle_websocket`.
- Inside a Durable Object use [WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) with `upgrade_hibernating_websocket(move token, initial, tags, protocol)` and the same `wb_handle_websocket` export. Delegate `webSocketMessage`, `webSocketClose` and `webSocketError` to `createDurableObjectWebSocket(mod)` as in [JobObject](../../examples/queue-fetch/worker.ts). Each connection stores JSON bytes via `serializeAttachment`. The [serialized attachment](https://developers.cloudflare.com/durable-objects/best-practices/websockets/#websocketserializeattachment) is limited to 16,384 bytes including runtime overhead. The current bridge fits up to 16,373 JSON bytes in its Uint8Array attachment. Use `websocket_tags()` to read up to 10 distinct tags of at most 256 UTF-8 bytes each. Tag order is unspecified.

- Configure [automatic responses](https://developers.cloudflare.com/durable-objects/api/state/#setwebsocketautoresponse) for all hibernating connections on the object with `WebSocketAutoResponse { request: "ping", response: "pong" }.set()?`. Both strings have independent 2,048-byte UTF-8 limits. `WebSocketAutoResponse.get()` reads the pair and `.clear()` disables it. In a socket event `.last_sent_ms()` gives that connection's last automatic response time or `None`, even after the pair is cleared.

## Storage

Use `workers.host.get_secret(name)` with a [Secrets Store binding](https://developers.cloudflare.com/secrets-store/integrations/workers/). It calls `get()` on each read and returns `std.Redacted<str>`. Compare with `eq_str` or explicitly borrow the value with `expose()`. Formatting and JSON serialization redact the wrapper. An absent binding fails with `CallError.MissingBinding`. A failed lookup never falls back to a plain environment variable.

### KV

Use `workers.KvKey.from_path` for a URL-encoded path suffix. It decodes once, preserving literal `+`, then checks the decoded key (1–512 UTF-8 bytes, excluding `.` and `..`). Use `workers.KvKey.parse` for an already decoded key. `workers.KvTtl` is at least 60 seconds. `KvHost` supplies both `workers.Kv` and `workers.KvNamespace`. Use `KvNamespace.list` with an opaque cursor for pagination. Use `workers.KvCacheTtl.check` for read TTLs: zero selects the platform default; an explicit TTL must be at least 30 seconds. TTLs and absolute expiration timestamps must fit a JavaScript safe integer. Use Unix seconds, not milliseconds, for `expiration`. Set it at least 60 seconds in the future; `expiration_ttl` takes precedence.

Choose `workers.kv_get_text_with_options` for strict UTF-8, `kv_get_string` for native text decoding, or `kv_get_reader` / `kv_put_reader` for a stream. Use `kv_put_with_metadata`, `kv_put_reader_with_metadata<T>`, `kv_get_string_with_metadata<T>` and `kv_get_strings_with_metadata<T>` for typed JSON metadata (at most 1,024 bytes). A bulk read accepts up to 100 keys, preserving duplicates and misses. Distinguish a missing value from an empty string or absent metadata.

Both KV reader writes buffer up to 25 MiB before calling `put`. They cancel the input when local validation rejects the expiration or metadata. A failed cancellation preserves the original error.

Use `kv_get_reader_with_metadata<T>` to read a binary value and its metadata in one call. A miss returns `.None`. On a hit, consume, forward or cancel the stream in `entry.value`, even if the optional `entry.metadata` is absent. A metadata schema mismatch cancels the stream and fails the call.

Use `kv_list_with_metadata<T>(binding, opts)` to read one page of names, expirations and optional metadata without fetching values. A schema mismatch fails the page. Keep the prefix and follow the opaque cursor until `list_complete`, even after an empty page. `Kv.list_prefix` collects names across all pages and fails on missing or repeated continuation tokens. See [namespace routes](../../examples/hello-kv/src/namespace.blood).

### R2

Use `workers.R2Key.from_path` for URL-encoded path suffixes and `workers.R2Key.parse` for literal keys. Both enforce 1–1,024 bytes after decoding. Decode listing prefixes, delimiters and opaque cursors with `req.query_param_decoded`. `workers.R2.list_prefix` collects all pages into memory, including those after an empty page. A missing or repeated continuation cursor fails the call rather than returning partial results. For large listings, call `R2Bucket.list` one page at a time, following `truncated` and `cursor`. Use `workers.R2Condition.EtagMatches` or `.EtagDoesNotMatch` for optimistic concurrency. For metadata, lazy streams, ranges and conditions, use `R2Bucket.open` and `get_with_options`. Handle `.NotFound`, `.PreconditionFailed` (metadata only) and `.Found` separately from `R2InvalidRange`. `delete_many` accepts up to 1,000 validated keys per call. See [bucket routes](../../examples/r2-objects/src/bucket.blood).

Use `bucket.put_if(key, bytes, condition, options)` for a single conditional write with HTTP and custom metadata. Supply at least one ETag or upload time in `R2Conditional`. A successful write returns `.Some(metadata)`. A failed condition returns `.None` and leaves the object unchanged. Binding and transport failures raise `CallError`. For a fresh `BodyStream` with a [known length](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#bucket-method-definitions), use `bucket.put_stream(key, stream, options)` or `bucket.put_stream_if(key, stream, condition, options)`. Both transfer the stream to R2. Do not read it first or reuse it after the call, even on a failed condition.

Use the portable `workers.R2` service for linear multipart uploads. Part numbers must be in `1..=10000`. Each successful `upload_part` returns a new handle. Consume the last handle with `complete` or `abort`. Pass a nonempty list of parts with nonempty ETags in strictly increasing part-number order. Both `upload_part` and `complete` attempt to abort on failure and return the original error. All non-final parts must have the same size of at least 5 MiB. `R2.Memory` checks this at completion. The [upload example](../../examples/r2-objects/src/main.blood) uses a single PUT for smaller objects.

```blood
let mp = workers.r2_begin_multipart("BUCKET", key, .Some("text/plain"))?
let (mp, p1) = workers.R2Multipart.upload_part(move mp, 1u16, part1)?
let (mp, p2) = workers.R2Multipart.upload_part(move mp, 2u16, part2)?
let head = workers.R2Multipart.complete(move mp, [p1, p2])?
```

### D1 and Durable Object SQL

- Inside an active SQLite-backed Durable Object, provide `workers.host.Host` and `workers.d1.DurableLive` for `sql.Db`. This layer uses the object's `storage.sql` directly without a D1 binding. It shares the SQL and parameter limits below. A statement, `exec_script` or nonempty `sql.Batch` runs within one `transactionSync`. Execution and JS encoding errors roll back the transaction. Blood decodes typed rows after the transaction returns. Use `sql.Batch` for atomic operations across statements. Interactive transactions fail with `sql.Error.Usage`.

- D1 accepts integer parameters from −9,007,199,254,740,991 to 9,007,199,254,740,991 and finite real parameters. Store larger identifiers as text. Each prepared statement accepts up to 100,000 UTF-8 bytes of SQL and 100 bound parameters. Blood rejects invalid numbers or oversized statements with `sql.Error.Usage` before submitting the batch.
- Provide `workers.d1.Live("DB")` for standard `sql.Db` queries. `Live` and `SessionLive` submit each nonempty `sql.Batch` in one atomic D1 call. Use typed `query_*` and `returning_*` slots with `@derive(sql.Row)`. Interactive transactions return `sql.Error.Usage`. Use `workers.d1.batch` for atomic prepared writes with per-statement metadata. `exec` and `batch` expose optional `changes` and `last_insert_id` without replaying writes.
- Use `workers.d1.batch_results` or `session.batch_results` for an atomic mix of writes and reads. Each `BatchResult` pairs `meta` with optional `sql.Rows` in statement order. D1 returns object rows, so give columns distinct aliases. A null result maps to `None` and an empty array has no column names. A response decoding failure can follow a committed write. Avoid replaying the batch automatically.
- For sequential consistency, call `workers.d1.with_session("DB", start)` with `.FirstPrimary`, `.FirstUnconstrained` or `.Bookmark(value)`. Provide `workers.d1.SessionLive(session)` for reads, and use `session.exec` or `session.batch` for writes. Pass the optional string from `session.get_bookmark()` to the next request, not the session handle. See [D1 handlers](../../examples/d1-todos/wasm/src/entry.blood).

## Queues

- Use `RawQueueBatch.consume` in native tests to move each binary message into a linear handler and collect dispositions in delivery order. `dispatch_queue` decodes the whole WKQ1 batch before calling the handler. Message IDs must be nonempty and unique, timestamps must be nonnegative safe integers, and attempts start at 1. `AbiError.BadQueueDelivery` identifies the first invalid zero-based index. `AbiError.BadQueueCount` rejects more than 100 messages or results.
- `workers.Queue.send` sends bytes. `QueueProducer.open` supports `QueueSendRequest.text`, `.bytes`, `.json` and `.v8`, per-message delays and `send_batch`. Delivery and retry delays range from 0 to 86,400 seconds. The SDK checks up to 128,000 bytes per message, 1–100 messages and 256,000 bytes per batch. Cloudflare counts internal metadata and determines serialized V8 sizes. Read backlog metrics via `QueueProducer.metrics()` or `queue_batch_metrics()`.
- For `Queue.send`, pass `.None` to inherit the queue delay or `.Some(0)` to override it. Check `SentQueueMessage.inherits_delay` in memory tests. An explicit `msg.retry(0)` also overrides the queue's retry delay.
- Handle `QueueError.InvalidBatchCount`, `.MessageTooLarge` and `.BatchTooLarge` separately. The producer validates count and known sizes before framing a batch without splitting or partially submitting it.
- Consume every linear `workers.QueueMessage<T>`. Return `ack` or `retry` for explicit delivery. `QueueMessage.retry` and `QueueDisposition.Retried.delay_sec` require `workers.QueueDelay`. Validate dynamic seconds using `QueueDelay.check` and choose an explicit fallback on `.None`. WKQ1 rejects an out-of-range retry or a nonzero acknowledgement delay. With `dispatch_queue_optional`, explicit decisions are applied immediately; `implicit` leaves the outcome to the handler and its `waitUntil` tasks. Do not mix per-message decisions with `queue_ack_all` or `queue_retry_all`.
- For by-reference deliveries, use `queue_string_body`, `queue_bytes_body`, `queue_json_body<T>` or `queue_v8_body` with the message ID. Use `JsValue.field<T>` for a typed property without serializing the whole object. See the [typed consumer](../../examples/queue-fetch/src/typed.blood).

## RPC and Workflows

- [Durable Objects](../../pkg/workers/src/host/durable.blood): use `DurableObjectStub.get_by_name` or `DurableObjectId.from_name`, `.from_string` or `.new_unique` followed by `.get`. Select jurisdiction at ID creation and a location hint when opening the stub. Persist `id.as_str()` if necessary. Reuse the stub for fetch and JSON RPC within an invocation.
- To handle [Durable Object fetches](https://developers.cloudflare.com/durable-objects/api/base/), export `wb_handle_durable` using `workers.host.dispatch_fetch` as in [queue-fetch](../../examples/queue-fetch/wasm/src/entry.blood). Create `const fetchJob = createDurableObjectFetch(mod)` once per module. Call `fetchJob(request, this.env, this.ctx)` from the [JavaScript class](../../examples/queue-fetch/worker.ts). Each request runs in a fresh Wasm instance. Use `workers.host.durable_object_id()` with `Host` inside the object to read its ID.
- [DurableStorage](../../pkg/workers/src/durable.blood) holds bytes per object. Use `workers.DurableStorage.Memory` for one isolated object in native tests. `get` distinguishes `.None` from `.Some([])`. `delete` reports prior existence. `compare_exchange(key, expected, replacement)` returns whether the expected bytes or absence matched, even for a no-op. A missing replacement deletes the key. Use `workers.durable_get_text` / `durable_put_text` for UTF-8 or `durable_get_json<T>` / `durable_put_json<T>` for typed JSON. The outer option tracks presence, including when the stored JSON value is `null`.
- Provide `workers.host.DurableStorageHost` with `Host` inside a [SQLite-backed object](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). The adapter writes `Uint8Array` values through `ctx.storage.kv`, reads `Uint8Array` and `ArrayBuffer`, and runs each comparison and update inside one `transactionSync`. Use separate keys for other structured types. Outside an object, the layer returns `.Unavailable`. Runtime storage limits apply. See [conditional job results](../../examples/queue-fetch/src/typed.blood) and the [concurrent writer test](../../examples/queue-fetch/worker.test.ts).
- [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) use `workers.DurableAlarm` provided by `workers.host.DurableAlarmHost` with `Host`. Use `DurableAlarmTime.check(ms)` for Unix milliseconds in `1..=9_223_372_036_854` (positive times representable as signed 64-bit nanoseconds), `set` to replace the only scheduled time, `get` to read it, and `delete` to cancel it. Use `provide { std.sys.Clock.Test, workers.DurableAlarm.Memory }` to model the pending time without running callbacks. The memory layer raises a past timestamp to the current test time when scheduled.
- To receive alarms, route the object's `alarm(info)` method through `createDurableObjectAlarm(mod)` with `(info, this.env, this.ctx)`. Export `wb_handle_alarm` and use `workers.host.dispatch_alarm`. The handler gets `Option<DurableAlarmInfo>` because the runtime may omit the argument. Keep effects idempotent for at-least-once delivery. Call `fail_event` to propagate failures for platform retry as in [queue-fetch](../../examples/queue-fetch/wasm/src/entry.blood).
- [Services](../../pkg/workers/src/host/rpc.blood): use `RpcService.open` for a configured binding, `loopback` for a local export or `with_props` to configure a local export. Use `client()` for HTTP. Both service and object stubs support `rpc<A, R>` with a vector of JSON positional arguments and a typed JSON result. Choose a known method name, not a property path.
- [Workflows](../../pkg/workers/src/host/workflow.blood): create or get an instance by ID. Check both `created` and `errors` after `create_batch`; a batch can succeed partially. Decode `status<T>` for state, output, error and rollback details. Use `send_event`, `pause`, `resume`, `terminate` and `restart` for control. A Workflow client is not a workflow definition: export the `WorkflowEntrypoint` separately as in [http-api](../../examples/http-api/worker.ts).

## Images, inference, search and analytics

- [Images](../../pkg/workers/src/host/images.blood) consumes a `BodyStream` from the current invocation. `Images.info` returns the format and, for raster images, `file_size`, `width` and `height`. SVG only supplies the format. `Images.transform` applies `ImageTransform` steps in order and returns a `StreamingResponse`. Pass an empty list for format conversion alone. `ImageOutput` requires a format and accepts quality 1–100 and an optional animation flag. The [binding](https://developers.cloudflare.com/images/get-started/limits/) accepts up to 20 MB of input for transformations. Read the actual output type from the response. Handle `ImagesError.code` separately from `CallError`. The [HTTP example](../../examples/http-api/wasm/src/entry.blood) uses the offline Images binding in tests.
- [Workers AI](../../pkg/workers/src/host/ai.blood): `Ai.run<I, O>` handles JSON. Use `run_stream` for streaming inference and `run_binary` for binary results; both return a `BodyStream`. Configure an optional `AiGatewayOptions` through `AiRunOptions`. The [example](../../examples/hello-kv/wasm/src/entry.blood) uses test IDs.
- [Vectorize V2](../../pkg/workers/src/host/vectorize.blood): use `vectorize_insert`, `vectorize_upsert`, `vectorize_get_by_ids`, `vectorize_delete_by_ids`, `vectorize_query` or `vectorize_query_by_id`. Match the index dimensions (at most 1,536). `VectorizeQuery<F>` carries a typed filter, namespace, `top_k`, value and metadata options. The maximum `top_k` is 100, or 50 when requesting vector values or `.All` metadata. Mutations return an ID, not the stored vectors.
- [Analytics](../../pkg/workers/src/host/analytics.blood): `write_data_point` takes an `AnalyticsPoint` with one optional index, up to 20 blobs and 20 doubles. `analytics_query<Row, P>` uses a separate Analytics SQL binding. Pass positional or named parameters, not interpolated values. Read `data`, `rows` and `statistics`; `AnalyticsQueryError.retryable` indicates whether a retry may succeed. The SDK does not retry automatically.

## Verify changes

Use the [repository checks](../../README.md#development-and-verification). Regenerate the bridge after runtime changes, build the affected Wasm example before running its tests, and distinguish injected test doubles from local Cloudflare bindings. For public API changes, update this guide and the relevant README example or prerequisite in the same change.
