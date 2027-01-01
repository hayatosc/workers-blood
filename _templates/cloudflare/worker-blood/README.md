# worker-template-blood

A template for starting a Cloudflare Worker project with [Blood](https://github.com/anomalyco/blood) and [`workers-blood`](https://github.com/hayatosc/workers-blood).

## Requirements

- [mise](https://mise.jdx.dev/) 2026.12.0 or later
- Blood's compiler prerequisites

## Getting Started

Choose a unique Worker name in `cloudflare.config.ts` before deploying.

```console
bunx degit hayatosc/workers-blood/_templates/cloudflare/worker-blood my-app
cd my-app
mise trust
mise bootstrap
mise run start
```

```console
curl http://localhost:8787/
```

## Commands

```console
mise run start   # run dev server
mise run build   # build Blood Wasm binary and JavaScript entrypoint
mise run deploy  # deploy worker
```
