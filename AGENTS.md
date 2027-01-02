# AGENTS.md

## Layout

| Path | Role |
| --- | --- |
| `pkg/workers` (`workers`, `workers.host`) | Core HTTP/bindings/events SDK, memory layers, and JSPI host layers. |
| `pkg/d1` (`workers.d1`) | Opt-in `sql.Db` adapters (`Live`, `SessionLive`, `DurableLive`). |
| `pkg/http` (`workers.http`) | Opt-in adapter for Blood's `http` package (`http.App`, `http.Call`, `@derive(http.Api)`, SSE, HTTP/2). |
| `js/` | Zero-dependency ESM JSPI bridge; tests live beside modules. |
| `examples/` | Small, runnable apps (root `.blood` library + separate `wasm/` cdylib entry). |
| `tests/integration/`, `tests/workerd/` | Example regression tests and Vitest/`workerd` binding and edge-case tests. |
| `_templates/cloudflare/worker-blood/`, `create.sh` | Consumer starter template and POSIX scaffolding script. |

## Toolchain

- Bootstrap with `mise trust && mise bootstrap`.
- Use Bun (`bun run ...`, `bunx cf ...`) and `cf` (`cloudflare.config.ts`). Do not use `npm`/`npx` or invoke `wrangler` directly in this repository.
- After editing `js/*.ts`, run `bun run gen:bridge` (never hand-edit `pkg/workers/src/bridge.blood`), and keep binary wire protocols (`WKB1`, `WKD1`, `WKQ1`, `WKR1`) synchronized between `js/*.ts` and Blood in the same change.

## Rules

- Do not add a root `package.blood` beside `workspace.blood`, and do not add `main()` to `pkg/workers` (it leaks capability requirements to consumers).
- Treat public Blood signatures and tests as the source of truth, and update docs (`README.md`, `skills/workers-blood/`, `AGENTS.md`) in the same change as behavior changes.
- Keep `examples/` small and realistic; put test-only endpoints, binding doubles, and edge cases in `tests/workerd/` or `tests/integration/`.
- Treat JS handles (streams, sockets, stubs, sessions) as invocation-local; persist bookmarks, IDs, or plain data instead.
- Keep documentation in English, link to runnable examples instead of copying full handlers, and omit run-specific counts or commit hashes.

## Verification

- Docs-only changes: review changed links, commands, and API names against the repo (no need to run `bun run test`).
- Static & Blood gate (bridge sync, formatting, lint, typecheck, and `blood test`): `hk check --all` (during iteration, run targeted `blood test` or `bun run test <path>` first; always build any changed example before running Vitest tests that load its compiled Wasm).
- Full JS + `workerd` suite (for runtime, bridge, or binding changes): `bun run test` (after building any changed examples).
- Template changes (`_templates/` or `create.sh`): scaffold outside this repo and build in one shell command: `sh "$PWD/create.sh" <target-outside-repo> && cd <target-outside-repo> && npm install && blood pkg lock && blood pkg fetch && npm run build` (`npm` is intentional here because the scaffolded template is a consumer npm project). For entrypoint/config changes, also run `cd <target-outside-repo> && npm start` as a dev-server smoke check and stop it once ready.
