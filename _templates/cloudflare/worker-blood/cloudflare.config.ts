import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'my-app',
    compatibilityDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    entrypoint: './build/worker.mjs',
    env: {
      GREETING: bindings.text('Hello from Blood on Cloudflare Workers!'),
    },
  },
})
