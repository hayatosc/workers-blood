---
name: workers-blood
description: Build and verify Cloudflare Workers in Blood using `workers` (pure core: HTTP, Env, KV, Fetcher, ExecutionContext, Queues), `workers.http` (`@derive(http.Api)` adapter), `workers.d1` (`sql.Db` adapter), `workers.r2` (R2 + linear multipart), and `workers.host` (JSPI Wasm bridge).
---
# workers-blood

Use this guide when writing Cloudflare Workers in Blood with `github.com/hayatosc/workers-blood`.

## Multi-Package Architecture

Choose only what you need:

1. **Minimal pure core** (`pkg/workers`, `caps: []`, zero FFI, zero external deps):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/workers`
   - Provides `Request`/`Response`/`Headers`, `WKB1` ABI, `Env`, `Kv`, `Fetcher`, `ExecutionContext`, `Queue`, `QueueMessage<T>`, and `WKQ1` ABI.
2. **Opt-in official `pkg/http` adapter** (`pkg/http`, `workers.http`, supports `http.App` & `@derive(http.Api)`):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/http`
   - Requires `http` package caps (`[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]`) and transitive `Grant`s (`schedule`, `tls`, `tls.io`) in `workspace.blood`.
3. **Cloudflare D1 `sql.Db` adapter** (`pkg/d1`, `workers.d1`, wire protocol `WKD1`):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/d1 --allow-ffi`
   - Provides `workers.d1.Live(binding)` implementing Blood's standard `sql.Db` (interactive transactions fail closed with `.Usage`). Test locally with `sql.sqlite.Memory`.
4. **Cloudflare R2 binding** (`pkg/r2`, `workers.r2`, wire protocol `WKR1`):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/r2 --allow-ffi`
   - Provides `service R2`, `R2.Memory` (ETag preconditions + multipart state), `R2Host`, and linear `R2Multipart`.
5. **JSPI Wasm host bindings** (`pkg/host`, `workers.host`, only for the thin `wasm/` cdylib package):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/host --allow-ffi`
   - Provides `Host`, `EnvHost`, `KvHost`, `FetcherHost`, `ExecutionContextHost`, `QueueHost`, `dispatch_fetch`, and `dispatch_queue`.

Keep business logic in a pure package (no `ffi:` block) so native `blood test` runs without JS, `cf` CLI, or `--allow-undefined` linker flags.

## Fetch, `waitUntil`, and Queues

- **Outbound HTTP**: declare `needs { workers.Fetcher }` and call `workers.fetch_get(url)` / `workers.fetch_post(url, body, content_type)` / `workers.Fetcher.fetch(req)`. Test with `workers.Fetcher.Memory(routes)`.
- **Background work**: declare `needs { workers.ExecutionContext }` and call `workers.ExecutionContext.wait_until(.KvPut { .. } | .KvDelete { .. } | .Fetch { .. })`. Declarative tasks keep `pkg/workers` pure and run as native `ctx.waitUntil(...)` promises without pinning the Wasm instance. Test with `workers.ExecutionContext.Memory(log)` and `workers.run_background_tasks(pending)`.
- **Queue producer**: declare `needs { workers.Queue }` and call `workers.Queue.send(binding, body, delay)`. Enforces `QueueDelay` (`<= 43200s`) and `128 KiB` payload limit.
- **Queue consumer**: write `fn handle_queue(queue: str, move msg: workers.QueueMessage<Vec<u8>>) -> workers.QueueDisposition`. Because `QueueMessage` is `linear`, forgetting `.ack(move msg)` or `.retry(move msg, delay_sec)` is a compile error. Export `@export("wb_handle_queue")` calling `workers.host.dispatch_queue(batch_bytes, handle_queue)`.

## R2 & Linear Multipart Uploads

```blood
let mp = workers.r2.r2_begin_multipart("BUCKET", key, .Some("text/plain"))?
let (mp, p1) = workers.r2.R2Multipart.upload_part(move mp, 1u16, part1)?
let (mp, p2) = workers.r2.R2Multipart.upload_part(move mp, 2u16, part2)?
let head = workers.r2.R2Multipart.complete(move mp, [p1, p2])?
```

`R2Multipart` is `linear`: every path must call `complete` or `abort` (and `upload_part` aborts automatically if uploading a part fails). Use `R2Condition.{None, EtagMatches, EtagDoesNotMatch}` for optimistic concurrency.

## Thin Wasm Export Entry (`wasm/src/entry.blood`)

```blood
namespace my_worker.wasm

@export("wb_handle_fetch")
pub fn wb_handle_fetch(req_bytes: [u8]) {
    provide { workers.host.Host, workers.host.EnvHost, workers.host.KvHost } {
        workers.host.dispatch_fetch(req_bytes, my_worker.handle)
    }
}
```

Set `ffi: Ffi { symbols: ["wb_*"], common: Link { ld_flags: ["--allow-undefined"] } }` in `wasm/package.blood` only, then build:

```sh
blood build my_worker.wasm.wb_handle_fetch --target wasm32-unknown-unknown --emit cdylib -o dist/app.wasm
```

Blood automatically exports all `@export(...)` functions (e.g., both `wb_handle_fetch` and `wb_handle_queue`) into the resulting `.wasm` module.

## Safety Types

- `workers.StatusCode`: `u16 where self >= 100u16 && self <= 599u16`
- `workers.KvTtl`: `u64 where self >= 60u64` (Cloudflare minimum TTL)
- `workers.KvKey`: `KvKey.parse(s)` enforces `1..=512` bytes and rejects `"."` / `".."`
- `workers.QueueDelay`: `u64 where self <= 43200u64` (`validate_queue_message_len` enforces `<= 128 KiB`)
- `workers.QueueMessage<T>`: `linear struct` requiring `.ack(move msg)` or `.retry(move msg, delay_sec)`
- `workers.r2.R2Key`: `R2Key.parse(s)` enforces `1..=1024` bytes (`validate_part_number` enforces `1..=10000`)
- `workers.r2.R2Multipart`: `linear struct` requiring `.complete(move mp, parts)` or `.abort(move mp)`
- `workers.Headers`: backed by `std.SecureMap` (SipHash-1-3); use `Headers.new_with_key(sip_key)` for CSPRNG-keyed maps on untrusted input
- `workers.http.to_http_request`: rejects CR/LF/NUL injection before passing to `http.next_request`
