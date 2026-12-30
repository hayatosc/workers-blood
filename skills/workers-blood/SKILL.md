---
name: workers-blood
description: Build and verify Cloudflare Workers in Blood using `workers` (minimal pure core), `workers.http` (opt-in `pkg/http` / `@derive(http.Api)` adapter), and `workers.host` (JSPI Wasm bridge).
---
# workers-blood

Use this guide when writing Cloudflare Workers in Blood with `github.com/hayatosc/workers-blood`.

## Multi-Package Architecture

Choose only what you need:

1. **Minimal pure core** (`pkg/workers`, `caps: []`, zero FFI, zero external deps):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/workers`
2. **Opt-in official `pkg/http` adapter** (`pkg/http`, `workers.http`, supports `http.App` & `@derive(http.Api)`):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/http`
   - Requires the `http` package's caps (`[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]`) and transitive `Grant`s (`schedule`, `tls`, `tls.io`) in `workspace.blood`.
3. **JSPI Wasm host bindings** (`pkg/host`, `workers.host`, only for the thin `wasm/` cdylib package):
   - `blood pkg add github:hayatosc/workers-blood@v0.1.0 --path pkg/host --allow-ffi`

Keep business logic in a pure package (no `ffi:` block) so native `blood test` runs without JS, `cf` CLI, or `--allow-undefined` linker flags.

## Option A: Minimal Handler (`workers` only, `caps: []`)

```blood
namespace my_worker

pub fn handle(req: workers.Request) -> workers.Response needs { workers.Env, workers.Kv } {
    let greeting = workers.Env.get("GREETING") ?? "hello"
    workers.Response.ok_text(greeting)
}
```

## Option B: Official `@derive(http.Api)` Handler (`workers.http`)

```blood
namespace my_api

@derive(http.Api)
pub service GreeterApi {
    @http.get(path: "/hello/{name}")
    fn greet(name: str) -> str
}

pub layer GreeterApi.Live: GreeterApi needs { workers.Env } {
    fn greet(name: str) -> str {
        let prefix = workers.Env.get("GREETING") ?? "Hello"
        "$prefix, $name!"
    }
}

pub fn handle(req: workers.Request) -> workers.Response needs { workers.Env } {
    provide { GreeterApi.Live, GreeterApi.Http.App } {
        workers.http.handle_app(req)
    }
}
```

## Pure Blood Tests

Swap `workers.host.*` for `workers.Env.Memory` and `workers.Kv.Memory` (backed by `std.sys.Clock.Test`):

```blood
test "returns greeting" {
    let env: Map<str, str> = Map.new<str, str>()
    env.insert("GREETING", "hi")
    provide { std.sys.Clock.Test, workers.Env.Memory(env), workers.Kv.Memory } {
        let req = workers.Request {
            method: .Get,
            url: "https://example.com/",
            path: "/",
            query: "",
            headers: workers.Headers.new(),
            body: [],
        }
        assert handle(req).status == 200u16
    }
}
```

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

## Safety Types

- `workers.StatusCode`: `u16 where self >= 100u16 && self <= 599u16`
- `workers.KvTtl`: `u64 where self >= 60u64` (Cloudflare minimum TTL)
- `workers.KvKey`: `KvKey.parse(s)` enforces `1..=512` bytes and rejects `"."` / `".."`
- `workers.QueueMessage<T>`: `linear struct` requiring `.ack(move msg)` or `.retry(move msg, delay_sec)`
- `workers.Headers`: backed by `std.SecureMap` (SipHash-1-3); use `Headers.new_with_key(sip_key)` for CSPRNG-keyed maps on untrusted input
- `workers.http.to_http_request`: rejects CR/LF/NUL injection before passing to `http.next_request`
