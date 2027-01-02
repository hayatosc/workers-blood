import { bindings, defineConfig, exports } from 'cf/config'

const worker = 'workers-blood-chat'

export default defineConfig({
  worker: {
    name: worker,
    compatibilityDate: '2026-09-23',
    entrypoint: './dist/worker.mjs',
    exports: { Room: exports.durableObject({ storage: 'sqlite' }) },
    env: { Room: bindings.durableObject({ worker, exportName: 'Room' }) },
  },
})
