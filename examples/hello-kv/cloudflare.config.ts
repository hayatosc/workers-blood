import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-hello-kv',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.mjs',
    env: {
      GREETING: bindings.text('Hello from Blood on Cloudflare Workers!'),
      KV: bindings.kv(),
    },
  },
})
