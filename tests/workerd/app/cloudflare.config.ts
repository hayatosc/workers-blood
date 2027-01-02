import { bindings, defineConfig, exports, triggers } from 'cf/config'

const worker = 'workers-blood-app-tests'

export default defineConfig({
  worker: {
    name: worker,
    compatibilityDate: '2026-09-23',
    entrypoint: './build/worker.mjs',
    exports: {
      Counter: exports.durableObject({ storage: 'sqlite' }),
      Ledger: exports.durableObject({ storage: 'sqlite' }),
      Prices: exports.worker(),
      Checkout: exports.workflow({ name: 'workers-blood-app-checkout' }),
    },
    env: {
      GREETING: bindings.text('hello'),
      KV: bindings.kv(),
      JOBS: bindings.queue({ name: 'app-jobs' }),
      PRICES: bindings.worker({ worker, exportName: 'Prices' }),
    },
    triggers: [triggers.queue({ name: 'app-jobs' })],
  },
})
