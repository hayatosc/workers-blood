import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'workers-blood-r2-objects',
    compatibilityDate: '2026-09-23',
    entrypoint: './worker.mjs',
    env: {
      BUCKET: bindings.r2(),
    },
  },
})
