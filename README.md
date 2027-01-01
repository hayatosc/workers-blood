# workers-blood

Build Cloudflare Workers in [Blood](https://github.com/anomalyco/blood). Blood compiles your handler to WebAssembly. The SDK uses JavaScript Promise Integration (JSPI) to call asynchronous Workers APIs. The JavaScript bridge ships with the SDK.

## Install

From your Blood package, add the core SDK and commit the resulting `package.lock`.

```sh
blood pkg add github:hayatosc/workers-blood --branch main --path pkg/workers --allow-ffi
```

The core SDK uses `caps: []`. For adapters, replace `--path pkg/workers` with [`--path pkg/d1 --name workers.d1`](pkg/d1) for `sql.Db` or [`--path pkg/http --name workers.http`](pkg/http) for `http.App` and `@derive(http.Api)`. Keep all packages on the same revision. Check each adapter's `--caps` and grants with `--dry-run`.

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
