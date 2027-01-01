# workers-blood

Build Cloudflare Workers in [Blood](https://github.com/anomalyco/blood). Blood compiles your handler to WebAssembly. The SDK uses JavaScript Promise Integration (JSPI) to call asynchronous Workers APIs. The JavaScript bridge ships with the SDK.

## Install

From your Blood package, add the core SDK and commit the resulting `package.lock`.

```sh
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/workers --allow-ffi
```

The core package has `caps: []`. Optional adapters provide [`sql.Db` for D1 and SQLite-backed Durable Objects](pkg/d1) and [`http.App` and `@derive(http.Api)` for HTTP handlers](pkg/http). Use the same revision for all packages and review the grants shown by `blood pkg add --dry-run`.

## Handle a request

```blood
namespace hello

fn handle(_req: workers.Request) -> workers.Response {
    workers.Response.ok_text("Hello from Blood!")
}

@export("wb_handle_fetch")
pub fn wb_handle_fetch(bytes: [u8]) {
    provide { workers.host.Host } {
        workers.host.dispatch_fetch(bytes, handle)
    }
}
```

Declare `ffi: Ffi { symbols: ["wb_*"], common: Link { ld_flags: ["--allow-undefined"] } }` only in the [Wasm entry package](examples/hello-kv/wasm/package.blood). Build with Blood and `wasm-ld`.

```sh
mkdir -p dist
blood build hello.wb_handle_fetch --target wasm32-unknown-unknown --emit cdylib -o dist/app.wasm
```

From a separate native Blood package with `workers` and `.Fs`, write the JavaScript entry next to the Wasm module.

```blood
std.sys.write_text("dist/worker.mjs", workers.worker_js("./app.wasm"))?
```

Set `entrypoint` to `./dist/worker.mjs` in `cloudflare.config.ts` and configure the bindings your handler uses.

See the [SDK guide](skills/workers-blood/SKILL.md) for binding APIs, event handlers and resource lifetimes, or browse the [examples](examples).
