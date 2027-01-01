# worker-template-blood

A template for starting a Cloudflare Worker project with [Blood](https://github.com/anomalyco/blood) and [`workers-blood`](https://github.com/hayatosc/workers-blood).

## Requirements

- [Node.js](https://nodejs.org/) 22.19 or later
- [Blood](https://github.com/anomalyco/blood) compiler prerequisites; the creation script installs Blood itself when missing

## Getting Started

Choose a unique Worker name in `cloudflare.config.ts` before deploying.

```console
curl -fsSL https://raw.githubusercontent.com/hayatosc/workers-blood/main/create.sh | sh -s -- my-app
cd my-app
npm start
```

```console
curl http://localhost:8787/
```

## Commands

```console
npm start        # run dev server
npm run build    # build Blood Wasm binary and JavaScript entrypoint
npm run deploy   # deploy worker
```
