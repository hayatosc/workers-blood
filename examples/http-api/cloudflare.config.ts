import { bindings, defineConfig, exports } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-http-api',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.ts',
    exports: {
      Echo: exports.durableObject({ storage: 'sqlite' }),
      GreetingWorkflow: exports.workflow({ name: 'workers-blood-greetings' }),
    },
    env: {
      GREETING: bindings.text('Hello from @derive(http.Api)'),
      KV: bindings.kv(),
      IMAGES: bindings.images(),
      LIMIT: bindings.rateLimit({ namespace: '1001', simple: { limit: 3, period: 60 } }),
      VERSION: bindings.versionMetadata(),
      METRICS: bindings.analyticsEngineDataset({ name: 'workers_blood_metrics' }),
    },
  },
})
