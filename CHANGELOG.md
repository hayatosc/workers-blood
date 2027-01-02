# Changelog

Versions follow [Semantic Versioning](https://semver.org/). Before 1.0, a minor version may break code, and its section says how to move.

## 0.1.0 (unreleased)

The first version with a number.

### Breaking

- **Errors have one shape.** `KvError`, `R2Error`, `QueueError`, `CacheError`, `DurableStorageError` and `FetchError` report a refused call as `Host { op, failure }`, where `failure` is a `workers.Failure` with `name`, `message`, `status` and `retryable`. It replaces `HostFailure` and its code.
  Write `.Host { failure, .. } => workers.Response.from_failure(failure)` where you matched `.HostFailure`.
- **`CallError` has an `Invalid` case** for arguments that Blood refuses before it asks the host. These failed with `Failed` before. `CallError.failure()` reads what JavaScript said about a failed call; ask before the next call, which clears it.
- **500 and 400 bodies no longer hold the reason.** A `fetch` that fails answers `Internal Server Error` and the ray ID, and the reason goes to the log.
- **A request body is linear.** `workers.host.request_body()` and `rpc_body()` return a `Body` that has to be read, passed on or discarded exactly once.
  Call `into_stream()` where you need the `BodyStream` they returned before, or end an unused one with `discard()`.
- **The `wb_ctx_wait_until_*` imports are gone.** The Wasm module and the JavaScript module have to come from the same revision of the SDK, as before. `workers.ExecutionContext.wait_until` is unchanged.
- `DurableWriteBatch` has a `delete_all` operation, which a layer of your own has to implement.
- `workers.host.Host` is a `shareable` service.

### Added

- `@workers.binding("NAME")` with `@derive(workers.KvBinding)`, `R2Binding`, `QueueBinding` or `workers.d1.Binding` makes a service of one binding.
- `@derive(workers.DurableObject)`, `Entrypoint` and `Workflow` write the caller, the dispatch and the JavaScript class of a service. `init()` runs before the first event of a Durable Object.
- One `wb_main` export with `workers.host.on_*` in place of one export per event. Those still work.
- `workers.host.Live` and `workers.Memory` name all layers at once.
- `workers.start_*`, `Pending` and `wait_all` for calls that overlap.
- `std.sys.Random`, `std.sys.Env`, `std.sys.Net` and `std.sys.Dns` in a Worker, so that Blood's own `pg` client runs.
- Cookies, CORS and `Response.html`.
- `ResponseWriter.each_element`, which calls a function for each element that matches.
- `workers.durable_transaction` and `sql.tx` on a Durable Object, `DurableCursor`, `delete_all`, and `WebSocketPeers` for the sockets of an object one by one.
- `AbortSignal` and `AbortController`, `JsValue.global`, `call` and `construct`, `EdgeCache` purges, and `near_cpu_limit`.
- `requestHeaders` of `createWorker`, `createPagesFunction` and `createHonoMiddleware`, to encode only the headers a Worker reads.
- `workers.contract`, which checks what a storage service promises on any layer, and `workers.testing.consume`.
- A CLI with `init`, `build`, `dev` and `check`.

### Changed

- A Wasm instance serves one event after another. One whose event failed is dropped.
