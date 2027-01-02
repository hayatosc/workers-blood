# AGENTS.md

## Project overview

`workers-blood` is a Cloudflare Workers SDK and standardized JSPI WebAssembly bridge for the Blood programming language (`wasm32-unknown-unknown`).

| Path | Ownership |
| --- | --- |
| `pkg/workers` (`workers`) | Core HTTP primitives, `KvNamespace`, `Cache`, `R2`, `DurableStorage`, `DurableBatch`, `DurableAlarm`, `Fetcher`, `ExecutionContext`, `Queue` and native memory layers. `binding.blood`, `object.blood` derive services for bindings and classes; `contract.blood` holds what each storage service promises on every layer. `src/host` (`workers.host`) owns JSPI host layers, structured `std.Log` output, event dispatch, streaming, Pages, Email Workers, sockets, WebSockets, Durable Objects, service RPC, Workflows, Images, Media Transformations, Cloudflare Stream, Workers AI, AI Search, Vectorize, Basin Pipelines and Analytics. |
| `pkg/d1` (`workers.d1`) | Opt-in `sql.Db` adapters sharing `WKD1`. D1 uses `Live` or `SessionLive` with atomic prepared batches and session bookmarks; SQLite-backed Durable Objects use `DurableLive` with transactions that span awaits and `DurableCursor` for large results. |
| `pkg/http` (`workers.http`) | Opt-in adapter for Blood's official `http` package, including `http.App`, `http.Call`, `@derive(http.Api)`, server-sent events and buffered or streaming HTTP/2 on Workers TCP sockets. |
| `js/` | Zero-dependency ESM JSPI bridge. `worker.ts` dispatches Wasm exports and host operations; `instance.ts` hands each event a Wasm instance and keeps idle ones; `invocation.ts` owns per-invocation handles; binding-specific modules implement operations. Tests live beside modules. |
| `cli/` | The `workers-blood` command (`init`, `build`, `dev`, `check`), published to npm as `@hayatosc/workers-blood`. `bun run build:cli` bundles it into the ignored `cli/main.mjs`. |
| `examples/` | Runnable applications, one per use case. Each keeps the application in flat root `.blood` files; the small `wasm/` cdylib entry stays separate so the root package remains native-testable, and an example with classes writes its JavaScript module from `entrypoint/`. |
| `docs/` | Guides for SDK users. `tests/docs` compiles every `blood` block in them, in `README.md` and in `SKILL.md`, so each block is a whole file. |
| `bench/` | `bun run bench` compares a small route with plain JavaScript on the local workerd and prints module sizes. |
| `tests/integration/` | Regression tests for example-facing behavior outside the examples. |
| `tests/workerd/` | Vitest and dedicated Wasm Workers for bridge, binding and edge-case coverage. Keep test-only endpoints, binding doubles and edge cases here, not in examples. |
| `tests/refusals/` | Code that must not compile. The first line of each file quotes the diagnostic. |
| `_templates/cloudflare/worker-blood/` | Minimal consumer project template. Keep the root flat; `entrypoint/` stays separate only for Blood's linker and capability boundary. It leaves tool, SDK and JavaScript dependency versions floating so the copy can use current releases. |
| `create.sh` | POSIX project creation script. It only copies the template and stamps a `compatibilityDate` a week back, since the local runtime lags behind the date. `cli/init.ts` does the same for a project that the CLI builds. When run outside a checkout it downloads the template from `main`; when run in a checkout it uses the adjacent template so changes can be verified before merge. |

## Toolchain

- Use `mise` for tools, skills and setup: `mise trust && mise bootstrap`. Run `mise doctor` before adding another version manager, an `.envrc` or a Makefile target.
- `mise.toml` pins the JSPI-capable Node.js runtime. Local `mise bootstrap` updates the Blood toolchain and upstream `blood` skill; CI uses the locked tool versions. Keep `workspace.blood`, `package.lock` and the compiler in `mise.lock` aligned.
- Use Bun (`bun run ...`, `bunx cf ...`) and the Cloudflare `cf` CLI (`cloudflare.config.ts`). Do not use npm or npx, except in `release.yml`, where only npm can sign provenance, and do not invoke wrangler directly; `cf` may use its installed dev-server delegate internally.
- After changing `js/*.ts`, run `bun run gen:bridge`. Never edit `pkg/workers/src/bridge.blood` manually.

## Architectural invariants

- Keep `pkg/workers` at `caps: []` with zero external runtime dependencies and `ffi: Ffi { symbols: ["wb_*"] }`.
- Restrict `common: Link { ld_flags: ["--allow-undefined"] }` to Wasm entry manifests in `examples/*/wasm/`, `tests/workerd/wasm/`, `tests/workerd/http/wasm/`, `tests/workerd/app/wasm/` and `_templates/cloudflare/worker-blood/package.blood`; it breaks native `blood test` in library packages.
- Keep no root `package.blood` beside `workspace.blood`; workspace grants must not conflict with a root capability ceiling.
- Do not add a `main()` to `pkg/workers`; that would leak capability requirements to consumers.
- Keep binary wire protocols (`WKB1`, `WKD1`, `WKQ1`, `WKR1`) synchronized between Blood and `js/*.ts`. The constant-sync tests in `js/*.test.ts` enforce this.
- Keep generated `pkg/workers/src/bridge.blood` synchronized with `js/*.ts`. `js/bridge.test.ts` and `hk.pkl`'s `bridge-sync` step enforce this.
- Report a refused host call as one `workers.Failure`, and never put its reason in a 500 body.
- Keep one Wasm instance to one event at a time, and drop an instance whose event threw.
- When a storage service gains an operation, add what it promises to `contract.blood`, which runs on the memory and the host layers.
- Preserve linear types (`Body`, `Pending<T>`, `ResponseToken`, `ResponseWriter`, `DurableCursor`, `QueueMessage<T>`, `R2Multipart`, `IncomingEmail`, `WebSocketClient`, `WorkflowSubscription`), refinement types (`StatusCode`, `KvTtl`, `QueueDelay`), validated keys (`KvKey`, `R2Key`) and `std.SecureMap` header storage.
- Do not duplicate Blood standard-library types or bypass `pkg/verify` checks (`verify.property`, `verify.compare`, `verify.Model`, `Spec.conform`, `verify.breaks`).
- Do not add inline lint, type or format suppression comments (`eslint-disable`, `oxlint-disable`, `biome-ignore`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `prettier-ignore`). `bunfig.toml` disables inline configs and `hk.pkl`'s `no-lint-disable` step rejects them.

## Working rules

- Treat public Blood signatures, `js/worker.ts`, example configs and tests as the source of truth. Read them before changing behavior or documentation.
- Keep examples realistic and small. Move regression-only surfaces into `tests/integration/` or `tests/workerd/`.
- Model invocation-local resources honestly. Do not persist JavaScript handles across events; persist bookmarks, IDs or plain data instead.
- Fix root causes rather than weakening validation, adding suppression comments or special-casing tests.
- Update the relevant English documentation in the same change as a user-visible implementation change. Check changed commands and links. Keep test counts, commit hashes and other run-specific results out of documentation.

## Documentation map

| File | Maintain when |
| --- | --- |
| `README.md` | Library positioning, installation, quick start, feature coverage, examples or architecture change. |
| `skills/workers-blood/SKILL.md` | Package selection, entrypoint shape or host-boundary rules change. Keep it concise; do not duplicate API behavior that source, examples or tests already express. |
| `docs/limits.md` | A limit or something unsupported changes. |
| `docs/from-javascript.md` | The Blood counterpart of a JavaScript API changes. |
| `docs/deploying.md` | The CLI, the build steps or the configuration of bindings and classes change. |
| `CHANGELOG.md` | Any user-visible change. Breaking ones say how to move. |
| `AGENTS.md` | Package boundaries, tooling, invariants, documentation ownership or verification steps change. |

Link to runnable examples instead of copying complete handlers into prose.

## Verification

Use targeted checks while iterating, then run the full gate before finishing a code change:

```sh
blood check
blood lint
blood test
bun fmt --check
bun lint --max-warnings=0
bun check
bun run test
arbitre
hk check --all
```

`hk check --all` is the canonical final gate for implementation changes. Build examples before Vitest when a test loads compiled Wasm. For documentation-only changes, review links and commands instead of re-running unrelated runtime tests. After changing `_templates/cloudflare/worker-blood` or `create.sh`, create a project outside this repository with `sh "$PWD/create.sh"`, install its npm and Blood dependencies, and verify `npm run build`; run `npm start` when entrypoint or Cloudflare configuration changes.
