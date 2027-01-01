# worker-template-blood

A template for starting a Cloudflare Worker project with [Blood](https://github.com/anomalyco/blood) and [`workers-blood`](https://github.com/hayatosc/workers-blood).

## Requirements

- [Bun](https://bun.sh/)
- [Node.js](https://nodejs.org/) 22.19 or later
- [Blood](https://github.com/anomalyco/blood) and its compiler prerequisites

## Getting Started

Choose a unique Worker name in `cloudflare.config.ts` before deploying.

```console
bunx degit hayatosc/workers-blood/_templates/cloudflare/worker-blood my-app
cd my-app
bun run setup
bun start
```

```console
curl http://localhost:8787/
```

## Commands

```console
bun run setup    # install dependencies, pin packages and set the compatibility date
bun start        # run dev server
bun run build    # build Blood Wasm binary and JavaScript entrypoint
bun run deploy   # deploy worker
```
