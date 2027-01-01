import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'my-app',
    compatibilityDate: '2026-09-23',
    entrypoint: './build/worker.mjs',
    env: {
      GREETING: bindings.text('Hello from Blood on Cloudflare Workers!'),
    },
  },
})
