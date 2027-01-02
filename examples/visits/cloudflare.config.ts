import { bindings, defineConfig, exports, triggers } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-visits',
    compatibilityDate: '2026-09-23',
    entrypoint: './dist/worker.mjs',
    exports: { Visits: exports.durableObject({ storage: 'sqlite' }) },
    env: { DAYS: bindings.kv() },
    triggers: [triggers.scheduled({ schedule: '0 0 * * *' })],
  },
})
