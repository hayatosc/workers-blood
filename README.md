# workers-blood

Build Cloudflare Workers in [Blood](https://github.com/anomalyco/blood). Blood compiles the handler to `wasm32-unknown-unknown`. A JavaScript Promise Integration (JSPI) bridge lets it call asynchronous Workers APIs without a separate npm runtime package. Inspired by [syumai/workers-go](https://github.com/syumai/workers-go).

Start with [a local Worker](#run-a-worker-locally), [find an example](#examples-and-bindings), or [add the SDK to a Blood package](#use-the-sdk-in-another-project). The [SDK guide](skills/workers-blood/SKILL.md) covers handler exports, binding APIs, and resource lifetimes.

## Run a Worker locally

Install [mise](https://mise.jdx.dev/) 2026.12.0 or later, Clang 16+, and `lld` (including `wasm-ld`). From the repository root:

```sh
mise trust
mise bootstrap
bun run --cwd examples/hello-kv build
bun run test examples/hello-kv/worker.test.ts
```

`mise bootstrap` installs the project tools and dependencies, syncs the Blood skill, and installs local Git hooks. The commands above build one Wasm module and run it on local `workerd` via [Vitest](examples/hello-kv/worker.test.ts), without a Cloudflare account.

For example, `PUT /namespace/tagged?label=drinks` with body `tea` returns `204`. Use `PUT /namespace/copy?from=tagged&label=iced&ttl=120` to copy the bytes with a new label and a two-minute TTL. Use `GET /namespace?prefix=tag&type=metadata` to list labels without fetching values. `GET /download/tagged` streams the original bytes and returns the percent-encoded label in `X-Label`. On a fresh namespace, `GET /namespace?keys=tagged,absent,tagged` preserves the requested order, including the duplicate:

```json
[
  { "value": "tea", "metadata": { "label": "drinks" } },
  { "value": null, "metadata": null },
  { "value": "tea", "metadata": { "label": "drinks" } }
]
```

Use `GET /namespace?keys=tagged,absent,tagged&type=text` to return `["tea",null,"tea"]` without reading metadata. For keys containing JSON, use `type=json`. A missing key and a stored JSON null both appear as `null` in this response. If any stored value is invalid JSON, the entire request returns `422`.

All three modes accept up to 100 keys, counting duplicates. Supply `keys`, `type` and `cache_ttl` at most once each. Unknown bulk types return `400`. If the values returned by the binding exceed 25 MiB after expanding duplicates, the example returns `413`.

For keys containing spaces, non-ASCII characters or punctuation, encode each key separately. For example, `PUT /kv/tea+%20%E9%9B%AA` stores `tea+ 雪`. Read it with `GET /namespace?keys=tea%2B+%E9%9B%AA`. In a path, `+` is literal and in a query, `+` represents a space. Use `%2C` for a comma inside a bulk key. Invalid escapes return `400` without writing.

For an interactive server, the example's `bun run dev` script runs `cf dev` after building. This requires a [compatible development server](https://developers.cloudflare.com/workers/vite-plugin/existing-worker/) in the example project. The checkout includes `cf` and the Vitest plugin, not a standalone dev server.

## Examples and bindings

Each example has a Blood package, a thin `wasm/` entry, `cloudflare.config.ts` for local bindings, and a `worker.test.ts` suite running on `workerd`.

| Example | What to try | Implementation |
| --- | --- | --- |
| [hello-kv](examples/hello-kv) | KV text and stream reads, expiration, pagination, metadata and bulk reads; Workers AI JSON, SSE, binary output and raw HTTP responses | [KV routes](examples/hello-kv/src/namespace.blood) · [AI handler](examples/hello-kv/wasm/src/entry.blood) |
| [http-api](examples/http-api) | `@derive(http.Api)`, streaming HTTP, dynamic dispatch (`/dispatch?tenant=blue`), local Images metadata (`POST /images/info`) and WebP conversion (`POST /images/resize?width=320`), named caches, TCP/TLS, WebSockets (`/ws`), scheduled events, Tail Workers, weighted rate limits (`/limited?key=demo`, GET costs one unit and POST costs three), version metadata, Workflows, Analytics and service RPC | [Handlers](examples/http-api/wasm/src/entry.blood) · [Local exports](examples/http-api/worker.ts) |
| [d1-todos](examples/d1-todos) | Run `POST /init` first. Try `sql.Db` CRUD, insert IDs, atomic writes (`POST /todos/batch`) and sessions (`GET` or `POST /todos/session` with optional `x-d1-bookmark`) | [Schema](examples/d1-todos/src/main.blood) · [D1 handlers](examples/d1-todos/wasm/src/entry.blood) |
| [queue-fetch](examples/queue-fetch) | Outbound HTTP, `waitUntil` for KV writes and deletes (`POST` or `DELETE /audit/:key`), typed batches (`POST /enqueue/batch`), delivery decisions, backlog metrics and Durable Object fetch (`/job?name=blue&fetch`) and RPC (`/job?name=blue`) in Blood | [Typed operations](examples/queue-fetch/src/typed.blood) · [Queue exports](examples/queue-fetch/wasm/src/entry.blood) |
| [r2-objects](examples/r2-objects) | Multipart uploads (`POST /multipart/:key`), metadata, conditional and ranged reads, multi-key deletion and Vectorize V2 (`GET /vectors/describe` with an `INDEX` binding) | [Uploads](examples/r2-objects/src/main.blood) · [R2 routes](examples/r2-objects/src/bucket.blood) · [Vector routes](examples/r2-objects/src/vectorize.blood) |

The [queue-fetch Durable Object](examples/queue-fetch/src/typed.blood) stores binary job results in [SQLite-backed storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). Use `PUT`, `GET`, `HEAD` and `DELETE` on `/job/result?name=blue`. A plain `PUT` replaces the result. Add `If-None-Match: *` to create it only if absent (201 on success or 412 if it exists). The example accepts unauthenticated writes and deletes.

Add a nonempty `key` to address a named result, for example `PUT /job/result?name=blue&key=report-1`. Use `GET /job/results?name=blue&prefix=report-` to list up to 20 matching names in UTF-8 order. Add `reverse=1` to read backwards. URL-encode the returned `cursor` for the next request, keeping the same prefix and order, until it is `null`. The listing excludes the unnamed result and internal keys.

On the same named object, `PUT /job/alarm?name=blue` accepts a JSON integer containing Unix milliseconds. `GET` returns the pending time and the last delivery, and `DELETE` cancels the pending alarm. The `describe` RPC behind `GET /job?name=blue` includes `scheduled_time_ms` only while an alarm is pending. The [local tests](examples/queue-fetch/worker.test.ts) trigger the alarm with Cloudflare's `runDurableObjectAlarm` helper.

Open a WebSocket at `/job/ws?name=blue&tag=news` for [Durable Object hibernation](examples/queue-fetch/worker.ts). Send `ping` for an automatic `pong` without advancing the connection's sequence number, or `bye` to close. Other text replies include the object ID, connection tags, sequence number, original text and optional `last_ping_ms`. Binary messages echo unchanged. For a [Worker acting as a WebSocket client](examples/queue-fetch/src/typed.blood), send UTF-8 `text/plain` or `application/octet-stream` to `POST /job/exchange?name=blue`. It opens a connection to the named object, sends one message, waits up to five seconds for a reply and closes the connection. `POST /job/broadcast?name=blue&tag=news` sends UTF-8 `text/plain` or `application/octet-stream` to open sockets with that tag. Omit `tag` to reach all sockets on `blue`. The response counts `sent`, `skipped` and `failed` sends. This example has no access checks. Authorize callers before exposing broadcasts or job writes. The [tests](examples/queue-fetch/worker.test.ts) evict the object while two sockets stay connected and check that each resumes with its own state.

The [hello-kv email handler](examples/hello-kv/src/namespace.blood) accepts mail for `MAIL_RECIPIENT` and stores the most recent raw message as `latest.eml` for one hour in a separate `INBOX` KV namespace. Each save replaces that key. The HTTP routes use only `KV`. Set `MAIL_FORWARD_TO` to a verified destination to forward matching mail instead. Tests simulate deliveries and forwarding on `workerd` with local storage. For live mail, replace the example address and [configure inbound email routing](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/).

The same example can send a [scheduled heartbeat](examples/hello-kv/wasm/src/entry.blood) with the greeting and scheduled timestamp. The tests inject a local sender. No trigger or live sender is configured. To opt in, set `REPORT_FROM` and `REPORT_TO`, provision a [send_email binding](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) named `REPORT_EMAIL` restricted to those addresses, and add a [Cron Trigger](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/). The handler calls `noRetry()` before sending because a lost receipt can leave delivery uncertain.

With a [Hyperdrive binding](https://developers.cloudflare.com/hyperdrive/configuration/local-development/) named `HYPERDRIVE`, `GET /hyperdrive` in `http-api` opens and closes a TCP socket. A `204` confirms the transport is available. The local test uses a loopback listener and does not log in or run SQL.

For `GET /private` in `http-api`, configure `ACCESS_TOKEN` as a [Secrets Store binding](https://developers.cloudflare.com/secrets-store/integrations/workers/) and send a matching Bearer token over HTTPS. The example returns `401` for a missing or invalid token and `503` if the binding lookup fails.

For `GET /stream?cache=defer` in `http-api`, bind a trusted upstream as `SERVICE`. The example checks the named `assets` cache, forwards a miss and uses [waitUntil](https://developers.cloudflare.com/workers/examples/cache-api/) to store the response. It skips requests with Authorization, Cookie, Range or Cache-Control. It only stores status 200 with exactly `public` and a positive `max-age`, without Set-Cookie or Vary. Tests use a simulated upstream and the local Workers cache.

For `GET /welcome?name=Ada` in `http-api`, put a trusted UTF-8 template such as `Hello, <span data-name hidden></span>!` in the `KV` binding under `welcome.html`. [HTMLRewriter](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/) streams the page with the name inserted as text. An absent name defaults to `visitor`. A missing template returns `404`.

In `http-api`, `POST /gzip` streams the request body as an `application/gzip` file. `POST /gunzip` reads a gzip file and returns the decoded bytes. The example limits expanded output to 1 MiB and returns `413` on overflow or `400` on invalid gzip data.

Send raw image bytes to either Images route in `http-api`. The resize example accepts a single width from 1 to 1,024 pixels and streams a still WebP. Tests use the [offline Images binding](https://developers.cloudflare.com/images/optimization/binding/#interact-with-your-images-binding-locally).

The `http-api` Tail handler writes one `METRICS` point per producer with the script name, outcome, HTTP status (0 if absent), log count and exception count. It checks the 250-point invocation limit and every point's size before writing. A dataset error during delivery can still leave earlier writes in place. Tests pass simulated events through Wasm. To receive live events, [connect a producer Worker](https://developers.cloudflare.com/workers/observability/logs/tail-workers/) to the Tail Worker.

For `HEAD`, the bridge returns the handler's status and headers without a body. This applies to buffered, forwarded and incremental responses. Check the method in your handler before doing expensive work to produce a body.

The D1 example accepts nonblank titles and integer IDs from 1 to 9,007,199,254,740,991. Invalid items return `400` before the batch runs. `DELETE /todos/batch?id=12&id=13` deletes rows atomically and returns each deleted record in request order, with `null` for missing or repeated IDs. For larger identifiers, use a text column and bind strings so JavaScript never rounds the value. `POST /todos/session` submits the insert and typed read in a single `sql.Batch`. Send the returned `x-d1-bookmark` on the next session request.

To run the same CRUD handler against a named SQLite-backed [Durable Object](examples/d1-todos/worker.ts), call `POST /init?list=blue`, then `POST /todos?list=blue` with `{"title":"tea"}` and `GET /todos?list=blue`. Keep the same `list` on updates and batch deletes. Each list has its own database. Omit `list` for the shared D1 database and its import, execution metadata and session routes. The example has no access control.

The R2 upload example uses a single PUT for bodies up to 5 MiB, including empty files. Larger bodies use two parts. Use `R2Key.from_path` for URL-encoded names and `R2Key.parse` for keys already decoded from JSON. Use `GET /bucket/:key` for a preview of up to 1 MiB. `GET /download/:key` streams the full object or a requested byte range. `HEAD /download/:key` returns headers only. Previews and downloads accept quoted ETag lists in `If-Match` and `If-None-Match`. A matching strong `If-Range` ETag enables a partial read. Stale tags, weak tags and dates request the full object subject to the original conditions. Both previews and downloads preserve stored HTTP metadata and send pre-encoded objects without recompression. For byte ranges of compressed objects, set `encodeResponseBody: 'manual'` on the calling Worker request to read the stored bytes. `/objects/`, `/bucket/` and `/download/` address the same keys. `/objects/:key` accepts one ETag or `*` in either condition. It accepts the quoted `ETag` header and the raw tag returned in the PUT body. Use `/bucket/:key` for lists and combined conditions.

`GET /objects?prefix=notes%2F` collects every matching key. `GET /bucket?prefix=notes%2F&limit=100` returns one page with metadata. Use `include=http`, `include=custom` or `include=none` to request less metadata. The default is `include=all`. Set `startAfter=notes%2Fa.txt` to begin after that key. Specify each listing parameter at most once. The limit is 1–1,000. When `truncated` is true, pass the URL-encoded `cursor` to the next request even if the page is short.

Send `If-None-Match: *` to `PUT /bucket/:key` to create an object only if it is absent. For updates, send the returned `ETag` in `If-Match`. A stale tag returns `412` and preserves the existing content and metadata. To copy an object and its HTTP and custom metadata, send `PUT /bucket/copy?from=notes%2Fa.txt` without a body. The Worker streams the source into R2 and applies any write conditions to the destination. On either kind of PUT, supply at most one hexadecimal digest in `X-MD5`, `X-SHA1`, `X-SHA256`, `X-SHA384` or `X-SHA512`. Invalid or conflicting headers return `400`. [R2 verifies the digest](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#checksums) before committing the write. Successful responses include the available `checksums`.

[Conditional operations](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#conditional-operations) apply to R2 reads and PUTs. The example rejects `If-Match`, `If-None-Match` and `If-Unmodified-Since` with `400` on single and bulk deletes and on `POST /multipart/:key`. For PUT and copy requests, `If-Unmodified-Since` alone returns `400`. If both it and `If-Match` are present, [the ETag takes precedence](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.4).

The queue producer checks payload sizes (128,000 bytes per message and 256,000 bytes per batch) and batch count (1–100). Cloudflare also counts internal metadata toward the [message size limit](https://developers.cloudflare.com/queues/platform/limits/). For delivery and retries, validate delays from 0 to 86,400 seconds with `workers.QueueDelay.check(seconds)`. In `queue-fetch`, `POST /enqueue` inherits the queue delay. Use `POST /enqueue?delay=0` to override it for immediate delivery.

**Running on `workerd` does not mean every binding connects to a Cloudflare account.** The tests inject doubles for `TEST_AI`, `INDEX`, `ANALYTICS_SQL`, `DISPATCH`, `ACCESS_TOKEN` and the external `GREETER` service. For live dispatch, bind `DISPATCH` to a [dispatch namespace](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/custom-limits/) containing `tenant-blue` and `tenant-green`. In `hello-kv`, `POST /ai/raw` accepts `{"prompt":"Hello"}` and streams the model response with its HTTP status and headers, including gateway log IDs. The AI example uses test model and gateway IDs. Configure real bindings and replace those IDs before using these routes against live services. For local RPC, try `/loopback` in `http-api`. The [Greeter entrypoint](examples/http-api/worker.ts) calls the [Blood handler](examples/http-api/wasm/src/entry.blood) with the current invocation’s `ctx.props`.

For a local Workflow, `POST /workflow?action=create&name=Cloudflare` returns an ID. Use `GET /workflow?id=<id>` to read the status and the completed [Blood step](examples/http-api/src/main.blood) output. The step has a five-second timeout per attempt and retries up to twice. To wait for a name, use `POST /workflow?action=create&wait=1` and send `POST /workflow?action=event&id=<id>&name=Alice` within one minute. The greeting uses the name from that event. `POST /workflow?action=retry&id=<id>` reruns just the greeting step after it has started and reuses the earlier event.

The [network tests](js/network.test.ts) start local HTTP, TCP and TLS peers.

## Use the SDK in another project

Run this from the consuming Blood package. The core [workers](pkg/workers/package.blood) package has `caps: []`, no external runtime dependencies, and an FFI boundary restricted to `wb_*`.

```sh
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/workers --allow-ffi
```

Keep `package.lock` under version control to reproduce the resolved revision. Use the same revision for the SDK, any adapters and the JSPI bridge.

For native KV tests, use `provide { std.sys.Clock.Test, workers.Kv.Memory }`. Advance time with `std.sys.Clock.Test.advance(std.time.seconds(60))` rather than sleeping. The memory layer reads the test clock without stepping it and does not require a host clock grant on `workers`.

### Optional adapters

Install only the adapters you need. A package's own capability ceiling must cover the requested capabilities. Before adding an adapter, preview the command with `--dry-run` and review the transitive `Grant` entries Blood reports. Add the grants for **your dependency graph** to the consuming manifest or workspace before running the command without `--dry-run`.

```sh
# Blood's sql.Db for D1 and SQLite-backed Durable Objects
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/d1 --name workers.d1 --caps Clock --allow-ffi

# HTTP: Blood's http.App and @derive(http.Api)
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/http --name workers.http --caps Clock,Fs,Net,Process,Random,Scheduler --allow-ffi
```

Blood requires `--allow-ffi` on both adapters as well as on `workers`. A consumer that reaches `sql` through `workers.d1` needs `Grant { via: ["workers.d1", "sql"], source: .Blood, caps: [.Clock] }`. The HTTP adapter can also require grants for `http`, `schedule`, `tls` and `tls.io`. The paths in this repository's [workspace](workspace.blood) reflect its own direct dependencies.

### Connect Wasm to the runtime

In the Wasm entry package, declare `ffi: Ffi { symbols: ["wb_*"], common: Link { ld_flags: ["--allow-undefined"] } }`. Keep this link flag out of reusable libraries. See the [hello-kv manifest](examples/hello-kv/wasm/package.blood) and [entry functions](examples/hello-kv/wasm/src/entry.blood).

The SDK embeds the bridge. From a separate build tool with filesystem access, write the entry module next to `dist/app.wasm`:

```blood
std.sys.write_text("dist/worker.mjs", workers.worker_js("./app.wasm"))?
```

Point `entrypoint` in `cloudflare.config.ts` at `./dist/worker.mjs`. If you need additional JavaScript exports such as a `DurableObject` or `WorkflowEntrypoint` class, use `workers.bridge_js()` and compose your own entry around `createWorker(wasmModule)`, as in [http-api](examples/http-api/worker.ts). The [queue-fetch class](examples/queue-fetch/worker.ts) delegates object requests to `createDurableObjectFetch(mod)`, which calls `wb_handle_durable` in the same Wasm module.

For [Pages Functions](https://developers.cloudflare.com/pages/functions/module-support/), write `workers.pages_function_js("../dist/app.wasm")` to `functions/[[path]].js`. It exports `onRequest` and passes the request, bindings and execution context to the same Wasm handler. The Wasm import path is relative to the generated file.

The [http-api tests](examples/http-api/worker.test.ts) supply a simulated Pages context on `workerd`. `GET /pages/tea/a/b` reads route parameters and the middleware's `locale` field. `/pages/next` forwards the request to the next Function or the asset server. Both routes return `404` outside Pages.

## Programming model

- **Portable handlers** declare effects such as `needs { workers.Kv, workers.Cache }`. Provide `workers.host.KvHost` and `workers.host.CacheHost` with `workers.host.Host` on Workers. Use the corresponding `Memory` layers in native tests. For `sql.Db`, use `workers.d1.Live("DB")` with D1, `workers.d1.DurableLive` inside a SQLite-backed Durable Object and `sql.sqlite.Memory` in native tests.
- **Host-specific APIs** such as `R2Bucket`, `Workflow`, `Ai` and `RpcService` need `workers.host.Host`. A stream, socket, stub or session handle belongs to its invocation. Persist a bookmark or object ID, not the handle.
- **Ownership and validation**: `ResponseToken`, `QueueMessage<T>`, `R2Multipart` and `IncomingEmail` are linear. Every path must consume them. Validate external values with `KvKey.parse`, `R2Key.parse` and refinement types such as `StatusCode` (100–599), `KvTtl` and `QueueDelay`. `Headers` uses `std.SecureMap`; use `Headers.new_with_key` to supply a CSPRNG-generated key.

## Development and verification

Install the OpenSSL CLI for the local TLS tests. The [Blood SDK](pkg/workers/src) and [host bindings](pkg/workers/src/host) share the runtime in [js/worker.ts](js/worker.ts). After changing runtime code, run `bun run gen:bridge` to regenerate `pkg/workers/src/bridge.blood`. Do not edit the generated file by hand.

```sh
blood check
blood lint
blood test
bun fmt --check
bun lint --max-warnings=0
bun check
bun run build:examples
bun run test
arbitre
hk check --all
```

Build the examples before running Vitest: it loads the compiled Wasm modules. Native Blood tests cover properties, differential checks, finite models, memory-layer conformance and mutation checks. Vitest checks the wire protocols, embedded bridge and example Workers. The [bridge test](js/bridge.test.ts) also runs Wasm under the JSPI-capable Node.js version pinned in [mise.toml](mise.toml).
