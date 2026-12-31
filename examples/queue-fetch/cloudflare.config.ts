import { bindings, defineConfig, triggers } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-queue-fetch',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.mjs',
    env: {
      KV: bindings.kv(),
      JOBS: bindings.queue({ name: 'jobs' }),
    },
    triggers: [triggers.queue({ name: 'jobs' })],
  },
})
