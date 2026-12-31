import { bindings, defineConfig, exports } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-http-api',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.ts',
    exports: { Echo: exports.durableObject({ storage: 'sqlite' }) },
    env: {
      GREETING: bindings.text('Hello from @derive(http.Api)'),
      KV: bindings.kv(),
    },
  },
})
