import { bindings, defineConfig, exports } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-http-tests',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.ts',
    exports: {
      Echo: exports.durableObject({ storage: 'sqlite' }),
      GreetingWorkflow: exports.workflow({ name: 'workers-blood-greetings' }),
    },
    env: {
      KV: bindings.kv(),
      BUCKET: bindings.r2(),
      IMAGES: bindings.images(),
      STREAM: bindings.stream(),
      LIMIT: bindings.rateLimit({ namespace: '1001', simple: { limit: 3, period: 60 } }),
      VERSION: bindings.versionMetadata(),
      CATALOG: bindings.json({ locale: 'ja-JP', page_size: 12, featured: ['tea', 'tools'] }),
      METRICS: bindings.analyticsEngineDataset({ name: 'workers_blood_metrics' }),
      EVENTS: bindings.pipeline({ streamId: '0123456789abcdef0123456789abcdef' }),
    },
  },
})
