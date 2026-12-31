import { bindings, defineConfig, exports } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-d1-todos',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.ts',
    exports: { TodoObject: exports.durableObject({ storage: 'sqlite' }) },
    env: {
      DB: bindings.d1(),
    },
  },
})
