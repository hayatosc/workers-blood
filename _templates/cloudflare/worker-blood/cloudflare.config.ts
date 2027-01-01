import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'my-app',
    compatibilityDate: '__COMPATIBILITY_DATE__',
    entrypoint: './build/worker.mjs',
    env: {
      GREETING: bindings.text('Hello from Blood on Cloudflare Workers!'),
    },
  },
})
