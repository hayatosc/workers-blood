import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-d1-todos',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.mjs',
    env: {
      DB: bindings.d1(),
    },
  },
})
